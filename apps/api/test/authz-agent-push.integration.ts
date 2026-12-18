// one push of an Agent is several Writes (settings, position, people, owner) that share one fence. An older
// push is stopped before each of them in turn, a newer one that takes the rights away runs whole, and the older one goes
// on: its next Write must be refused. The real adapter (authz-openfga.ts) against a stand-in that stores tuples like
// OpenFGA, so no database: plain node:test, run with the other *.integration.ts files.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createAuthz, loadModel } from '@brain-ripple/authz';
import type { Authz as Client } from '@brain-ripple/authz';

import { openFgaAuthz } from '../src/authz-openfga.ts';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';

const tenantId = 'tnt_push';
const agentId = 'agt_push';
const ann = 'usr_ann';
const boss = 'usr_boss';
const storeId = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
const modelId = '01JYYYYYYYYYYYYYYYYYYYYYYY';
interface Tuple { user: string; relation: string; object: string }
interface Body { tuple_key?: Partial<Tuple>; writes?: { tuple_keys: Tuple[] }; deletes?: { tuple_keys: Tuple[] } }
const key = (tuple: Tuple) => `${tuple.user} ${tuple.relation} ${tuple.object}`;
const stored = new Map<string, Tuple>();
/** What each refused Write would have written. */
const refusedWrites: string[][] = [];
/** Set by a test: `run` goes after that many more Writes have landed, before the last of them is answered. */
let stall: { left: number; run: () => Promise<void> } | undefined;

/** Applies a Write like OpenFGA: the whole of it, or nothing and false. */
function land(body: Body) {
  const deletes = body.deletes?.tuple_keys ?? [];
  const writes = body.writes?.tuple_keys ?? [];
  if (deletes.some((tuple) => !stored.has(key(tuple))) || writes.some((tuple) => stored.has(key(tuple)))) return false;
  for (const tuple of deletes) stored.delete(key(tuple));
  for (const { user, relation, object } of writes) stored.set(key({ user, relation, object }), { user, relation, object });
  return true;
}

async function answer(path: string, text: string): Promise<[status: number, body: unknown]> {
  const at = '2026-12-17T00:00:00Z';
  if (path.startsWith('/stores?')) {
    return [200, { stores: [{ id: storeId, name: `brain-ripple/${tenantId}`, created_at: at, updated_at: at }], continuation_token: '' }];
  }
  if (path.startsWith(`/stores/${storeId}/authorization-models`)) {
    return [200, { authorization_models: [{ id: modelId, ...loadModel() }], continuation_token: '' }];
  }
  const body = JSON.parse(text) as Body;
  if (path === `/stores/${storeId}/read`) {
    const want = body.tuple_key ?? {};
    const tuples = [...stored.values()].filter((tuple) => (!want.user || tuple.user === want.user)
      && (!want.relation || tuple.relation === want.relation)
      && (want.object?.endsWith(':') ? tuple.object.startsWith(want.object) : tuple.object === want.object));
    return [200, { tuples: tuples.map((tuple) => ({ key: tuple, timestamp: at })), continuation_token: '' }];
  }
  if (!land(body)) {
    refusedWrites.push((body.writes?.tuple_keys ?? []).map((tuple) => tuple.relation));
    return [400, { code: 'write_failed_due_to_invalid_input', message: 'refused' }];
  }
  if (stall) {
    stall.left -= 1;
    if (stall.left === 0) {
      const { run } = stall;
      stall = undefined; // the newer push's own Writes are not counted
      await run();
    }
  }
  return [200, {}];
}

const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    answer(request.url ?? '', Buffer.concat(chunks).toString()).then(([status, body]) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    }).catch(() => { response.destroy(); });
  });
});
let adapter: Authz;
let client: Client;
before(async () => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  // The timeout is only a cap for a broken run: nothing here waits for time to pass.
  const options = { apiUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, timeoutMs: 30_000 };
  adapter = openFgaAuthz(options);
  client = createAuthz(options);
});
after(() => { server.closeAllConnections(); server.close(); });

/**
 * The newer push: Ann is excluded and off the list, only core people are let in, and the boss is the owner. Through the
 * client, not the adapter: a fault in the adapter must show in the older push, not break this one.
 */
async function takeAway() {
  const tenant = await client.ensureStore(tenantId);
  const fence = await tenant.syncFence('agent', agentId);
  await tenant.writeAgentPolicy(agentId,
    { team: true, channelScopeId: null, guestAsk: false, excluded: [{ subject: 'user', user_id: ann }] }, fence);
  await tenant.writeAgentPosition(agentId, 'core', fence);
  await tenant.writeAgentGrants(agentId, [], fence);
  await tenant.setAgentOwner(agentId, boss, fence);
}
const takenAway = {
  settings: [`tenant:${tenantId} team_of agent:${agentId}`, `tenant:${tenantId} tenant agent:${agentId}`, `user:${ann} excluded agent:${agentId}`],
  position: [`agent:${agentId} agent_core tenant:${tenantId}`, `tenant:${tenantId} tier_core agent:${agentId}`],
  people: [],
  owner: [`user:${boss} owner agent:${agentId}`],
};
const parts = {
  settings: /^(tenant|team_of|channel_scope|guest_ask|excluded)$/, position: /^(tier|agent)_/, people: /^extra_/, owner: /^owner$/,
};
const held = (relation: RegExp) => [...stored.values()].filter((tuple) => relation.test(tuple.relation)).map(key).sort();

/**
 * The older push gives Ann everything. It stops once `landed` of its Writes are in, until the newer push is done. Its next
 * Write, the one with `relation`, must be refused. `firstPush`: nothing was ever pushed for the Agent when it started.
 */
async function refusedAfter(landed: number, relation: string, { firstPush = false } = {}) {
  stored.clear();
  if (!firstPush) await takeAway();
  refusedWrites.length = 0;
  let newerPushes = 0;
  const newer = async () => {
    await takeAway();
    // From the second push on there are two marks: the first one, which must stay, and the current one.
    if (firstPush) await takeAway();
    newerPushes += 1;
  };
  const fence = await adapter.syncFence(tenantId, 'agent', agentId);
  if (landed === 0) await newer();
  else stall = { left: landed, run: newer };
  const older = await adapter.writeAgentGrants(tenantId, agentId, ann, [{ subject: 'user', subject_id: ann, level: 'assign' }],
    { team: true, position: 'outer', channelScopeId: null, guestAsk: true, excluded: [] }, fence)
    .then(() => 'accepted', () => 'refused');
  stall = undefined;
  assert.equal(newerPushes, 1, 'the newer push ran whole, once, while the older one was stopped');
  assert.deepEqual(held(parts.settings), takenAway.settings, 'the settings and exclusions stay as the newer push left them');
  assert.deepEqual(held(parts.position), takenAway.position, 'the position stays as the newer push left it');
  assert.deepEqual(held(parts.people), takenAway.people, 'the people who may use it stay as the newer push left them');
  assert.deepEqual(held(parts.owner), takenAway.owner, 'the owner stays as the newer push left them');
  assert.equal(older, 'refused');
  assert.equal(refusedWrites.length, 1, 'the older push sent nothing after the Write that was refused');
  assert.ok(refusedWrites[0]?.includes(relation), 'OpenFGA refused the Write with ' + relation);
}

void test('an older Agent push stopped before its settings is refused', () => refusedAfter(0, 'guest_ask'));
void test('an older Agent push stopped between settings and position is refused', () => refusedAfter(1, 'tier_outer'));
void test('an older Agent push stopped between position and people is refused', () => refusedAfter(2, 'extra_assign'));
void test('an older Agent push stopped between people and owner is refused', () => refusedAfter(3, 'owner'));
void test('the first Agent push ever is refused when newer ones went before it', () => refusedAfter(0, 'guest_ask', { firstPush: true }));

// The stand-in of authz.ts follows the same rule: when the tests have a real OpenFGA, no other test looks at it.
void test('the in-memory service refuses a push that started before a newer one', async () => {
  const memory = memoryAuthz();
  const older = await memory.syncFence(tenantId, 'tenant', tenantId);
  await memory.syncTenantTiers(tenantId, [{ user_id: ann, tier: 'outer' }], await memory.syncFence(tenantId, 'tenant', tenantId));
  await assert.rejects(memory.syncTenantTiers(tenantId, [{ user_id: ann, tier: 'core' }], older), AuthzUnavailable);
  assert.equal(await memory.checkTenant(tenantId, ann, 'read_secret'), false);
});
