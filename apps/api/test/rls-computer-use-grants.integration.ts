import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);

const suffix = randomUUID().slice(0, 8);
const here = 'tnt_s5b208b_' + suffix;
const elsewhere = 'tnt_s5b208b_other_' + suffix;
const alice = 'usr_s5b208b_alice_' + suffix;
const bob = 'usr_s5b208b_bob_' + suffix;
const agentId = 'agt_s5b208b_' + suffix;

before(async () => {
  await admin.transaction().execute(async (tx) => {
    for (const id of [alice, bob]) {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
    }
    for (const tenant of [here, elsewhere]) {
      await sql`insert into tenants (id, name) values (${tenant}, 'S5b2-08b fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenant}, 'S5b2-08b fixture', ${tenant}, now())`
        .execute(tx);
    }
    for (const [organizationId, userId, role] of [[here, alice, 'member'], [here, bob, 'admin'], [elsewhere, alice, 'member']] as const) {
      await tx.insertInto('member').values({ id: randomUUID(), organizationId, userId, role, createdAt: new Date() }).execute();
    }
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${agentId}, ${here}, 'personal', 'S5b2-08b', ${alice}, 'test', 'bridge',
        ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
        ${JSON.stringify({ summary: 'S5b2-08b', skills: [], examples: [] })})`.execute(tx);
  });
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const as = <T>(userId: string, query: ReturnType<typeof sql<T>>, tenantId = here) =>
  withSession(db, { tenantId, userId }, (tx) => query.execute(tx));

/** Alice's live MCP grant, for a finished task's answered card. */
async function mcpGrant() {
  const [task, handoff, card, id] = ['tsk_', 'hnd_', 'apr_', 'cug_'].map((prefix) => prefix + randomUUID());
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${handoff}, ${here}, ${alice}, ${agentId}, 1, '{}'::jsonb)`.execute(admin);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
      request_id, origin, finished_at)
    values (${task}, ${here}, ${handoff}, ${agentId}, ${alice}, 'succeeded', 'bridge', 'public', ${'req_' + randomUUID()},
      'person', now())`.execute(admin);
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status)
    values (${card}, ${here}, ${task}, ${agentId}, ${alice}, 'fixture.action', 'Fixture approval', 'stopped')`.execute(admin);
  await sql`insert into computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, server_key,
      tool, schema_hash, accepted_id, bridge_id, approval_id, created_at, expires_at)
    values (${id}, ${here}, ${alice}, ${agentId}, ${agentId}, ${'start_' + randomUUID()}, ${randomBytes(16).toString('hex')},
      'search_docs', ${randomBytes(32).toString('hex')}, ${randomBytes(24).toString('base64url')}, 'brg_fixture', ${card}, clock_timestamp(),
      clock_timestamp() + interval '24 hours')`.execute(admin);
  return id;
}
const row = async (id: string) => (await sql<{ tool: string; schema_hash: string; end_reason: string | null }>`
  select tool, schema_hash, end_reason from computer_use_grants where id = ${id}`.execute(admin)).rows[0];

void test('only its owner reads an MCP grant, and only in the company it was given in', async () => {
  const id = await mcpGrant();
  const seen = async (userId: string, tenantId = here) =>
    (await as(userId, sql<{ id: string }>`select id from computer_use_grants`, tenantId)).rows.map((item) => item.id).includes(id);
  assert.equal(await seen(alice), true, 'control: its owner');
  assert.equal(await seen(bob), false, 'the company admin');
  assert.equal(await seen(alice, elsewhere), false, 'the same person in another company');
});

void test('the app role writes no MCP grant, not even its owner its own', async () => {
  const id = await mcpGrant();
  const before = await row(id);
  for (const write of [
    sql`insert into computer_use_grants select * from computer_use_grants where id = ${id}`,
    sql`update computer_use_grants set tool = 'delete_docs' where id = ${id}`,
    sql`update computer_use_grants set schema_hash = ${randomBytes(32).toString('hex')} where id = ${id}`,
    sql`update computer_use_grants set expires_at = now() + interval '1 year' where id = ${id}`,
    sql`delete from computer_use_grants where id = ${id}`,
  ]) await assert.rejects(as(alice, write), { code: '42501' });
  assert.deepEqual(await row(id), before);
});

void test('nobody else ends an MCP grant, and an ordinary card makes none', async () => {
  const id = await mcpGrant();
  const end = async (userId: string, tenantId = here) =>
    (await as(userId, sql`select * from br_end_computer_use_grants('taken_back', ${id}, null, false)`, tenantId)).rows.length;
  assert.equal(await end(bob), 0, 'the company admin');
  assert.equal(await end(alice, elsewhere), 0, 'the same person in another company');
  // Only an admin stops the whole company.
  assert.equal((await as(alice, sql`select * from br_end_computer_use_grants('emergency_stop', ${id}, null, true)`)).rows.length, 0);
  const card = (await sql<{ approval_id: string }>`select approval_id from computer_use_grants where id = ${id}`.execute(admin)).rows[0];
  assert.equal((await as(alice, sql`select * from br_make_computer_use_grant(${card.approval_id})`)).rows.length, 0);
  assert.equal((await as(alice, sql`select * from br_make_mcp_grant(${card.approval_id})`)).rows.length, 0);
  assert.equal((await row(id)).end_reason, null);
  assert.equal(await end(alice), 1, 'control: its owner');
  assert.equal((await row(id)).end_reason, 'taken_back');
});

void test('each conversation grant function has one version, and the app role may not ask whose Agent it is', async () => {
  const versions = (await sql<{ name: string; n: number }>`select proname as name, count(*)::int as n from pg_proc
    where proname in ('br_make_computer_use_grant', 'br_use_computer_use_grant', 'br_make_mcp_grant', 'br_use_mcp_grant', 'br_own_agent')
    group by proname order by proname`.execute(admin)).rows;
  assert.deepEqual(versions, ['br_make_computer_use_grant', 'br_make_mcp_grant', 'br_own_agent', 'br_use_computer_use_grant',
    'br_use_mcp_grant'].map((name) => ({ name, n: 1 })));
  const may = async (fn: string) => (await sql<{ ok: boolean }>`select has_function_privilege('brain_ripple_app', ${fn}, 'execute') as ok`
    .execute(admin)).rows[0]?.ok;
  assert.equal(await may('br_make_computer_use_grant(text)'), true, 'control: a grant function');
  assert.equal(await may('br_own_agent(text, text)'), false);
});
