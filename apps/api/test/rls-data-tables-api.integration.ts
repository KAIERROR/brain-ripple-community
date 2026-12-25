import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { tableApiPaths, tableDetail, tableList, tableRow, tableRowList, tableRowsPage, tableStaleRowError }
  from '@brain-ripple/contracts/tables';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import type { Audit } from '../src/audit-port.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to a migrated test database');
const db = openDb(url);
const admin = openDb(adminUrl);

const suffix = randomUUID().slice(0, 8);
const tenantId = `tnt_dtapi_${suffix}`;
const otherTenant = `tnt_dtapi_other_${suffix}`;
const channelId = `chn_dtapi_${suffix}`;
// lead owns it; owner, peer and core are ordinary members.
const teamChannel = `chn_dtteam_${suffix}`;
// lead owns it and peer is a member; core is not in it.
const noCoreChannel = `chn_dtnocore_${suffix}`;
const agentId = `agt_dtapi_${suffix}`;
const tiers = { core: 'core', owner: 'outer', peer: 'outer', lead: 'outer', guest: 'guest', stranger: 'core' } as const;
type Who = keyof typeof tiers;
const userId = (who: Who) => `usr_dt_${who}_${suffix}`;
const tenantOf = (who: Who) => who === 'stranger' ? otherTenant : tenantId;

const sync = new TestAuthzSync(db, memoryAuthz(), () => undefined);
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const id = /(?:^|;\s*)dt_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  const who = (Object.keys(tiers) as Who[]).find((name) => userId(name) === id);
  return Promise.resolve(who ? { tenantId: tenantOf(who), userId: userId(who) } : null);
};
const appWith = (store: Audit, rateLimits = relaxed()) => createApp(db, resolveSession, store, {
  agentAccess: new AgentAccess(sync), rateLimits, bridgeTokenPepper: 'dt-pepper-' + suffix, claimWaitMs: 300,
});
const app = appWith(audit);
let server: Server;
let base = '';

/** Every table name, column name and text cell here carries this marker: none may reach the log or the audit. */
const marker = '表記號' + suffix;
const logged: string[] = [];
const originals = { error: console.error, log: console.log, warn: console.warn };

before(async () => {
  for (const key of ['error', 'log', 'warn'] as const) {
    console[key] = (...args: unknown[]) => {
      logged.push(args.map((arg) => arg instanceof Error ? arg.message + ' ' + (arg.stack ?? '') : String(arg)).join(' '));
      originals[key](...args);
    };
  }
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Tables API'), (${otherTenant}, 'Other')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'Tables API', ${tenantId}, now()), (${otherTenant}, 'Other', ${otherTenant}, now())`.execute(tx);
    for (const [who, tier] of Object.entries(tiers) as [Who, string][]) {
      const id = userId(who);
      await tx.insertInto('user').values({ id, name: who, email: `${id}@example.test`, emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantOf(who), userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantOf(who)} and user_id = ${id}`.execute(tx);
    }
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${agentId}, ${tenantId}, 'personal', 'Tables agent', ${userId('owner')}, 'test', 'bridge',
        ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
        ${JSON.stringify({ summary: 'Tables', skills: [], examples: [] })})`.execute(tx);
    await sql`insert into channels (tenant_id, id, name, visibility, created_by)
      values (${tenantId}, ${channelId}, 'Tables API channel', 'public', ${userId('core')}),
        (${tenantId}, ${teamChannel}, 'Tables team channel', 'public', ${userId('lead')}),
        (${tenantId}, ${noCoreChannel}, 'Tables channel without core', 'public', ${userId('lead')})`.execute(tx);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role) values
      (${tenantId}, ${channelId}, ${userId('core')}, 'owner'), (${tenantId}, ${channelId}, ${userId('owner')}, 'member'),
      (${tenantId}, ${teamChannel}, ${userId('lead')}, 'owner'), (${tenantId}, ${teamChannel}, ${userId('owner')}, 'member'),
      (${tenantId}, ${teamChannel}, ${userId('peer')}, 'member'), (${tenantId}, ${teamChannel}, ${userId('core')}, 'member'),
      (${tenantId}, ${noCoreChannel}, ${userId('lead')}, 'owner'), (${tenantId}, ${noCoreChannel}, ${userId('peer')}, 'member')`
      .execute(tx);
  });
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});

after(async () => {
  Object.assign(console, originals);
  await new Promise((resolve) => { server.close(resolve); });
  await Promise.all([db.destroy(), admin.destroy()]);
});

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch('http://' + base + path, {
    method,
    headers: { cookie: 'dt_user=' + userId(who), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null };
}
/** One request straight to an app of the test's own (a failing audit store, a small limit). */
async function callOn(target: ReturnType<typeof appWith>, who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await target.request(path, {
    method,
    headers: { cookie: 'dt_user=' + userId(who), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null };
}
const refusal = (json: unknown) => (json as { error: { code: string } }).error.code;

const columns = [
  { name: '名稱' + marker, kind: 'text', position: 0, required: true },
  { name: '數量', kind: 'number', position: 1 },
  { name: '日期', kind: 'date', position: 2 },
  { name: '完成', kind: 'checkbox', position: 3 },
  { name: '狀態', kind: 'select', position: 4, options: { choices: ['開', '關'] } },
  { name: '負責人', kind: 'person', position: 5 },
  { name: '連結', kind: 'url', position: 6 },
];
async function newTable(who: Who, scope: 'personal' | 'tenant' | 'channel', level = 'internal', channel = channelId) {
  const response = await call(who, tableApiPaths.tables, {
    name: `${scope}-${randomUUID().slice(0, 6)}-${marker}`, description: '說明' + marker, data_level: level, scope,
    ...(scope === 'channel' ? { channel_id: channel } : {}), columns,
  });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  const table = tableDetail.parse(response.json);
  const col = Object.fromEntries(table.columns.map((column) => [column.kind, column.id]));
  return { id: table.id, col };
}
const auditRows = (objectId: string) => admin.transaction().execute(async (tx) =>
  (await sql<{ action: string; metadata: unknown }>`select action, metadata from audit_records
    where tenant_id = ${tenantId} and object_id = ${objectId} order by seq`.execute(tx)).rows);
/** One table with its columns and rows as stored, read past row security. */
const storedTable = async (id: string) => (await sql<{ everything: unknown }>`select jsonb_build_object(
    'table', (select to_jsonb(t) from data_tables t where t.tenant_id = ${tenantId} and t.id = ${id}),
    'columns', (select jsonb_agg(to_jsonb(c) order by c.id) from data_table_columns c where c.tenant_id = ${tenantId} and c.table_id = ${id}),
    'rows', (select jsonb_agg(to_jsonb(r) order by r.id) from data_table_rows r where r.tenant_id = ${tenantId} and r.table_id = ${id})
  ) as everything`.execute(admin)).rows[0]?.everything;

void test('D5: personal tables are the owner\'s only; another company, a bad id and an archived table are the same 404', async () => {
  const { id } = await newTable('owner', 'personal');
  assert.ok(tableList.parse((await call('owner', tableApiPaths.tables)).json).items.some((item) => item.id === id));
  assert.ok(!tableList.parse((await call('peer', tableApiPaths.tables)).json).items.some((item) => item.id === id));
  for (const who of ['peer', 'core', 'stranger'] as const) {
    assert.equal((await call(who, tableApiPaths.table(id))).status, 404, who);
    assert.equal((await call(who, tableApiPaths.query(id), {})).status, 404, who);
    assert.equal((await call(who, tableApiPaths.rows(id), { rows: [{}] })).status, 404, who);
  }
  assert.equal((await call('owner', tableApiPaths.table('dt_' + randomUUID()))).status, 404);
  assert.equal((await call('owner', tableApiPaths.table('not-an-id'))).status, 404);
  assert.equal((await call('owner', tableApiPaths.table(id), { archived: true }, 'PATCH')).status, 200);
  assert.equal((await call('owner', tableApiPaths.table(id))).status, 404);
  assert.ok(!tableList.parse((await call('owner', tableApiPaths.tables)).json).items.some((item) => item.id === id));
});

void test('create: a channel the caller is not in is 404; a level above the tier and a guest are 403', async () => {
  const body = { name: 'x' + marker, data_level: 'internal', columns: [] };
  assert.equal((await call('peer', tableApiPaths.tables, { ...body, scope: 'channel', channel_id: channelId })).status, 404);
  assert.equal((await call('owner', tableApiPaths.tables, { ...body, scope: 'tenant', data_level: 'confidential' })).status, 403);
  assert.equal((await call('guest', tableApiPaths.tables, { ...body, scope: 'personal', data_level: 'public' })).status, 403);
  await newTable('owner', 'channel');
});

void test('names: a secret table\'s name is free to whoever cannot see it; a table they see at the same level is 409', async () => {
  const name = 'same-name-' + marker;
  const create = (who: Who, named: string, level: string) =>
    call(who, tableApiPaths.tables, { name: named, data_level: level, scope: 'tenant', columns: [] });
  assert.equal((await create('core', name, 'secret')).status, 201);
  assert.equal((await create('owner', name, 'internal')).status, 201, 'no answer tells the secret table exists');
  const taken = await create('owner', name.toUpperCase(), 'internal');
  assert.equal(taken.status, 409);
  assert.equal(refusal(taken.json), 'name_taken');
  const other = 'other-name-' + marker;
  assert.equal((await create('core', other, 'secret')).status, 201);
  const mine = tableDetail.parse((await create('owner', 'third-name-' + marker, 'internal')).json);
  assert.equal((await call('owner', tableApiPaths.table(mine.id), { name: other }, 'PATCH')).status, 200, 'renaming neither');
  assert.equal((await call('owner', tableApiPaths.table(mine.id), { name }, 'PATCH')).status, 409);
});

void test('tenant tables: everyone with the tier reads, only the creator and core write; lowering a level is core only', async () => {
  const { id, col } = await newTable('owner', 'tenant');
  assert.equal((await call('peer', tableApiPaths.table(id))).status, 200);
  assert.equal((await call('peer', tableApiPaths.rows(id), { rows: [{ [col.text]: 'a' }] })).status, 403);
  assert.equal((await call('peer', tableApiPaths.table(id), { name: 'y' + marker }, 'PATCH')).status, 403);
  assert.equal((await call('core', tableApiPaths.rows(id), { rows: [{ [col.text]: 'a' }] })).status, 201);
  assert.equal((await call('owner', tableApiPaths.table(id), { data_level: 'public', expected_data_level: 'internal' }, 'PATCH')).status, 403);
  assert.equal((await call('core', tableApiPaths.table(id), { data_level: 'public', expected_data_level: 'internal' }, 'PATCH')).status, 200);
  const raised = await call('core', tableApiPaths.table(id), { data_level: 'confidential', expected_data_level: 'public' }, 'PATCH');
  assert.equal(raised.status, 200);
  assert.equal((await call('owner', tableApiPaths.table(id))).status, 404, 'above the owner\'s tier now');
});

void test('expected level: an update that expects another level than the table has is 409 level_changed and saves nothing', async () => {
  const { id } = await newTable('owner', 'tenant');
  const path = tableApiPaths.table(id);
  assert.equal((await call('core', path, { data_level: 'confidential', expected_data_level: 'internal' }, 'PATCH')).status, 200);
  const before = (await call('core', path)).json;
  const audited = await auditRows(id);
  const expected = { expected_data_level: 'internal' };
  for (const body of [
    { name: 'other-' + marker, description: 'other' + marker, data_level: 'internal', ...expected },
    { name: 'other-' + marker, ...expected }, { archived: true, ...expected },
  ]) {
    const refused = await call('core', path, body, 'PATCH');
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refusal(refused.json), 'level_changed');
    assert.deepEqual((await call('core', path)).json, before, 'level, name, description and the rest are as they were');
  }
  assert.deepEqual(await auditRows(id), audited, 'nothing in the audit');

  const saved = await call('core', path,
    { name: 'other-' + marker, data_level: 'internal', expected_data_level: 'confidential' }, 'PATCH');
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const table = tableDetail.parse(saved.json);
  assert.deepEqual([table.data_level, table.name], ['internal', 'other-' + marker]);
});

void test('expected level: an update without it is saved as before, whatever level the table has, if it leaves the level alone', async () => {
  for (const level of ['internal', 'confidential'] as const) {
    const { id } = await newTable('core', 'tenant', level);
    const saved = await call('core', tableApiPaths.table(id), { name: level + '-' + marker, description: 'new' + marker }, 'PATCH');
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const table = tableDetail.parse((await call('core', tableApiPaths.table(id))).json);
    assert.deepEqual([table.data_level, table.name, table.description], [level, level + '-' + marker, 'new' + marker]);
    assert.equal((await call('core', tableApiPaths.table(id), { archived: true }, 'PATCH')).status, 200);
  }
});

void test('expected level: an update with a level and no expected level is 400 and saves nothing', async () => {
  const { id } = await newTable('owner', 'tenant');
  const before = await storedTable(id);
  const audited = await auditRows(id);
  for (const level of ['public', 'internal', 'confidential'] as const) {
    for (const body of [{ data_level: level }, { name: 'other-' + marker, description: 'other' + marker, data_level: level }]) {
      const refused = await call('core', tableApiPaths.table(id), body, 'PATCH');
      assert.equal(refused.status, 400, JSON.stringify(body));
      assert.equal(refusal(refused.json), 'BAD_REQUEST');
      assert.deepEqual(await storedTable(id), before, 'nothing changed');
    }
  }
  assert.deepEqual(await auditRows(id), audited, 'nothing in the audit');
});

void test('expected level: the answer tells someone who may not change the table nothing about it or its level', async () => {
  const hidden = (await newTable('owner', 'personal')).id;
  const readOnly = (await newTable('owner', 'tenant')).id;
  const missing = 'dt_' + randomUUID();
  const before = [await storedTable(hidden), await storedTable(readOnly)];
  const change = (who: Who, id: string, body: object) => call(who, tableApiPaths.table(id), body, 'PATCH');
  const bodies = (['public', 'internal', 'confidential', 'secret'] as const)
    .flatMap((level) => [{ expected_data_level: level }, { data_level: 'confidential', expected_data_level: level }]);

  for (const who of ['peer', 'stranger'] as const) {
    const unknown = await change(who, missing, { name: 'x' + marker });
    assert.equal(unknown.status, 404);
    for (const body of bodies) {
      assert.deepEqual(await change(who, hidden, body), unknown, who + ', a table they cannot read: ' + JSON.stringify(body));
      assert.deepEqual(await change(who, missing, body), unknown, who + ', no such table: ' + JSON.stringify(body));
    }
  }
  const forbidden = await change('peer', readOnly, { name: 'x' + marker });
  assert.equal(forbidden.status, 403);
  for (const body of bodies) assert.deepEqual(await change('peer', readOnly, body), forbidden, 'reads only: ' + JSON.stringify(body));

  // Without the expected level the answer is about the request alone: the same for every table and for none.
  const incomplete = await change('core', readOnly, { data_level: 'confidential' });
  assert.equal(incomplete.status, 400);
  for (const id of [hidden, readOnly, missing]) assert.deepEqual(await change('peer', id, { data_level: 'confidential' }), incomplete);
  assert.deepEqual([await storedTable(hidden), await storedTable(readOnly)], before, 'nothing changed');
});

void test('expected level: an update that waits for a concurrent edit is compared with the level that edit leaves', async () => {
  const { id } = await newTable('owner', 'tenant');
  const path = tableApiPaths.table(id);
  const waiting: ReturnType<typeof call>[] = [];
  await withSession(db, { tenantId, userId: userId('core') }, async (tx) => {
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0]?.pid;
    assert.ok(pid);
    await sql`update data_tables set data_level = 'confidential' where id = ${id}`.execute(tx);
    waiting.push(call('core', path, { name: 'waiting-' + marker, data_level: 'internal', expected_data_level: 'internal' }, 'PATCH'));
    const deadline = Date.now() + 10_000;
    while ((await sql`select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.length === 0) {
      assert.ok(Date.now() < deadline, 'the update waits for the edit');
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
  });
  const [refused] = await Promise.all(waiting);
  assert.ok(refused);
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.equal(refusal(refused.json), 'level_changed');
  const table = tableDetail.parse((await call('core', path)).json);
  assert.equal(table.data_level, 'confidential');
  assert.notEqual(table.name, 'waiting-' + marker);
});

void test('cells: unknown column, wrong type, a choice not listed, a person of another company and a missing required cell are 400', async () => {
  const { id, col } = await newTable('owner', 'personal');
  const ok = { [col.text]: 'a' + marker };
  const bad = [
    { ...ok, ['dc_' + randomUUID()]: 'x' }, { ...ok, [col.number]: '3' }, { ...ok, [col.date]: '2026-13-01' },
    { ...ok, [col.checkbox]: 'yes' }, { ...ok, [col.select]: '半開' }, { ...ok, [col.person]: userId('stranger') },
    { ...ok, [col.url]: 'javascript:alert(1)' }, { [col.number]: 1 }, { [col.text]: '' },
  ];
  for (const cells of bad) {
    const response = await call('owner', tableApiPaths.rows(id), { rows: [cells] });
    assert.equal(response.status, 400, JSON.stringify(cells));
    assert.equal(refusal(response.json), 'invalid_cells');
  }
  const created = await call('owner', tableApiPaths.rows(id), { rows: [{ ...ok, [col.number]: 2.5, [col.date]: '2026-12-12',
    [col.checkbox]: true, [col.select]: '開', [col.person]: userId('peer'), [col.url]: 'https://example.test/a' }] });
  assert.equal(created.status, 201);
  const row = tableRowList.parse(created.json).items[0];
  assert.equal(row.version, 1);
  const twice = await call('owner', tableApiPaths.rows(id), { rows: [{ ...ok, [col.person]: userId('core') },
    { ...ok, [col.person]: userId('core') }] });
  assert.equal(twice.status, 201, 'one person in two rows is still one person of this company');
  assert.equal(row.created_by, userId('owner'));
  const cleared = await call('owner', tableApiPaths.row(id, row.id), { cells: { [col.text]: null }, version: 1 }, 'PATCH');
  assert.equal(cleared.status, 400, 'a required cell cannot be cleared');
});

void test('optimistic lock: the second writer with the same version gets 409 stale_row and the current row', async () => {
  const { id, col } = await newTable('owner', 'channel');
  const row = tableRowList.parse((await call('owner', tableApiPaths.rows(id), { rows: [{ [col.text]: 'v1' }] })).json).items[0];
  assert.ok(row);
  const [first, second] = await Promise.all([
    call('owner', tableApiPaths.row(id, row.id), { cells: { [col.number]: 1 }, version: 1 }, 'PATCH'),
    call('core', tableApiPaths.row(id, row.id), { cells: { [col.number]: 2 }, version: 1 }, 'PATCH'),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const won = tableRow.parse((first.status === 200 ? first : second).json);
  const stale = tableStaleRowError.parse((first.status === 409 ? first : second).json);
  assert.equal(stale.error.code, 'stale_row');
  assert.deepEqual(stale.row, won);
  assert.equal(won.version, 2);
  const merged = tableRow.parse((await call('owner', tableApiPaths.row(id, row.id),
    { cells: { [col.number]: null, [col.checkbox]: false }, version: 2 }, 'PATCH')).json);
  assert.deepEqual(merged.cells, { [col.text]: 'v1', [col.checkbox]: false }, 'cells merge; null clears one');
  assert.equal((await call('owner', tableApiPaths.row(id, 'drw_' + randomUUID()), { cells: {}, version: 1 }, 'PATCH')).status, 404);
});

void test('by_agent: an edit by a person clears the agent label; a body cannot set it; no agent id comes back', async () => {
  const { id, col } = await newTable('owner', 'channel');
  const created = await call('owner', tableApiPaths.rows(id), { rows: [{ [col.text]: 'a' }, { [col.text]: 'b' }] });
  const { items } = tableRowList.parse(created.json);
  assert.equal(items.length, 2);
  const [row, other] = items;
  assert.equal(row.by_agent, false, 'a person added it');
  // What does for a task of the owner's agent.
  await withSession(db, { tenantId, userId: userId('owner') }, (tx) => sql`update data_table_rows
    set cells = cells || ${JSON.stringify({ [col.number]: 1 })}::jsonb, updated_by_agent = ${agentId}
    where table_id = ${id}`.execute(tx));
  const read = async () => {
    const response = await call('core', tableApiPaths.query(id), {});
    assert.ok(!JSON.stringify(response.json).includes(agentId), 'readers see that an agent wrote, not which one');
    return new Map(tableRowsPage.parse(response.json).items.map((item) => [item.id, item]));
  };
  const labelled = await read();
  assert.equal(labelled.get(row.id)?.by_agent, true);
  assert.equal(labelled.get(row.id)?.updated_by, userId('owner'), 'the person stays responsible');
  for (const label of [{ by_agent: true }, { by_agent: false }, { updated_by_agent: agentId }]) {
    assert.equal((await call('core', tableApiPaths.row(id, row.id), { cells: {}, version: 2, ...label }, 'PATCH')).status, 400);
    assert.equal((await call('core', tableApiPaths.rows(id), { rows: [{ [col.text]: 'c' }], ...label })).status, 400);
  }
  const stale = await call('core', tableApiPaths.row(id, row.id), { cells: {}, version: 1 }, 'PATCH');
  assert.equal(tableStaleRowError.parse(stale.json).row.by_agent, true, 'a refused edit leaves the label');
  const edited = tableRow.parse((await call('core', tableApiPaths.row(id, row.id),
    { cells: { [col.number]: 2 }, version: 2 }, 'PATCH')).json);
  assert.equal(edited.by_agent, false, 'the person\'s edit clears the label');
  assert.equal(edited.updated_by, userId('core'));
  const after = await read();
  assert.equal(after.get(row.id)?.by_agent, false);
  assert.equal(after.get(other.id)?.by_agent, true, 'only the edited row changes');
});

void test('by_agent on a table: an Agent made it or not, also after a person edits it; no agent id in any answer', async () => {
  const made = `dt_agent_${suffix}`;
  const answers: unknown[] = [];
  const kept = async (...args: Parameters<typeof call>) => {
    const response = await call(...args);
    answers.push(response.json);
    return response;
  };
  // What does for a task of the owner's agent.
  await withSession(db, { tenantId, userId: userId('owner') }, (tx) => sql`insert into data_tables
    (tenant_id, id, name, description, data_level, scope, channel_id, created_by_agent)
    values (${tenantId}, ${made}, ${'agent-' + marker}, '', 'internal', 'channel', ${channelId}, ${agentId})`.execute(tx));
  const created = await kept('owner', tableApiPaths.tables, {
    name: 'person-' + marker, data_level: 'internal', scope: 'channel', channel_id: channelId, columns,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const own = tableDetail.parse(created.json);
  assert.equal(own.by_agent, false, 'a person made it');

  const labels = async () => {
    const list = tableList.parse((await kept('core', tableApiPaths.tables)).json);
    const label = async (id: string) => [list.items.find((item) => item.id === id)?.by_agent,
      tableDetail.parse((await kept('core', tableApiPaths.table(id))).json).by_agent];
    return { made: await label(made), own: await label(own.id) };
  };
  assert.deepEqual(await labels(), { made: [true, true], own: [false, false] });
  for (const [id, byAgent] of [[made, true], [own.id, false]] as const) {
    const changed = await kept('core', tableApiPaths.table(id), { description: 'a person wrote this' }, 'PATCH');
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    assert.equal(tableDetail.parse(changed.json).by_agent, byAgent, 'editing a table does not change who made it');
  }
  assert.deepEqual(await labels(), { made: [true, true], own: [false, false] });
  // The answers as sent, not parsed: the contract would drop a field it does not know.
  assert.doesNotMatch(JSON.stringify(answers), /agt_/, 'readers see that an agent made it, not which one');
});

void test('filters bind every value: quotes, %, \\ and JSON characters are text; numbers and dates compare as such', async () => {
  const { id, col } = await newTable('owner', 'personal');
  const texts = [`O'Brien${marker}`, '100%', 'a_b', 'back\\slash', '{"x":1}', '\'); drop table data_table_rows; --', 'plain'];
  const numbers = [9, 10, 100, -1.5, 2, 3, null];
  const dates = ['2026-01-09', '2026-01-10', '2025-12-31', null, '2026-02-01', '2026-01-01', '2026-01-02'];
  const rows = texts.map((text, index) => ({
    [col.text]: text, ...(numbers[index] === null ? {} : { [col.number]: numbers[index] }),
    ...(dates[index] === null ? {} : { [col.date]: dates[index] }),
  }));
  assert.equal((await call('owner', tableApiPaths.rows(id), { rows })).status, 201);
  const query = async (body: object) => {
    const response = await call('owner', tableApiPaths.query(id), body);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return tableRowsPage.parse(response.json);
  };
  const textsOf = (page: { items: { cells: Record<string, unknown> }[] }) => page.items.map((item) => item.cells[col.text]);
  for (const value of texts) {
    assert.deepEqual(textsOf(await query({ filters: [{ column_id: col.text, op: 'eq', value }] })), [value]);
  }
  assert.deepEqual(textsOf(await query({ filters: [{ column_id: col.text, op: 'contains', value: '%' }] })), ['100%']);
  // '_' is a character, not LIKE's any-one-character (which would match every row).
  assert.deepEqual(textsOf(await query({ filters: [{ column_id: col.text, op: 'contains', value: '_' }] })).sort(),
    ['a_b', texts[5]].sort());
  assert.deepEqual(textsOf(await query({ filters: [{ column_id: col.text, op: 'contains', value: '\\' }] })), ['back\\slash']);
  assert.deepEqual(textsOf(await query({ filters: [{ column_id: col.text, op: 'contains', value: "o'brien" }] })), [texts[0]]);
  // Numbers as numbers: 10 and 100 are above 9 (as text, "10" < "9").
  const above9 = await query({ filters: [{ column_id: col.number, op: 'gt', value: 9 }], sort: { column_id: col.number, direction: 'asc' } });
  assert.deepEqual(above9.items.map((item) => item.cells[col.number]), [10, 100]);
  const before = await query({ filters: [{ column_id: col.date, op: 'lt', value: '2026-01-09' }], sort: { column_id: col.date, direction: 'asc' } });
  assert.deepEqual(before.items.map((item) => item.cells[col.date]), ['2025-12-31', '2026-01-01', '2026-01-02']);
  assert.equal((await query({ filters: [{ column_id: col.number, op: 'empty' }] })).total, 1);
  const sorted = await query({ sort: { column_id: col.number, direction: 'desc' } });
  assert.deepEqual(sorted.items.map((item) => item.cells[col.number] ?? null), [100, 10, 9, 3, 2, -1.5, null], 'nulls last');
  // Pages: total is the whole match, the cursor goes on where the page ended.
  const first = await query({ limit: 3, sort: { column_id: col.number, direction: 'desc' } });
  assert.equal(first.total, 7);
  assert.ok(first.next_cursor);
  const second = await query({ limit: 3, cursor: first.next_cursor, sort: { column_id: col.number, direction: 'desc' } });
  assert.deepEqual(second.items.map((item) => item.cells[col.number]), [3, 2, -1.5]);
  for (const body of [
    { filters: [{ column_id: col.text, op: 'gt', value: 1 }] },
    { filters: [{ column_id: col.number, op: 'contains', value: '1' }] },
    { filters: [{ column_id: col.date, op: 'gt', value: 5 }] },
    { filters: [{ column_id: 'dc_' + randomUUID(), op: 'empty' }] },
    { sort: { column_id: 'dc_' + randomUUID(), direction: 'asc' } },
  ]) {
    const response = await call('owner', tableApiPaths.query(id), body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(refusal(response.json), 'invalid_filter');
  }
  assert.equal((await call('owner', tableApiPaths.query(id), { cursor: 'bm90LWpzb24' })).status, 400);
  const count = await withSession(db, { tenantId, userId: userId('owner') }, async (tx) =>
    (await sql<{ n: string }>`select count(*) as n from data_table_rows where table_id = ${id}`.execute(tx)).rows[0]?.n);
  assert.equal(Number(count), 7, 'the injection text stayed a value');
});

void test('columns: a kind change needs an empty column; removing one takes its key out of every row', async () => {
  const { id, col } = await newTable('owner', 'personal');
  await call('owner', tableApiPaths.rows(id), { rows: [{ [col.text]: 'a', [col.number]: 1 }, { [col.text]: 'b', [col.number]: 2 }] });
  const changed = await call('owner', tableApiPaths.column(id, col.number), { kind: 'text' }, 'PATCH');
  assert.equal(changed.status, 409);
  assert.equal(refusal(changed.json), 'column_not_empty');
  assert.equal((await call('owner', tableApiPaths.column(id, col.url), { kind: 'select' }, 'PATCH')).status, 400,
    'select needs its choices');
  assert.equal((await call('owner', tableApiPaths.column(id, col.url), { kind: 'text' }, 'PATCH')).status, 200);
  const taken = await call('owner', tableApiPaths.columns(id), { name: '名稱' + marker, kind: 'text', position: 9 });
  assert.equal(taken.status, 409);
  assert.equal(refusal(taken.json), 'column_name_taken');
  assert.equal((await call('owner', tableApiPaths.column(id, col.number), undefined, 'DELETE')).status, 204);
  const page = tableRowsPage.parse((await call('owner', tableApiPaths.query(id), {})).json);
  assert.ok(page.items.every((item) => !(col.number in item.cells)));
  assert.equal(tableDetail.parse((await call('owner', tableApiPaths.table(id))).json).column_count, columns.length - 1);
});

void test('audit: table changes with ids only; cell edits are not audited one by one; nothing reaches the log', async () => {
  const { id, col } = await newTable('core', 'tenant');
  await call('core', tableApiPaths.table(id), { name: 'renamed-' + marker }, 'PATCH');
  await call('core', tableApiPaths.table(id), { data_level: 'confidential', expected_data_level: 'internal' }, 'PATCH');
  const added = await call('core', tableApiPaths.columns(id), { name: '備註' + marker, kind: 'text', position: 9 });
  const addedId = (added.json as { id: string }).id;
  await call('core', tableApiPaths.column(id, addedId), { name: '備註2' + marker }, 'PATCH');
  await call('core', tableApiPaths.column(id, addedId), undefined, 'DELETE');
  const row = tableRowList.parse((await call('core', tableApiPaths.rows(id), { rows: [{ [col.text]: 'cell' + marker }] })).json).items[0];
  await call('core', tableApiPaths.row(id, row.id), { cells: { [col.text]: 'cell2' + marker }, version: 1 }, 'PATCH');
  await call('core', tableApiPaths.row(id, row.id), undefined, 'DELETE');
  await call('core', tableApiPaths.table(id), { archived: true }, 'PATCH');
  const rows = await auditRows(id);
  assert.deepEqual(rows.map((item) => item.action), ['table.created', 'table.renamed', 'table.level_changed',
    'table.column_added', 'table.column_updated', 'table.column_removed', 'table.archived']);
  assert.deepEqual(rows[2]?.metadata, { from: 'internal', to: 'confidential' });
  assert.ok(!JSON.stringify(rows).includes(marker), 'no name, description or cell in the audit');
  assert.ok(!logged.join('\n').includes(marker), 'no name or cell in the server log');
});

void test('audit store down: every table change answers 500 and changes nothing; with the store back the same change works', async () => {
  // Refuses the table records only; everything before them works.
  let refused = 0;
  const broken = appWith({ record: (tx, input) => {
    if (!input.action.startsWith('table.')) return audit.record(tx, input);
    refused += 1;
    return Promise.reject(new Error('audit store down'));
  } });
  const stored = async () => (await admin.transaction().execute((tx) => sql<{ everything: unknown }>`select jsonb_build_object(
      'tables', (select jsonb_agg(to_jsonb(t) order by t.id) from data_tables t where t.tenant_id = ${tenantId}),
      'columns', (select jsonb_agg(to_jsonb(c) order by c.id) from data_table_columns c where c.tenant_id = ${tenantId}),
      'rows', (select jsonb_agg(to_jsonb(r) order by r.id) from data_table_rows r where r.tenant_id = ${tenantId}),
      'audit', (select count(*) from audit_records a where a.tenant_id = ${tenantId})) as everything`.execute(tx))).rows[0]?.everything;
  const change = async (what: string, path: string, body: object | undefined, method: string, done: number) => {
    const before = await stored();
    const seen = refused;
    const failed = await callOn(broken, 'core', path, body, method);
    assert.equal(failed.status, 500, what + ': ' + failed.text);
    assert.equal(refusal(failed.json), 'INTERNAL', what);
    assert.ok(!failed.text.includes(marker), what + ': no name or cell in the answer');
    assert.equal(refused, seen + 1, what + ': the audit record is what failed');
    assert.deepEqual(await stored(), before, what + ': nothing changed');
    const worked = await call('core', path, body, method);
    assert.equal(worked.status, done, what + ': ' + JSON.stringify(worked.json));
    assert.notDeepEqual(await stored(), before, what + ': control, the same request changes something');
    return worked.json;
  };
  const table = tableDetail.parse(await change('create', tableApiPaths.tables,
    { name: 'audited-' + marker, description: '說明' + marker, data_level: 'internal', scope: 'tenant', columns }, 'POST', 201));
  const path = tableApiPaths.table(table.id);
  await change('rename', path, { name: 'audited-again-' + marker }, 'PATCH', 200);
  await change('level', path, { data_level: 'confidential', expected_data_level: 'internal' }, 'PATCH', 200);
  const added = await change('add a column', tableApiPaths.columns(table.id),
    { name: '備註' + marker, kind: 'text', position: 9 }, 'POST', 201) as { id: string };
  const column = tableApiPaths.column(table.id, added.id);
  await change('change a column', column, { name: '備註2' + marker }, 'PATCH', 200);
  // A cell in the column: a failed removal keeps it too.
  const named = table.columns[0]?.id ?? '';
  assert.equal((await call('core', tableApiPaths.rows(table.id), { rows: [{ [named]: 'a', [added.id]: 'cell' + marker }] })).status, 201);
  await change('remove a column', column, undefined, 'DELETE', 204);
  await change('archive', path, { archived: true }, 'PATCH', 200);
  assert.deepEqual((await auditRows(table.id)).map((item) => item.action), ['table.created', 'table.renamed', 'table.level_changed',
    'table.column_added', 'table.column_updated', 'table.column_removed', 'table.archived'], 'one record for each change that worked');
});

void test('read limit: the list, one table and its rows share one limit per person, 429 past it; others and changes go on', async () => {
  const { id, col } = await newTable('owner', 'tenant');
  const strict = appWith(audit, { ...relaxed(), read: slidingWindowLimiter(3, 60_000) });
  const reads: [string, object | undefined][] = [
    [tableApiPaths.tables, undefined], [tableApiPaths.table(id), undefined], [tableApiPaths.query(id), {}],
  ];
  for (const [path, body] of reads) assert.equal((await callOn(strict, 'owner', path, body)).status, 200, path);
  for (const [path, body] of reads) {
    const limited = await callOn(strict, 'owner', path, body);
    assert.equal(limited.status, 429, path);
    assert.equal(refusal(limited.json), 'RATE_LIMITED', path);
  }
  for (const [path, body] of reads) assert.equal((await callOn(strict, 'peer', path, body)).status, 200, 'someone else: ' + path);
  assert.equal((await callOn(strict, 'owner', tableApiPaths.rows(id), { rows: [{ [col.text]: 'a' }] })).status, 201,
    'a change is not counted as a read');
});

void test('write limit: every table change shares one limit per person, 429 past it and nothing changes; others and reads go on', async () => {
  const { id, col } = await newTable('owner', 'tenant');
  const cells = { [col.text]: 'kept' };
  const strict = appWith(audit, { ...relaxed(), post: slidingWindowLimiter(1, 60_000) });
  const first = await callOn(strict, 'owner', tableApiPaths.rows(id), { rows: [cells] });
  assert.equal(first.status, 201, first.text);
  const rowsNow = async () => tableRowList.parse((await call('owner', tableApiPaths.query(id), {})).json).items;
  const detailNow = async () => tableDetail.parse((await call('owner', tableApiPaths.table(id))).json);
  const [row] = await rowsNow();
  assert.ok(row);
  const state = async () => ({ rows: await rowsNow(), table: await detailNow(), audit: await auditRows(id) });
  const before = await state();
  const changes: [string, string, object | undefined][] = [
    ['POST', tableApiPaths.tables, { name: 'limited-' + marker, data_level: 'internal', scope: 'personal', columns: [] }],
    ['PATCH', tableApiPaths.table(id), { name: 'limited-' + marker }],
    ['POST', tableApiPaths.columns(id), { name: 'limited', kind: 'text', position: 9 }],
    ['PATCH', tableApiPaths.column(id, col.number), { name: 'limited' }],
    ['DELETE', tableApiPaths.column(id, col.number), undefined],
    ['POST', tableApiPaths.rows(id), { rows: [cells] }],
    ['PATCH', tableApiPaths.row(id, row.id), { version: row.version, cells: { [col.text]: 'limited' } }],
    ['DELETE', tableApiPaths.row(id, row.id), undefined],
  ];
  for (const [method, path, body] of changes) {
    const limited = await callOn(strict, 'owner', path, body, method);
    assert.equal(limited.status, 429, method + ' ' + path);
    assert.equal(refusal(limited.json), 'RATE_LIMITED', method + ' ' + path);
  }
  assert.deepEqual(await state(), before, 'nothing changed');
  assert.equal((await callOn(strict, 'owner', tableApiPaths.query(id), {})).status, 200, 'a read is not counted as a change');
  assert.equal((await callOn(strict, 'core', tableApiPaths.rows(id), { rows: [cells] })).status, 201, 'someone else goes on');
});

/** The three changes only who manages the table makes, through the API; the last one archives it. */
const manageThroughApi = (who: Who, id: string, columnId: string): [string, number, () => ReturnType<typeof call>][] => [
  ['raise the level', 200, () => call(who, tableApiPaths.table(id), { data_level: 'internal', expected_data_level: 'public' }, 'PATCH')],
  ['remove a column', 204, () => call(who, tableApiPaths.column(id, columnId), undefined, 'DELETE')],
  ['archive', 200, () => call(who, tableApiPaths.table(id), { archived: true }, 'PATCH')],
];
/** The same three as plain SQL of the app role, without the API. */
const manageThroughSql = (who: Who, id: string, columnId: string) => ([
  ['raise the level', sql`update data_tables set data_level = 'internal' where id = ${id}`],
  ['remove a column', sql`delete from data_table_columns where id = ${columnId}`],
  ['archive', sql`update data_tables set archived = true where id = ${id}`],
] as const).map(([what, statement]) => [what, async () => Number((await withSession(db,
  { tenantId: tenantOf(who), userId: userId(who) }, (tx) => statement.execute(tx))).numAffectedRows)] as const);
// The triggers' own messages: row security answers 42501 too, so the code alone cannot tell which guard refused.
const notManager = { code: '42501', message: /^only the table's creator, a channel owner or a core member may / };

void test('channel tables: an ordinary member does not archive, change the level or remove a column, by the API or by SQL', async () => {
  const { id, col } = await newTable('owner', 'channel', 'public', teamChannel);
  assert.equal((await call('peer', tableApiPaths.rows(id), { rows: [{ [col.text]: 'a', [col.number]: 1 }] })).status, 201);
  const before = await storedTable(id);
  for (const [what, , change] of manageThroughApi('peer', id, col.number)) {
    const refused = await change();
    assert.equal(refused.status, 403, what);
    assert.equal(refusal(refused.json), 'FORBIDDEN', what);
    assert.deepEqual(await storedTable(id), before, what + ': nothing changed');
  }
  // One change they may make does not carry along one they may not.
  assert.equal((await call('peer', tableApiPaths.table(id), { name: 'both' + marker, archived: true }, 'PATCH')).status, 403);
  for (const [what, change] of manageThroughSql('peer', id, col.number)) {
    await assert.rejects(change(), notManager, what);
  }
  assert.deepEqual(await storedTable(id), before, 'nothing changed');
  assert.deepEqual((await auditRows(id)).map((item) => item.action), ['table.created'], 'no record of a refused change');

  // Lowering is refused for the same reason, before the rule that only core lowers.
  const inner = await newTable('owner', 'channel', 'internal', teamChannel);
  assert.equal((await call('peer', tableApiPaths.table(inner.id), { data_level: 'public', expected_data_level: 'internal' }, 'PATCH')).status, 403);
  await assert.rejects(withSession(db, { tenantId, userId: userId('peer') }, (tx) =>
    sql`update data_tables set data_level = 'public' where id = ${inner.id}`.execute(tx)), notManager);
});

void test('channel tables: the creator, a channel owner and a core member archive, change the level and remove a column', async () => {
  // Each of them has only one of the three reasons: peer made the tables of lead and core.
  for (const [who, creator] of [['owner', 'owner'], ['lead', 'peer'], ['core', 'peer']] as const) {
    const { id, col } = await newTable(creator, 'channel', 'public', teamChannel);
    for (const [what, done, change] of manageThroughApi(who, id, col.number)) {
      const response = await change();
      assert.equal(response.status, done, `${who}: ${what}: ${JSON.stringify(response.json)}`);
    }
    assert.deepEqual((await auditRows(id)).map((item) => item.action),
      ['table.created', 'table.level_changed', 'table.column_removed', 'table.archived'], who);
    assert.equal((await call(creator, tableApiPaths.table(id))).status, 404, who + ': archived');
    const direct = await newTable(creator, 'channel', 'public', teamChannel);
    for (const [what, change] of manageThroughSql(who, direct.id, direct.col.number)) {
      assert.equal(await change(), 1, `${who}: ${what} by SQL`);
    }
  }
  // Managing a table does not lift the rule on lowering.
  const { id } = await newTable('peer', 'channel', 'internal', teamChannel);
  for (const who of ['peer', 'lead'] as const) {
    assert.equal((await call(who, tableApiPaths.table(id), { data_level: 'public', expected_data_level: 'internal' }, 'PATCH')).status, 403, who);
  }
  assert.equal((await call('core', tableApiPaths.table(id), { data_level: 'public', expected_data_level: 'internal' }, 'PATCH')).status, 200);
});

void test('channel tables: an ordinary member still renames, describes, adds and changes columns, and edits rows', async () => {
  const { id, col } = await newTable('owner', 'channel', 'internal', teamChannel);
  const table = tableDetail.parse((await call('peer', tableApiPaths.table(id))).json);
  // The level it already has is no change of level.
  const renamed = await call('peer', tableApiPaths.table(id),
    { name: 'by-peer-' + marker, description: 'by peer', data_level: table.data_level, expected_data_level: table.data_level }, 'PATCH');
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  assert.equal(tableDetail.parse(renamed.json).description, 'by peer');
  const added = await call('peer', tableApiPaths.columns(id), { name: '備註' + marker, kind: 'text', position: 9 });
  assert.equal(added.status, 201);
  const addedId = (added.json as { id: string }).id;
  assert.equal((await call('peer', tableApiPaths.column(id, addedId), { name: '備註2' + marker }, 'PATCH')).status, 200);
  const created = await call('peer', tableApiPaths.rows(id), { rows: [{ [col.text]: 'a' }] });
  assert.equal(created.status, 201);
  const row = tableRowList.parse(created.json).items[0];
  assert.equal((await call('peer', tableApiPaths.row(id, row.id), { cells: { [addedId]: 'b' }, version: 1 }, 'PATCH')).status, 200);
  assert.equal((await call('peer', tableApiPaths.row(id, row.id), undefined, 'DELETE')).status, 204);
  // Adding a column does not make it theirs to remove.
  assert.equal((await call('peer', tableApiPaths.column(id, addedId), undefined, 'DELETE')).status, 403);
  assert.equal((await call('peer', tableApiPaths.column(id, 'dc_' + randomUUID()), undefined, 'DELETE')).status, 404, 'no such column');
});

void test('a core member outside the channel does not reach its table; its owner does', async () => {
  const { id, col } = await newTable('peer', 'channel', 'public', noCoreChannel);
  const before = await storedTable(id);
  for (const [what, , change] of manageThroughApi('core', id, col.number)) assert.equal((await change()).status, 404, what);
  for (const [what, change] of manageThroughSql('core', id, col.number)) assert.equal(await change(), 0, what);
  assert.deepEqual(await storedTable(id), before, 'nothing changed');
  for (const [what, done, change] of manageThroughApi('lead', id, col.number)) assert.equal((await change()).status, done, what);
});

void test('company and personal tables: the creator archives, changes the level and removes a column; core does on company ones', async () => {
  for (const [who, scope] of [['owner', 'tenant'], ['core', 'tenant'], ['owner', 'personal']] as const) {
    const { id, col } = await newTable('owner', scope, 'public');
    const before = await storedTable(id);
    // lead owns channels, which gives nothing on a table outside them.
    for (const other of ['peer', 'lead'] as const) {
      for (const [what, , change] of manageThroughApi(other, id, col.number)) {
        assert.equal((await change()).status, scope === 'personal' ? 404 : 403, `${other}: ${what} (${scope})`);
      }
    }
    assert.deepEqual(await storedTable(id), before, scope + ': nothing changed');
    for (const [what, done, change] of manageThroughApi(who, id, col.number)) {
      assert.equal((await change()).status, done, `${who}: ${what} (${scope})`);
    }
  }
});

void test('deleting a table takes its columns and rows along (migration 162 guards columns of a table that stays)', async () => {
  const { id, col } = await newTable('owner', 'channel', 'public', teamChannel);
  assert.equal((await call('owner', tableApiPaths.rows(id), { rows: [{ [col.text]: 'a' }] })).status, 201);
  // The app role cannot delete a table. Signed in, because clearing a column stamps the person on its rows (129).
  await withSession(admin, { tenantId, userId: userId('owner') }, (tx) =>
    sql`delete from data_tables where tenant_id = ${tenantId} and id = ${id}`.execute(tx));
  assert.deepEqual(await storedTable(id), { table: null, columns: null, rows: null });
});

void test('a workspace keeps at most 200 unarchived tables (migration 130 counts all of them, not only the visible ones)', async () => {
  const core = { tenantId, userId: userId('core') };
  const fill = (tx: Parameters<Parameters<typeof withSession>[2]>[0], name: string) =>
    sql`insert into data_tables (tenant_id, id, name, data_level, scope)
      values (${tenantId}, ${'dt_fill_' + name + '_' + suffix}, ${'fill ' + name}, 'public', 'personal')`.execute(tx);
  // Counted as the owner of the database: the other tests' personal tables are hidden from core, and they count too.
  const have = Number((await sql<{ n: string }>`select count(*) as n from data_tables where tenant_id = ${tenantId}
    and not archived`.execute(admin)).rows[0]?.n);
  await withSession(db, core, async (tx) => {
    for (let index = have; index < 200; index += 1) await fill(tx, String(index));
  });
  const refused = await call('owner', tableApiPaths.tables, { name: 'one more', data_level: 'public', scope: 'personal', columns: [] });
  assert.equal(refused.status, 409);
  assert.equal(refusal(refused.json), 'too_many_tables');
  await withSession(db, core, (tx) => sql`update data_tables set archived = true where id = ${'dt_fill_199_' + suffix}`.execute(tx));
  assert.equal((await call('owner', tableApiPaths.tables, { name: 'one more', data_level: 'public', scope: 'personal', columns: [] }))
    .status, 201, 'an archived table frees its place');
  await withSession(db, core, (tx) => sql`update data_tables set archived = true where id = ${'dt_fill_198_' + suffix}`.execute(tx));
  // One place left and two creates at once: the second waits for the first and then sees the workspace full.
  // The outcome of race_b is taken when race_b starts: its refusal can arrive before the commit of race_a has returned.
  let second: Promise<unknown> | undefined;
  await withSession(db, core, async (tx) => {
    await fill(tx, 'race_a');
    second = withSession(db, core, (other) => fill(other, 'race_b')).then(() => 'race_b was created', (error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  assert.match(String(await second), /too_many_tables/, 'the race_b create sees race_a and the workspace full');
});

void test('an archived table does not come back: not through PATCH, not by a direct update of the app role', async () => {
  const id = 'dt_fill_198_' + suffix;
  assert.equal((await call('core', tableApiPaths.table(id), { archived: false }, 'PATCH')).status, 400, 'archived only takes true');
  assert.equal((await call('core', tableApiPaths.table(id), { name: 'back', archived: true }, 'PATCH')).status, 404);
  const changed = await withSession(db, { tenantId, userId: userId('core') }, async (tx) =>
    (await sql`update data_tables set archived = false where id = ${id}`.execute(tx)).numAffectedRows);
  assert.equal(changed, 0n, 'the update policy only reaches unarchived tables, so the limit needs no UPDATE trigger');
});
