import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { AuthzUnavailable, memoryAuthz, withFaults, withTimeout } from '../src/authz.ts';
import { openDb, withSession } from '../src/db.ts';
import { TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);
const fga = withFaults(memoryAuthz());
// Built the way every file with a real OpenFGA builds it: nothing here turns the retry on.
const sync = new TestAuthzSync(db, withTimeout(fga, 1000), () => undefined);
const access = new AgentAccess(sync);

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p61_' + suffix;
const alice = 'usr_s6p61_alice_' + suffix;
const bob = 'usr_s6p61_bob_' + suffix;
const session = { tenantId, userId: alice };
const app = createApp(db, (request) => Promise.resolve(request.headers.get('cookie') === 'alice' ? session : null), audit,
  { agentAccess: access });
const call = async (path: string, body: object) => {
  const response = await app.request('/api' + path, {
    method: 'POST', headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json() as Promise<unknown>;
};

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-61 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-61 fixture', ${tenantId}, now())`
      .execute(tx);
    for (const [id, role] of [[alice, 'admin'], [bob, 'member']] as const) {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role, createdAt: new Date() }).execute();
    }
    await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${alice}`.execute(tx);
  });
  await withSession(db, session, (tx) => sql`select br_create_staff(${tenantId}, ${alice})`.execute(tx));
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const pending = async (channelId: string) => (await sql<{ n: number }>`select count(*)::int as n from authz_sync
  where tenant_id = ${tenantId} and object_type = 'channel' and object_id = ${channelId} and synced_version < version`
  .execute(admin)).rows[0]?.n;
const level = (agentId: string) => withSession(db, session, (tx) => access.confirmedLevelOf(tx, session, agentId));

void test('a channel whose push failed after its commit is retried: the Agent used through it answers again, not 503 for good', async () => {
  const home = channelRecord.parse(await call('/channels', { name: 'S6p-61 ' + suffix, visibility: 'public', member_ids: [] }));
  const agentId = agentDetail.parse(await call('/agents', {
    kind: 'team', name: 'S6p-61 助理 ' + suffix, system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理', skills: [], examples: [] },
    home_channel_id: home.id, position: 'outer', channel_scope_id: home.id,
  })).id;
  assert.equal((await level(agentId))?.level, 'approve');

  // Bob joins the channel while OpenFGA refuses writes (as a call past the limit did in CI). The join answers 201; the
  // channel stays pending, and the Agent's checks answer 503: the error the merge queue saw on the Bridge's events
  // (dm.integration.ts:372) and on creating an Agent (orchestration.integration.ts:281).
  fga.failWrites = true;
  try {
    await call('/channels/' + home.id + '/members', { user_id: bob });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(await pending(home.id), 1, 'the channel is left pending');
    await assert.rejects(level(agentId), AuthzUnavailable);
  } finally {
    fga.failWrites = false;
  }
  // OpenFGA takes writes again. Without a retry the channel stays pending and the Agent answers 503 for good.
  const deadline = Date.now() + 5000;
  while (await pending(home.id) !== 0) {
    assert.ok(Date.now() < deadline, 'the channel stayed pending: every later check on the Agent answers 503');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal((await level(agentId))?.level, 'approve');
});

let madeInBefore: TestAuthzSync | undefined;
before(() => { madeInBefore = new TestAuthzSync(db, memoryAuthz(), () => undefined); });

void test('a sync made in before() is still retrying in the tests', () => {
  assert.equal(madeInBefore?.retrying, true);
});

void test('the retry is on by default; turning it off needs a reason', () => {
  assert.equal(sync.retrying, true);
  const off = new TestAuthzSync(db, memoryAuthz(), () => undefined, { retry: { off: 'tests the pending state itself' } });
  assert.equal(off.retrying, false);
  assert.throws(() => new TestAuthzSync(db, memoryAuthz(), () => undefined, { retry: { off: ' ' } }), /say why the retry is off/);
});
