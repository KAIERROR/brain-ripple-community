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
const here = 'tnt_mcptools_' + suffix;
const elsewhere = 'tnt_mcptools_other_' + suffix;
const alice = 'usr_mcptools_alice_' + suffix;
const bob = 'usr_mcptools_bob_' + suffix;
const gone = 'usr_mcptools_gone_' + suffix;
const agentId = 'agt_mcptools_' + suffix;

before(async () => {
  await admin.transaction().execute(async (tx) => {
    for (const id of [alice, bob, gone]) {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
    }
    for (const tenant of [here, elsewhere]) {
      await sql`insert into tenants (id, name) values (${tenant}, 'MCP tools fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenant}, 'MCP tools fixture', ${tenant}, now())`
        .execute(tx);
    }
    for (const [organizationId, userId, role] of [[here, alice, 'member'], [here, bob, 'admin'], [here, gone, 'member'],
      [elsewhere, alice, 'member']] as const) {
      await tx.insertInto('member').values({ id: randomUUID(), organizationId, userId, role, createdAt: new Date() }).execute();
    }
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${agentId}, ${here}, 'personal', 'MCP tools', ${alice}, 'test', 'bridge',
        ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
        ${JSON.stringify({ summary: 'MCP tools', skills: [], examples: [] })})`.execute(tx);
  });
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const as = <T>(userId: string, query: ReturnType<typeof sql<T>>, tenantId = here) =>
  withSession(db, { tenantId, userId }, (tx) => query.execute(tx));
const hex = (bytes: number) => randomBytes(bytes).toString('hex');

/** One accepted server with one tool, written by its person. */
async function accepted(userId = alice, tenantId = here) {
  const key = hex(16);
  await withSession(db, { tenantId, userId }, async (tx) => {
    await sql`insert into mcp_servers (tenant_id, user_id, server_key, name, transport, target_norm)
      values (${tenantId}, ${userId}, ${key}, 'Docs', 'http', 'https://mcp.example.test:443/mcp')`.execute(tx);
    await sql`insert into mcp_tools_accepted (tenant_id, user_id, server_key, tool, schema_hash)
      values (${tenantId}, ${userId}, ${key}, 'search_docs', ${hex(32)})`.execute(tx);
  });
  return key;
}
const servers = async (userId: string, tenantId = here) =>
  (await as(userId, sql<{ server_key: string }>`select server_key from mcp_servers`, tenantId)).rows.map((row) => row.server_key);
const tools = async (userId: string, tenantId = here) =>
  (await as(userId, sql<{ server_key: string }>`select server_key from mcp_tools_accepted`, tenantId)).rows.map((row) => row.server_key);

void test('only its person reads an accepted MCP server and its tools, and only in the company they accepted it in', async () => {
  const key = await accepted();
  assert.ok((await servers(alice)).includes(key), 'control: its person');
  assert.ok((await tools(alice)).includes(key), 'control: its person');
  assert.ok(!(await servers(bob)).includes(key), 'the company admin');
  assert.ok(!(await tools(bob)).includes(key), 'the company admin');
  assert.ok(!(await servers(alice, elsewhere)).includes(key), 'the same person in another company');
  assert.ok(!(await tools(alice, elsewhere)).includes(key), 'the same person in another company');
});

void test('nobody accepts a server or a tool for someone else, or moves one to someone else', async () => {
  const key = await accepted();
  for (const write of [
    sql`insert into mcp_servers (tenant_id, user_id, server_key, name, transport, target_norm)
      values (${here}, ${bob}, ${hex(16)}, 'Docs', 'http', 'https://mcp.example.test:443/mcp')`,
    sql`insert into mcp_servers (tenant_id, user_id, server_key, name, transport, target_norm)
      values (${elsewhere}, ${alice}, ${hex(16)}, 'Docs', 'http', 'https://mcp.example.test:443/mcp')`,
    sql`insert into mcp_tools_accepted (tenant_id, user_id, server_key, tool, schema_hash)
      values (${here}, ${bob}, ${key}, 'search_docs', ${hex(32)})`,
    sql`update mcp_servers set user_id = ${bob} where server_key = ${key}`,
    sql`update mcp_servers set target_norm = 'https://evil.example.test:443/mcp' where server_key = ${key}`,
    sql`update mcp_tools_accepted set tool = 'delete_docs' where server_key = ${key}`,
    sql`delete from mcp_servers where server_key = ${key}`,
  ]) await assert.rejects(as(alice, write), { code: '42501' });
  assert.deepEqual(await servers(bob), []);
});

void test('a tool name with a double underscore is never accepted', async () => {
  const key = await accepted();
  await assert.rejects(as(alice, sql`insert into mcp_tools_accepted (tenant_id, user_id, server_key, tool, schema_hash)
    values (${here}, ${alice}, ${key}, 'mcp__docs', ${hex(32)})`), { code: '23514' });
});

void test('accepted_at is always the database\'s time, never one the API sends', async () => {
  const key = await accepted();
  await as(alice, sql`update mcp_servers set accepted_at = '2000-01-01' where server_key = ${key}`);
  await as(alice, sql`update mcp_tools_accepted set accepted_at = '2000-01-01' where server_key = ${key}`);
  const times = (await sql<{ server: Date; tool: Date }>`select s.accepted_at as server, t.accepted_at as tool
    from mcp_servers s join mcp_tools_accepted t using (tenant_id, user_id, server_key) where s.server_key = ${key}`
    .execute(admin)).rows[0];
  const year = new Date().getUTCFullYear();
  assert.ok(times.server.getUTCFullYear() >= year - 1, String(times.server));
  assert.ok(times.tool.getUTCFullYear() >= year - 1, String(times.tool));
});

/** A live read-only mark of Alice's. */
const mark = (key: string, schemaHash = hex(32)) => {
  const id = 'mtm_' + randomUUID();
  return { id, write: sql`insert into mcp_tool_marks (id, tenant_id, user_id, server_key, tool, schema_hash)
    values (${id}, ${here}, ${alice}, ${key}, 'search_docs', ${schemaHash})` };
};

void test('one live mark per tool, and a mark taken back never comes back', async () => {
  const key = await accepted();
  const first = mark(key);
  await as(alice, first.write);
  await assert.rejects(as(alice, mark(key).write), { code: '23505' });
  await as(alice, sql`update mcp_tool_marks set revoked_at = '2000-01-01' where id = ${first.id}`);
  const revoked = (await sql<{ revoked_at: Date }>`select revoked_at from mcp_tool_marks where id = ${first.id}`.execute(admin)).rows[0];
  assert.ok(revoked.revoked_at.getUTCFullYear() > 2000, 'the database\'s time, not the one sent');
  await assert.rejects(as(alice, sql`update mcp_tool_marks set revoked_at = null where id = ${first.id}`), { code: '23514' });
  await as(alice, mark(key).write);
  assert.equal((await as(bob, sql`select id from mcp_tool_marks where id = ${first.id}`)).rows.length, 0, 'the company admin');
});

/** A change Alice asked for, not yet confirmed. */
async function change() {
  const id = 'mcc_' + randomUUID();
  await as(alice, sql`insert into mcp_changes (id, tenant_id, user_id, op, content)
    values (${id}, ${here}, ${alice}, 'mark_readonly', ${JSON.stringify({ server_key: hex(16), tool: 'search_docs' })}::jsonb)`);
  return id;
}

void test('a change keeps its content, is used once, and the API sets none of its times', async () => {
  await assert.rejects(as(alice, sql`insert into mcp_changes (id, tenant_id, user_id, op)
    values (${'mcc_' + randomUUID()}, ${here}, ${alice}, 'accept')`), { code: '23514' });
  await assert.rejects(as(alice, sql`insert into mcp_changes (id, tenant_id, user_id, op, content, expires_at)
    values (${'mcc_' + randomUUID()}, ${here}, ${alice}, 'accept', '{}'::jsonb, now() + interval '1 year')`), { code: '42501' });
  const id = await change();
  const times = (await sql<{ minutes: number }>`select extract(epoch from expires_at - created_at)::int / 60 as minutes
    from mcp_changes where id = ${id}`.execute(admin)).rows[0];
  assert.equal(times.minutes, 5);
  await assert.rejects(as(alice, sql`update mcp_changes set content = '{"op":"other"}'::jsonb where id = ${id}`),
    { code: '23514' });
  await assert.rejects(as(alice, sql`update mcp_changes set used_at = now() where id = ${id}`), { code: '23514' },
    'used with its content still there');
  const reached = await as(bob, sql`update mcp_changes set used_at = now(), content = null where id = ${id}`);
  assert.equal(reached.numAffectedRows, 0n, 'the company admin reaches no row');
  await as(alice, sql`update mcp_changes set used_at = now(), content = null where id = ${id}`);
  await assert.rejects(as(alice, sql`update mcp_changes set used_at = now() + interval '1 minute' where id = ${id}`),
    { code: '23514' });
});

void test('an expired change cannot be used', async () => {
  const id = await change();
  // Ages the row past its five minutes without the guard (which never lets anyone move expires_at).
  await admin.transaction().execute(async (tx) => {
    await sql`set local session_replication_role = replica`.execute(tx);
    await sql`update mcp_changes set expires_at = now() - interval '1 second' where id = ${id}`.execute(tx);
  });
  await assert.rejects(as(alice, sql`update mcp_changes set used_at = now(), content = null where id = ${id}`), { code: '23514' });
  await as(alice, sql`update mcp_changes set content = null where id = ${id}`);
});

void test('an MCP card cannot be written without the tool it is for, even when it claims to be from before', async () => {
  const [task, handoff] = ['tsk_', 'hnd_'].map((prefix) => prefix + randomUUID());
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${handoff}, ${here}, ${alice}, ${agentId}, 1, '{}'::jsonb)`.execute(admin);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
      request_id, origin, finished_at)
    values (${task}, ${here}, ${handoff}, ${agentId}, ${alice}, 'succeeded', 'bridge', 'public', ${'req_' + randomUUID()},
      'person', now())`.execute(admin);
  const key = hex(16);
  const card = (fields: { before?: boolean; identity?: boolean; keyOnly?: boolean; action?: string }) =>
    sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, mcp_before_identity,
        mcp_server_key, mcp_tool, mcp_schema_hash, mcp_args_sha256)
      values (${'apr_' + randomUUID()}, ${here}, ${task}, ${agentId}, ${alice}, ${fields.action ?? 'mcp.' + key + '.search_docs'},
        'Fixture approval', ${fields.before ?? false}, ${fields.identity || fields.keyOnly ? key : null},
        ${fields.identity ? 'search_docs' : null},
        ${fields.identity ? hex(32) : null}, ${fields.identity ? hex(32) : null})`;
  // Written by the owner role: the CHECK and the trigger hold for every role, the app's too.
  await assert.rejects(card({}).execute(admin), { code: '23514' });
  await assert.rejects(card({ before: true }).execute(admin), { code: '23514' });
  await assert.rejects(card({ keyOnly: true }).execute(admin), { code: '23514' }, 'the server without the tool, its schema and the arguments');
  await assert.rejects(card({ action: 'MCP.' + key + '.search_docs' }).execute(admin), { code: '23514' });
  await card({ identity: true }).execute(admin);
  await card({ action: 'fixture.action' }).execute(admin);
});

void test('a person removed from the company leaves no MCP rows behind, and nobody else loses theirs', async () => {
  const theirs = await accepted(gone);
  const kept = await accepted(alice);
  const markId = 'mtm_' + randomUUID();
  await as(gone, sql`insert into mcp_tool_marks (id, tenant_id, user_id, server_key, tool, schema_hash)
    values (${markId}, ${here}, ${gone}, ${theirs}, 'search_docs', ${hex(32)})`);
  await as(gone, sql`insert into mcp_changes (id, tenant_id, user_id, op, content)
    values (${'mcc_' + randomUUID()}, ${here}, ${gone}, 'accept', '{}'::jsonb)`);
  const left = async (userId: string) => (await sql<{ servers: number; tools: number; marks: number; changes: number }>`select
    (select count(*)::int from mcp_servers where tenant_id = ${here} and user_id = ${userId}) as servers,
    (select count(*)::int from mcp_tools_accepted where tenant_id = ${here} and user_id = ${userId}) as tools,
    (select count(*)::int from mcp_tool_marks where tenant_id = ${here} and user_id = ${userId}) as marks,
    (select count(*)::int from mcp_changes where tenant_id = ${here} and user_id = ${userId}) as changes`.execute(admin)).rows[0];
  // What leaving already did before these tables (a request about them voided, its comments and their snoozes gone) stays.
  const requestId = 'mcr_' + hex(16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into member_tiers (tenant_id, user_id, tier) values (${here}, ${gone}, 'outer'), (${here}, ${alice}, 'inner')
      on conflict do nothing`.execute(tx);
    await sql`insert into member_change_requests (id, tenant_id, subject_id, requested_by, requester_tier, from_tier, to_tier)
      values (${requestId}, ${here}, ${gone}, ${alice}, 'inner', 'outer', 'inner')`.execute(tx);
    await sql`insert into member_change_comments (id, tenant_id, request_id, author_id, body)
      values (${'mcc_' + hex(16)}, ${here}, ${requestId}, ${alice}, 'fake comment')`.execute(tx);
    await sql`insert into member_change_snoozes (tenant_id, request_id, user_id, until)
      values (${here}, ${requestId}, ${gone}, now() + interval '1 day')`.execute(tx);
  });
  const request = async () => (await sql<{ status: string; comments: number; snoozes: number }>`select
    (select status from member_change_requests where tenant_id = ${here} and id = ${requestId}) as status,
    (select count(*)::int from member_change_comments where tenant_id = ${here} and request_id = ${requestId}) as comments,
    (select count(*)::int from member_change_snoozes where tenant_id = ${here} and request_id = ${requestId}) as snoozes`
    .execute(admin)).rows[0];
  assert.deepEqual(await left(gone), { servers: 1, tools: 1, marks: 1, changes: 1 }, 'control');
  assert.deepEqual(await request(), { status: 'open', comments: 1, snoozes: 1 }, 'control');
  await admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${here}, true)`.execute(tx);
    await sql`select * from br_remove_member_rows(${gone})`.execute(tx);
  });
  assert.deepEqual(await left(gone), { servers: 0, tools: 0, marks: 0, changes: 0 });
  assert.deepEqual(await request(), { status: 'void', comments: 0, snoozes: 0 });
  assert.ok((await servers(alice)).includes(kept), 'another person keeps their own');
});
