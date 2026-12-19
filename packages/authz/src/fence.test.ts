// every Write of a push carries the object's sync_mark, so one that lands after a newer push is refused whole.
// Against a stand-in that stores tuples like OpenFGA (a Write is all or nothing; deleting a missing tuple or writing an
// existing one fails it). The real OpenFGA: authz.integration.test.ts and apps/api/test/authz-late-push.integration.ts.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createAuthz, loadModel, type TenantAuthz } from './index.ts';

const tenant = 'tnt_fence';
const storeId = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
const modelId = '01JYYYYYYYYYYYYYYYYYYYYYYY';
interface Tuple { user: string; relation: string; object: string }
interface WriteBody { writes?: { tuple_keys: Tuple[] }; deletes?: { tuple_keys: Tuple[] } }
const key = (tuple: Tuple) => `${tuple.user}|${tuple.relation}|${tuple.object}`;
const stored = new Map<string, Tuple>();
const requests: WriteBody[] = [];
const readConsistency: unknown[] = [];
/** Applies a Write like OpenFGA: the whole of it, or nothing and false. */
function land(body: WriteBody) {
  const deletes = body.deletes?.tuple_keys ?? [];
  const writes = body.writes?.tuple_keys ?? [];
  if (deletes.some(tuple => !stored.has(key(tuple))) || writes.some(tuple => stored.has(key(tuple)))) return false;
  for (const tuple of deletes) stored.delete(key(tuple));
  for (const { user, relation, object } of writes) stored.set(key({ user, relation, object }), { user, relation, object });
  return true;
}
/** Set to keep the next Writes on their way: they are answered with an error, and the test lands them later. */
let losing = false;

const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const path = request.url ?? '';
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (path.startsWith('/stores?')) {
      json(200, { stores: [{ id: storeId, name: `brain-ripple/${tenant}`, created_at: '2026-12-15T00:00:00Z', updated_at: '2026-12-15T00:00:00Z' }], continuation_token: '' });
      return;
    }
    if (path.startsWith(`/stores/${storeId}/authorization-models`)) {
      json(200, { authorization_models: [{ id: modelId, ...loadModel() }], continuation_token: '' });
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString()) as WriteBody & { tuple_key?: Partial<Tuple>; consistency?: unknown };
    if (path === `/stores/${storeId}/read`) {
      const want = body.tuple_key ?? {};
      readConsistency.push(body.consistency);
      json(200, { tuples: [...stored.values()].filter(tuple => (!want.user || tuple.user === want.user)
        && (!want.relation || tuple.relation === want.relation)
        && (want.object?.endsWith(':') ? tuple.object.startsWith(want.object) : tuple.object === want.object))
        .map(tuple => ({ key: tuple, timestamp: '2026-12-15T00:00:00Z' })), continuation_token: '' });
      return;
    }
    requests.push(body);
    if (losing) { json(500, { code: 'internal_error', message: 'lost' }); return; }
    if (land(body)) json(200, {});
    else json(400, { code: 'write_failed_due_to_invalid_input', message: 'refused' });
  });
});
let authz: TenantAuthz;
beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  authz = await createAuthz({ apiUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, timeoutMs: 10_000 }).ensureStore(tenant);
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { stored.clear(); requests.length = 0; readConsistency.length = 0; losing = false; });

const people = (count: number, tier: 'inner' | 'outer') =>
  Array.from({ length: count }, (_, at) => ({ user_id: `usr_${String(at)}`, tier }));
const withTier = (tier: string) => [...stored.values()].filter(tuple => tuple.relation === tier).length;
const marks = () => [...stored.values()].filter(tuple => tuple.relation === 'sync_mark').map(tuple => tuple.user);
const size = (body: WriteBody) => (body.writes?.tuple_keys.length ?? 0) + (body.deletes?.tuple_keys.length ?? 0);
/** Runs a push whose first Write is lost on its way, and returns that Write. */
async function lost(push: () => Promise<void>) {
  losing = true;
  const before = requests.length;
  await expect(push()).rejects.toThrow();
  losing = false;
  const body = requests[before];
  if (!body) throw new Error('no Write was sent');
  return body;
}

it('a Write that lands after a newer push is refused whole', async () => {
  await authz.syncTenantTiers(people(1, 'outer'));
  const late = await lost(() => authz.syncTenantTiers(people(1, 'inner')));
  await authz.syncTenantTiers(people(1, 'inner'));
  await authz.syncTenantTiers(people(1, 'outer'));
  expect(land(late)).toBe(false);
  expect([withTier('inner'), withTier('outer')]).toEqual([0, 1]);
});

it('also when the newer push found nothing to change', async () => {
  await authz.syncGroupMembers('grp_a', []);
  const late = await lost(() => authz.syncGroupMembers('grp_a', ['usr_ann']));
  await authz.syncGroupMembers('grp_a', []);
  expect(land(late)).toBe(false);
  expect(withTier('member')).toBe(0);
});

it('also when neither push found a mark: only one of two first pushes is taken', async () => {
  const late = await lost(() => authz.syncGroupMembers('grp_a', ['usr_ann']));
  await authz.syncGroupMembers('grp_a', []);
  expect(land(late)).toBe(false);
  expect(withTier('member')).toBe(0);
});

it('also when the newer push has come and gone between reading the state to push and writing it', async () => {
  const fence = await authz.syncFence('group', 'grp_a');
  await authz.syncGroupMembers('grp_a', []);
  await expect(authz.syncGroupMembers('grp_a', ['usr_ann'], fence)).rejects.toThrow();
  const later = await authz.syncFence('group', 'grp_a');
  await authz.syncGroupMembers('grp_a', []);
  await expect(authz.syncGroupMembers('grp_a', ['usr_ann'], later)).rejects.toThrow();
  expect(withTier('member')).toBe(0);
});

it('a change of several Writes: each has the mark, none passes 100 changes, and each is refused late', async () => {
  await authz.syncTenantTiers(people(130, 'outer'));
  requests.length = 0;
  await authz.syncTenantTiers(people(130, 'inner'));
  const sent = [...requests];
  expect(sent.length).toBe(3);
  for (const body of sent) {
    expect(size(body)).toBeLessThanOrEqual(100);
    expect(body.writes?.tuple_keys.filter(tuple => tuple.relation === 'sync_mark').length).toBe(1);
    expect(body.deletes?.tuple_keys.filter(tuple => tuple.relation === 'sync_mark').length).toBe(1);
  }
  await authz.syncTenantTiers(people(130, 'outer'));
  for (const body of sent) expect(land({ writes: body.writes ?? { tuple_keys: [] }, deletes: { tuple_keys: body.deletes?.tuple_keys.filter(tuple => tuple.relation === 'sync_mark') ?? [] } })).toBe(false);
  expect(withTier('inner')).toBe(0);
});

it('one push moves the mark once when nothing changed, and leaves two marks: the first one and the current one', async () => {
  const fence = await authz.syncFence('agent', 'agt_pm');
  await authz.writeAgentGrants('agt_pm', [], fence);
  await authz.writeAgentPosition('agt_pm', null, fence);
  await authz.setAgentOwner('agt_pm', null, fence);
  await authz.deleteLegacyAgentTuples('agt_pm', fence);
  expect(requests.length).toBe(1);
  await authz.writeAgentPosition('agt_pm', 'inner');
  await authz.writeAgentPosition('agt_pm', 'inner');
  expect(marks().length).toBe(2);
  expect(marks()).toContain('sync_mark:first');
});

it('a late position Write of an agent is refused, also after a push that found the position right', async () => {
  await authz.writeAgentPosition('agt_pm', 'core');
  const late = await lost(() => authz.writeAgentPosition('agt_pm', 'outer'));
  await authz.writeAgentPosition('agt_pm', 'core');
  expect(land(late)).toBe(false);
  expect(await authz.readAgentPosition('agt_pm')).toEqual({ object: ['core'], subject: ['core'] });
});

it('a push reads the mark and the tuples it replaces with HIGHER_CONSISTENCY', async () => {
  await authz.writeAgentPosition('agt_pm', 'core');
  await authz.syncGroupMembers('grp_a', ['usr_ann']);
  expect(readConsistency.length).toBeGreaterThanOrEqual(5);
  expect(new Set(readConsistency)).toEqual(new Set(['HIGHER_CONSISTENCY']));
});
