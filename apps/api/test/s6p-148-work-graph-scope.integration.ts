import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { z } from 'zod';
import { audit } from '@brain-ripple/audit';
import { decisionApiPaths, decisionDetail, decisionViewPage } from '@brain-ripple/contracts/decisions';
import { dataLevel, dataLevelRank, tierDataCeiling } from '@brain-ripple/contracts/policy';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { joinAsFixture } from './fixture-member.ts';
import type { FixtureTier } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL (the knowledge role and fixture levels)');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => { await db.destroy(); await admin.destroy(); });

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
type Who = 'cora' | 'ivan' | 'erin' | 'gina' | 'gwen';
// gwen: a second guest (security M-1b, a guest opening a space to another guest).
const tiers: Record<Who, FixtureTier> = { cora: 'core', ivan: 'inner', erin: 'outer', gina: 'guest', gwen: 'guest' };
const people: Record<string, string> = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_wgs_' + name + '_' + run]));

const authz = memoryAuthz();
const app = createApp(db, (request) => {
  const who = request.headers.get('x-fixture-user');
  return Promise.resolve(who && people[who] ? { tenantId, userId: people[who] } : null);
}, audit, { authz });
const call = async (who: Who, path: string, method = 'GET', body?: object) => {
  const response = await app.request('/api' + path, {
    method, headers: { 'x-fixture-user': who, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null };
};
const created = z.object({ id: z.string() });
const make = async (who: Who, path: string, body: object) => {
  const response = await call(who, path, 'POST', body);
  assert.equal(response.status, 201, path + ' ' + JSON.stringify(response.json));
  return created.parse(response.json).id;
};
const setLevel = (table: 'work_items' | 'sources' | 'decisions', id: string, level: string) =>
  sql`update ${sql.table(table)} set data_level = ${level} where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
/** Whether the database shows the person this work item (RLS alone, without the API's read_<level> check). */
const rowShown = async (who: Who, id: string) => (await withSession(db, { tenantId, userId: people[who] }, (tx) =>
  sql`select 1 from work_items where id = ${id}`.execute(tx))).rows.length === 1;
const ids = (json: unknown) => z.object({ items: z.array(created) }).parse(json).items.map((item) => item.id);

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, tier] of Object.entries(tiers)) {
      await tx.insertInto('user').values({ id: people[name], name, email: people[name] + '@example.test', emailVerified: true })
        .execute();
      await joinAsFixture(tx, tenantId, people[name], tier);
    }
  });
  await authz.syncTenantTiers(tenantId, Object.entries(tiers).map(([name, tier]) => ({ user_id: people[name], tier })));
});

void test('the database ceiling is policy.ts tierDataCeiling, every tier and level; no user reads nothing', async () => {
  for (const [name, tier] of Object.entries(tiers)) {
    const seen = await withSession(db, { tenantId, userId: people[name] }, async (tx) => Object.fromEntries(await Promise.all(
      dataLevel.options.map(async (level) => [level, (await sql<{ ok: boolean }>`select br_reads_level(${level}) as ok`
        .execute(tx)).rows[0].ok] as const))));
    const expected = Object.fromEntries(dataLevel.options.map((level) =>
      [level, dataLevelRank[level] <= dataLevelRank[tierDataCeiling[tier]]]));
    assert.deepEqual(seen, expected, tier);
  }
  const system = await withSystemTenant(db, tenantId, async (tx) =>
    (await sql<{ ok: boolean }>`select br_reads_level('public') as ok`.execute(tx)).rows[0].ok);
  assert.equal(system, false);
});

void test('outer and guest read no confidential work item, wait, run record, decision or source; their own they do', async () => {
  const item = await make('cora', '/work-items', { title: '客戶甲案', description: '報價', owner_id: people.cora });
  const wait = await make('cora', '/waits', { work_item_id: item, external_description: '供應商', reason: '等報價' });
  const record = await make('cora', '/run-records', { actor: people.cora, work_item_id: item, summary: '', result: '', status: 'failed' });
  const decision = await make('cora', '/decisions', { title: '選供應商', context: '', decision: '乙', decided_by: people.cora });
  const source = await make('cora', '/sources', { kind: 'file', uri: 'src_wgs_' + run, title: '合約' });
  const rows = { 'work-items': item, waits: wait, 'run-records': record, decisions: decision, sources: source };
  for (const who of ['cora', 'ivan', 'erin', 'gina'] as const) {
    const reads = who === 'cora' || who === 'ivan';
    for (const [resource, id] of Object.entries(rows)) {
      assert.equal((await call(who, '/' + resource + '/' + id)).status, reads ? 200 : 404, who + ' ' + resource);
    }
    assert.equal(ids((await call(who, '/work-items?owner_id=' + people.cora + '&limit=100')).json).includes(item), reads, who);
    assert.equal(ids((await call(who, '/decisions?owner_id=' + people.cora + '&limit=100')).json).includes(decision), reads, who);
  }
  // An internal item is within outer's ceiling, not guest's; a public one within everyone's.
  await setLevel('work_items', item, 'internal');
  assert.equal((await call('erin', '/work-items/' + item)).status, 200);
  assert.equal((await call('erin', '/waits/' + wait)).status, 200);
  assert.equal((await call('gina', '/work-items/' + item)).status, 404);
  await setLevel('work_items', item, 'public');
  assert.equal((await call('gina', '/run-records/' + record)).status, 200);
  const mine = await make('erin', '/work-items', { title: '自己的', description: '', owner_id: people.gina });
  assert.deepEqual([await rowShown('erin', mine), await rowShown('gina', mine), await rowShown('gwen', mine)], [true, true, false]);
  assert.equal((await call('erin', '/work-items/' + mine)).status, 404);
  assert.equal((await call('gina', '/work-items/' + mine)).status, 404);
  assert.equal((await call('ivan', '/work-items/' + mine)).status, 200);
  const theirs = await make('gina', '/sources', { kind: 'file', uri: 'src_wgs_g_' + run, title: '訪客的' });
  assert.equal((await call('gina', '/sources/' + theirs)).status, 200);
  assert.equal((await call('erin', '/sources/' + theirs)).status, 404);
  // A run record of no work item (an Agent task's record, orchestration.ts finish) is its creator's only, like the task.
  const taskless = await make('ivan', '/run-records', { actor: people.ivan, summary: '', result: '', status: 'failed' });
  assert.equal((await call('ivan', '/run-records/' + taskless)).status, 200);
  assert.equal((await call('cora', '/run-records/' + taskless)).status, 404);
});

void test('a wait (or run record) on an unreadable item is a 404 and opens nothing; a reader\'s wait opens nothing either', async () => {
  const item = await make('cora', '/work-items', { title: '併購案', description: '', owner_id: people.cora });
  const self = await call('erin', '/waits', 'POST', { work_item_id: item, waiting_on_user_id: people.erin, reason: '我' });
  assert.equal(self.status, 404);
  const unknown = await call('erin', '/waits', 'POST', { work_item_id: 'wi_' + randomUUID(), waiting_on_user_id: people.erin, reason: '我' });
  assert.deepEqual(self.json, unknown.json);
  assert.equal((await call('erin', '/run-records', 'POST',
    { actor: people.erin, work_item_id: item, summary: '', result: '', status: 'failed' })).status, 404);
  assert.equal((await call('erin', '/work-items/' + item)).status, 404);
  // The database refuses the same, whatever the API does.
  const asErin = (statement: ReturnType<typeof sql>) => withSession(db, { tenantId, userId: people.erin }, (tx) => statement.execute(tx));
  await assert.rejects(asErin(sql`insert into waits (id, tenant_id, created_by, work_item_id, waiting_on_user_id, reason, status)
    values (${'wait_' + randomUUID()}, ${tenantId}, ${people.erin}, ${item}, ${people.erin}, '', 'waiting')`), { code: '42501' });
  await assert.rejects(asErin(sql`insert into run_records (id, tenant_id, created_by, actor, work_item_id, summary, result, status)
    values (${'run_' + randomUUID()}, ${tenantId}, ${people.erin}, 'x', ${item}, '', '', 'failed')`), { code: '42501' });
  assert.equal((await call('erin', '/work-items/' + item)).status, 404);
  const wait = await make('cora', '/waits', { work_item_id: item, waiting_on_user_id: people.erin, reason: '等 erin 回覆' });
  assert.equal(await rowShown('erin', item), false);
  assert.equal((await call('erin', '/work-items/' + item)).status, 404);
  assert.equal((await call('erin', '/waits/' + wait)).status, 404);
  assert.equal((await call('erin', '/waits', 'POST', { work_item_id: item, waiting_on_user_id: people.gina, reason: '' })).status, 404);
  await setLevel('work_items', item, 'internal');
  assert.equal(await rowShown('erin', item), true);
  assert.equal((await call('erin', '/work-items/' + item)).status, 200);
  assert.equal((await call('erin', '/waits/' + wait)).status, 200);
});

void test('decisions follow their own data_level only, not who decided or made them; the decision views follow', async () => {
  const secret = await make('cora', '/decisions', { title: '裁員名單', context: '', decision: '', decided_by: people.cora });
  const erins = await make('cora', '/decisions', { title: '請 erin 決定', context: '', decision: '', decided_by: people.erin });
  const listed = async (who: Who) => decisionViewPage.parse((await call(who, decisionApiPaths.list.slice('/api'.length) + '?limit=100'
    + '&view=history')).json).items.map((item) => item.id);
  const visible = async (who: Who, id: string) => (await call(who, decisionApiPaths.detail(id).slice('/api'.length))).status;
  assert.equal(await visible('ivan', secret), 200);
  assert.equal(await visible('erin', secret), 404);
  assert.equal(await visible('erin', erins), 404);
  assert.equal((await listed('erin')).includes(secret), false);
  assert.equal((await listed('erin')).includes(erins), false);
  await setLevel('decisions', erins, 'internal');
  assert.equal(await visible('erin', erins), 200);
  assert.equal(await visible('gina', erins), 404);
  await setLevel('decisions', secret, 'secret');
  assert.equal(await visible('ivan', secret), 404);
  assert.equal(await visible('cora', secret), 200);
  // A newer decision replacing one the reader cannot read: the chain does not show the hidden one.
  const newer = await make('cora', '/decisions', { title: '新版', context: '', decision: '', decided_by: people.cora });
  await setLevel('decisions', newer, 'confidential');
  assert.equal((await call('cora', '/decisions/' + secret + '/status', 'PATCH', { status: 'decided' })).status, 200);
  assert.equal((await call('cora', '/decisions/' + secret + '/status', 'PATCH', { status: 'superseded', superseded_by: newer })).status, 200);
  const chain = decisionDetail.parse((await call('ivan', decisionApiPaths.detail(newer).slice('/api'.length))).json);
  assert.deepEqual(chain.replaced, []);
});

void test('PATCH of an unreadable row is a 404 and changes nothing; guests add no structure; levels stay put', async () => {
  const item = await make('cora', '/work-items', { title: '機密項目', description: '', owner_id: people.cora });
  const decision = await make('cora', '/decisions', { title: '機密決策', context: '', decision: '', decided_by: people.cora });
  const goal = await make('cora', '/goals', { title: '年度目標', description: '', owner_id: people.cora });
  assert.equal((await call('erin', '/work-items/' + item + '/status', 'PATCH', { status: 'cancelled' })).status, 404);
  assert.equal((await call('erin', '/decisions/' + decision + '/status', 'PATCH', { status: 'withdrawn' })).status, 404);
  assert.equal((await call('gina', '/goals/' + goal + '/status', 'PATCH', { status: 'stopped' })).status, 404);
  const status = async (table: string, id: string) => (await sql<{ status: string }>`select status from ${sql.table(table)}
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0].status;
  assert.equal(await status('work_items', item), 'open');
  assert.equal(await status('decisions', decision), 'proposed');
  assert.equal(await status('goals', goal), 'proposed');
  // outer reads goals (company structure); guests do not, and add none.
  assert.equal((await call('erin', '/goals/' + goal)).status, 200);
  assert.equal((await call('gina', '/goals/' + goal)).status, 404);
  for (const [path, body] of [['/goals', { title: 'g', description: '', owner_id: people.gina }], ['/spaces', { name: 's', description: '' }],
    ['/decisions', { title: 'd', context: '', decision: '', decided_by: people.gina }]] as const) {
    assert.equal((await call('gina', path, 'POST', body)).status, 403, path);
  }
  assert.equal((await call('erin', '/goals', 'POST', { title: 'g', description: '', owner_id: people.erin })).status, 201);
  await assert.rejects(withSession(db, { tenantId, userId: people.gina }, (tx) => sql`insert into goals
    (id, tenant_id, created_by, title, description, owner_id, status)
    values (${'goal_' + randomUUID()}, ${tenantId}, ${people.gina}, 'g', '', ${people.gina}, 'proposed')`.execute(tx)), { code: '42501' });
  // Only status changes on existing rows: a reader cannot lower a level (or move a wait) to widen who reads.
  for (const statement of [sql`update work_items set data_level = 'public' where tenant_id = ${tenantId} and id = ${item}`,
    sql`update work_items set owner_id = ${people.erin} where tenant_id = ${tenantId} and id = ${item}`,
    sql`update decisions set data_level = 'public' where tenant_id = ${tenantId} and id = ${decision}`]) {
    await assert.rejects(withSession(db, { tenantId, userId: people.cora }, (tx) => statement.execute(tx)), { code: '42501' });
  }
});

void test('events follow their object; the knowledge role reads no event and no work item', async () => {
  const item = await make('cora', '/work-items', { title: '機密事件', description: '只給讀得到的人', owner_id: people.cora });
  assert.equal((await call('cora', '/work-items/' + item + '/status', 'PATCH', { status: 'in_progress' })).status, 200);
  const as = <T>(who: Who, role: 'brain_ripple_app' | 'brain_ripple_knowledge', query: (tx: DbTransaction) => Promise<T>) =>
    admin.transaction().execute(async (tx) => {
      await sql`set local role ${sql.raw(role)}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${people[who]}, true)`.execute(tx);
      return query(tx);
    });
  const events = async (tx: DbTransaction) =>
    (await sql<{ type: string }>`select type from events where object_id = ${item} order by type`.execute(tx)).rows.map((row) => row.type);
  assert.deepEqual(await as('ivan', 'brain_ripple_app', events), ['created', 'status_changed']);
  assert.deepEqual(await as('erin', 'brain_ripple_app', events), []);
  assert.deepEqual(await as('gina', 'brain_ripple_app', events), []);
  // Even for ivan, who reads both as the app role: the refusal is the role's, not the person's.
  await assert.rejects(as('ivan', 'brain_ripple_knowledge', events), { code: '42501' });
  await assert.rejects(as('ivan', 'brain_ripple_knowledge', (tx) => sql`select id from work_items where id = ${item}`.execute(tx)),
    { code: '42501' });
});

type StatusTable = 'goals' | 'decisions' | 'spaces' | 'work_items' | 'waits' | 'run_records';
const statusTables = ['goals', 'decisions', 'spaces', 'work_items', 'waits', 'run_records'] as const;
const route: Record<StatusTable, string> = { goals: '/goals', decisions: '/decisions', spaces: '/spaces',
  work_items: '/work-items', waits: '/waits', run_records: '/run-records' };
const next: Record<StatusTable, { from: string; to: string }> = { goals: { from: 'proposed', to: 'active' },
  decisions: { from: 'proposed', to: 'decided' }, spaces: { from: 'active', to: 'archived' },
  work_items: { from: 'open', to: 'in_progress' }, waits: { from: 'waiting', to: 'resolved' },
  run_records: { from: 'failed', to: 'succeeded' } };
const kind: Record<StatusTable, string> = { goals: 'goal', decisions: 'decision', spaces: 'space', work_items: 'work_item',
  waits: 'wait', run_records: 'run_record' };
// owner: who owns the goal and decided the decision (cora creates both), so option B's owner check passes for them.
const makeRows = async (owner: Who = 'ivan'): Promise<Record<StatusTable, string>> => {
  const goals = await make('cora', '/goals', { title: '季度目標', description: '', owner_id: people[owner] });
  const decisions = await make('cora', '/decisions', { title: '內部決策', context: '', decision: '', decided_by: people[owner] });
  await setLevel('decisions', decisions, 'internal');
  const spaces = await make('cora', '/spaces', { name: '專案空間', description: '' });
  const work_items = await make('cora', '/work-items', { title: '內部項目', description: '', owner_id: people.cora });
  await setLevel('work_items', work_items, 'internal');
  const waits = await make('cora', '/waits', { work_item_id: work_items, external_description: '供應商', reason: '等報價' });
  const run_records = await make('cora', '/run-records',
    { actor: people.cora, work_item_id: work_items, summary: '', result: '', status: 'failed' });
  return { goals, decisions, spaces, work_items, waits, run_records };
};
const statusOf = async (table: StatusTable, id: string) => (await sql<{ status: string }>`select status
  from ${sql.table(table)} where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0].status;
const audits = async (id: string) => (await sql<{ action: string; actor_id: string }>`select action, actor_id
  from audit_records where tenant_id = ${tenantId} and object_id = ${id} order by seq`.execute(admin)).rows;
const refusal = { error: { code: 'FORBIDDEN', message: `${defaultTierLabels.outer}和${defaultTierLabels.guest}不能改工作資料的狀態。`, retryable: false } };

void test('outer and guest cannot change the status of a row they read, every table (403, unchanged, not audited)', async () => {
  // erin owns the goal and decided the decision: the tier refuses her before the owner check would let her.
  const rows = await makeRows('erin');
  for (const table of statusTables) {
    const id = rows[table];
    assert.equal((await call('erin', route[table] + '/' + id)).status, 200, table);
    const refused = await call('erin', route[table] + '/' + id + '/status', 'PATCH', { status: next[table].to });
    assert.equal(refused.status, 403, table);
    assert.deepEqual(refused.json, refusal, table);
    assert.equal(await statusOf(table, id), next[table].from, table);
    assert.equal((await audits(id)).some((row) => row.action.endsWith('.status_changed')), false, table);
  }
  // Not even their own, or one assigned to them: what erin created, and what cora gave gina.
  const ownDecision = await make('erin', '/decisions', { title: 'erin 的決策', context: '', decision: '', decided_by: people.erin });
  const ownItem = await make('erin', '/work-items', { title: 'erin 的項目', description: '', owner_id: people.erin });
  const ginasGoal = await make('cora', '/goals', { title: '給訪客的目標', description: '', owner_id: people.gina });
  const ginasItem = await make('cora', '/work-items', { title: '派給訪客', description: '', owner_id: people.gina });
  for (const [who, id] of [['erin', ownItem], ['gina', ginasItem]] as const) {
    assert.equal(await rowShown(who, id), true, who);
    assert.equal((await call(who, '/work-items/' + id + '/status', 'PATCH', { status: 'in_progress' })).status, 404, who);
  }
  await setLevel('work_items', ownItem, 'internal');
  await setLevel('work_items', ginasItem, 'public');
  // A decision is read by its level only, its maker included.
  assert.equal((await call('erin', '/decisions/' + ownDecision)).status, 404);
  await setLevel('decisions', ownDecision, 'internal');
  for (const [who, table, id] of [['erin', 'decisions', ownDecision], ['erin', 'work_items', ownItem],
    ['gina', 'goals', ginasGoal], ['gina', 'work_items', ginasItem]] as const) {
    assert.equal((await call(who, route[table] + '/' + id)).status, 200, who + ' ' + table);
    assert.equal((await call(who, route[table] + '/' + id + '/status', 'PATCH', { status: next[table].to })).status, 403,
      who + ' ' + table);
    assert.equal(await statusOf(table, id), next[table].from, who + ' ' + table);
  }
  const hidden = await make('cora', '/decisions', { title: '機密決策', context: '', decision: '', decided_by: people.cora });
  assert.equal((await call('erin', '/decisions/' + hidden + '/status', 'PATCH', { status: 'decided' })).status, 404);
  assert.equal((await call('gina', '/spaces/' + rows.spaces + '/status', 'PATCH', { status: 'archived' })).status, 404);
});

void test('inner changes the status of a row it reads, every table (goals, decisions: its own), each audited', async () => {
  const rows = await makeRows('ivan');
  for (const table of statusTables) {
    const id = rows[table];
    assert.equal((await call('ivan', route[table] + '/' + id + '/status', 'PATCH', { status: next[table].to })).status, 200, table);
    assert.equal(await statusOf(table, id), next[table].to, table);
    assert.deepEqual((await audits(id)).filter((row) => row.action === kind[table] + '.status_changed'),
      [{ action: kind[table] + '.status_changed', actor_id: people.ivan }], table);
  }
});

const refusedNotOwner = { error: { code: 'FORBIDDEN', message: `只有建立人、擁有者或${defaultTierLabels.core}能改目標和決定的狀態。`, retryable: false } };

void test('S-2 option B: inner reads a goal or decision it neither created nor owns and cannot change it (403, unchanged, not audited)', async () => {
  const rows = await makeRows('cora');
  for (const table of ['goals', 'decisions'] as const) {
    const id = rows[table];
    assert.equal((await call('ivan', route[table] + '/' + id)).status, 200, table);
    const refused = await call('ivan', route[table] + '/' + id + '/status', 'PATCH', { status: next[table].to });
    assert.equal(refused.status, 403, table);
    assert.deepEqual(refused.json, refusedNotOwner, table);
    assert.equal(await statusOf(table, id), next[table].from, table);
    assert.equal((await audits(id)).some((row) => row.action.endsWith('.status_changed')), false, table);
  }
});

void test('S-2 option B: core changes a goal or decision it neither created nor owns; inner its creator does too', async () => {
  // ivan creates and owns both: cora is neither creator nor owner, and changes them as core.
  const goal = await make('ivan', '/goals', { title: 'ivan 建的目標', description: '', owner_id: people.ivan });
  const decision = await make('ivan', '/decisions', { title: 'ivan 建的決策', context: '', decision: '', decided_by: people.ivan });
  await setLevel('decisions', decision, 'internal');
  for (const [table, id] of [['goals', goal], ['decisions', decision]] as const) {
    assert.equal((await call('cora', route[table] + '/' + id + '/status', 'PATCH', { status: next[table].to })).status, 200, table);
    assert.equal(await statusOf(table, id), next[table].to, table);
    assert.deepEqual((await audits(id)).filter((row) => row.action === kind[table] + '.status_changed'),
      [{ action: kind[table] + '.status_changed', actor_id: people.cora }], table);
  }
  // Created by ivan, owned by cora: ivan changes it as its creator.
  const created = await make('ivan', '/goals', { title: 'ivan 建、cora 擁有', description: '', owner_id: people.cora });
  assert.equal((await call('ivan', '/goals/' + created + '/status', 'PATCH', { status: 'active' })).status, 200);
});

const outerUpdatesNothing = (table: (typeof statusTables)[number]) => async () => {
  const id = (await makeRows('erin'))[table];
  const as = (who: Who, status: string) => withSession(db, { tenantId, userId: people[who] }, async (tx) => {
    const read = (await sql`select id from ${sql.table(table)} where tenant_id = ${tenantId} and id = ${id}`.execute(tx)).rows.length;
    const updated = (await sql`update ${sql.table(table)} set status = ${status}, updated_at = now()
      where tenant_id = ${tenantId} and id = ${id}`.execute(tx)).numAffectedRows;
    return { read, updated: Number(updated) };
  });
  assert.deepEqual(await as('erin', next[table].to), { read: 1, updated: 0 });
  assert.equal(await statusOf(table, id), next[table].from);
  assert.deepEqual(await as(table === 'goals' || table === 'decisions' ? 'cora' : 'ivan', next[table].to), { read: 1, updated: 1 });
};
void test('S-2 database: an outer member\'s UPDATE of goals status changes 0 rows, even as its owner; core 1', outerUpdatesNothing('goals'));
void test('S-2 database: an outer member\'s UPDATE of decisions status changes 0 rows, even as its owner; core 1', outerUpdatesNothing('decisions'));
void test('S-2 database: an outer member\'s UPDATE of spaces status changes 0 rows; inner 1', outerUpdatesNothing('spaces'));
void test('S-2 database: an outer member\'s UPDATE of work_items status changes 0 rows; inner 1', outerUpdatesNothing('work_items'));
void test('S-2 database: an outer member\'s UPDATE of waits status changes 0 rows; inner 1', outerUpdatesNothing('waits'));
void test('S-2 database: an outer member\'s UPDATE of run_records status changes 0 rows; inner 1', outerUpdatesNothing('run_records'));

// Option B in the database: an inner member who neither created nor owns the row updates 0 rows; its owner, inner, 1.
const innerNonOwnerUpdatesNothing = (table: 'goals' | 'decisions') => async () => {
  const id = (await makeRows('cora'))[table];
  const as = (who: Who, status: string) => withSession(db, { tenantId, userId: people[who] }, async (tx) => Number((await sql`update
    ${sql.table(table)} set status = ${status}, updated_at = now() where tenant_id = ${tenantId} and id = ${id}`.execute(tx)).numAffectedRows));
  assert.equal(await as('ivan', next[table].to), 0);
  assert.equal(await statusOf(table, id), next[table].from);
  const own = (await makeRows('ivan'))[table];
  assert.equal(Number((await withSession(db, { tenantId, userId: people.ivan }, async (tx) => sql`update ${sql.table(table)}
    set status = ${next[table].to}, updated_at = now() where tenant_id = ${tenantId} and id = ${own}`.execute(tx))).numAffectedRows), 1);
};
void test('S-2 option B database: an inner non-owner\'s UPDATE of goals status changes 0 rows; its owner 1', innerNonOwnerUpdatesNothing('goals'));
void test('S-2 option B database: an inner non-owner\'s UPDATE of decisions status changes 0 rows; its owner 1', innerNonOwnerUpdatesNothing('decisions'));

void test('guests: a public work item a guest merely reads shows neither its goal nor its space', async () => {
  const goal = await make('cora', '/goals', { title: '公開項目的目標', description: '', owner_id: people.cora });
  const space = await make('cora', '/spaces', { name: '公開項目的空間', description: '' });
  const item = await make('cora', '/work-items',
    { title: '公開項目', description: '', owner_id: people.cora, goal_id: goal, space_id: space });
  await setLevel('work_items', item, 'public');
  assert.equal((await call('gina', '/work-items/' + item)).status, 200);
  assert.equal((await call('gina', '/goals/' + goal)).status, 404);
  assert.equal((await call('gina', '/spaces/' + space)).status, 404);
  assert.equal(ids((await call('gina', '/spaces?limit=100')).json).includes(space), false);
  assert.equal(ids((await call('gina', '/goals?limit=100')).json).includes(goal), false);
  // Outer and above read the company's structure whole.
  assert.equal((await call('erin', '/goals/' + goal)).status, 200);
  assert.equal((await call('erin', '/spaces/' + space)).status, 200);
});

void test('guests: the space of a work item a guest takes part in shows; its goal only if the guest owns the goal', async () => {
  const goal = await make('cora', '/goals', { title: '別人的目標', description: '', owner_id: people.cora });
  const ginas = await make('cora', '/goals', { title: '訪客的目標', description: '', owner_id: people.gina });
  const owned = await make('cora', '/spaces', { name: '訪客負責的空間', description: '' });
  const waited = await make('cora', '/spaces', { name: '等訪客的空間', description: '' });
  const other = await make('cora', '/spaces', { name: '無關的空間', description: '' });
  // gina owns this item (confidential): its space shows, its goal (cora's) does not.
  await make('cora', '/work-items', { title: '訪客負責', description: '', owner_id: people.gina, goal_id: goal, space_id: owned });
  assert.equal((await call('gina', '/spaces/' + owned)).status, 200);
  assert.equal((await call('gina', '/goals/' + goal)).status, 404);
  // A wait waits on gina: the item's space shows; its goal shows because gina owns that goal.
  const item = await make('cora', '/work-items', { title: '等訪客', description: '', owner_id: people.cora, goal_id: ginas, space_id: waited });
  assert.equal((await call('gina', '/spaces/' + waited)).status, 404);
  await make('cora', '/waits', { work_item_id: item, waiting_on_user_id: people.gina, reason: '等訪客回覆' });
  assert.equal((await call('gina', '/spaces/' + waited)).status, 200);
  assert.equal((await call('gina', '/goals/' + ginas)).status, 200);
  assert.equal((await call('gina', '/spaces/' + other)).status, 404);
  const listed = ids((await call('gina', '/spaces?limit=100')).json);
  assert.equal(listed.includes(owned) && listed.includes(waited) && !listed.includes(other), true);
});

void test('guests: a guest cannot assign themselves into a hidden space, by work item or by wait (API 404, database refuses)', async () => {
  const hidden = await make('cora', '/spaces', { name: '訪客看不到的空間', description: '機密描述' });
  const publicItem = await make('cora', '/work-items', { title: '公開項目', description: '', owner_id: people.cora, space_id: hidden });
  await setLevel('work_items', publicItem, 'public');
  const hiddenNow = async () => {
    assert.equal((await call('gina', '/spaces/' + hidden)).status, 404);
    assert.equal(ids((await call('gina', '/spaces?limit=100')).json).includes(hidden), false);
  };
  // Path 1: a work item of her own in the space, owned by herself or by someone else.
  for (const owner of [people.gina, people.erin]) {
    const own = await call('gina', '/work-items', 'POST', { title: '自己登記', description: '', owner_id: owner, space_id: hidden });
    assert.equal(own.status, 404, JSON.stringify(own.json));
  }
  // Path 2: a wait on the public item she reads, waiting on herself.
  assert.equal((await call('gina', '/work-items/' + publicItem)).status, 200);
  const wait = await call('gina', '/waits', 'POST', { work_item_id: publicItem, waiting_on_user_id: people.gina, reason: '我' });
  assert.equal(wait.status, 404, JSON.stringify(wait.json));
  await hiddenNow();
  // The database refuses the same, whatever the API does.
  const asGina = (statement: ReturnType<typeof sql>) => withSession(db, { tenantId, userId: people.gina }, (tx) => statement.execute(tx));
  await assert.rejects(asGina(sql`insert into work_items (id, tenant_id, created_by, title, description, owner_id, space_id, status)
    values (${'wi_' + randomUUID()}, ${tenantId}, ${people.gina}, 'x', '', ${people.gina}, ${hidden}, 'open')`), { code: '42501' });
  await assert.rejects(asGina(sql`insert into waits (id, tenant_id, created_by, work_item_id, waiting_on_user_id, reason, status)
    values (${'wait_' + randomUUID()}, ${tenantId}, ${people.gina}, ${publicItem}, ${people.gina}, '', 'waiting')`), { code: '42501' });
  await hiddenNow();
  // Rows she created herself never count as taking part, even ones already there (written past the insert checks).
  await sql`insert into work_items (id, tenant_id, created_by, title, description, owner_id, space_id, status)
    values (${'wi_' + randomUUID()}, ${tenantId}, ${people.gina}, 'x', '', ${people.gina}, ${hidden}, 'open')`.execute(admin);
  await sql`insert into waits (id, tenant_id, created_by, work_item_id, waiting_on_user_id, reason, status)
    values (${'wait_' + randomUUID()}, ${tenantId}, ${people.gina}, ${publicItem}, ${people.gina}, '', 'waiting')`.execute(admin);
  await hiddenNow();
  // Once someone else assigns her, the space shows and she may add to it.
  await make('cora', '/work-items', { title: '指派訪客', description: '', owner_id: people.gina, space_id: hidden });
  assert.equal((await call('gina', '/spaces/' + hidden)).status, 200);
  await make('gina', '/work-items', { title: '訪客補的項目', description: '', owner_id: people.gina, space_id: hidden });
});

void test('guests: a guest cannot open a space to another guest, by work item or by wait, single and list', async () => {
  const space = await make('cora', '/spaces', { name: '訪客甲參與的空間', description: '機密描述' });
  const ginas = await make('cora', '/work-items', { title: '指派訪客甲', description: '', owner_id: people.gina, space_id: space });
  assert.equal((await call('gina', '/spaces/' + space)).status, 200);
  const hiddenFromGwen = async (step: string) => {
    assert.equal((await call('gwen', '/spaces/' + space)).status, 404, step);
    assert.equal(ids((await call('gwen', '/spaces?limit=100')).json).includes(space), false, step);
  };
  await hiddenFromGwen('before');
  // Path 1: gina adds a work item in the space owned by gwen.
  await make('gina', '/work-items', { title: '交給訪客乙', description: '', owner_id: people.gwen, space_id: space });
  await hiddenFromGwen('work item');
  // Path 2: gina adds a wait on her own item that waits on gwen.
  await make('gina', '/waits', { work_item_id: ginas, waiting_on_user_id: people.gwen, reason: '等訪客乙' });
  await hiddenFromGwen('wait');
  // The same rows written past the API and the insert checks (as rows from before this rule) open nothing either.
  await sql`insert into work_items (id, tenant_id, created_by, title, description, owner_id, space_id, status)
    values (${'wi_' + randomUUID()}, ${tenantId}, ${people.gina}, 'x', '', ${people.gwen}, ${space}, 'open')`.execute(admin);
  await sql`insert into waits (id, tenant_id, created_by, work_item_id, waiting_on_user_id, reason, status)
    values (${'wait_' + randomUUID()}, ${tenantId}, ${people.gina}, ${ginas}, ${people.gwen}, '', 'waiting')`.execute(admin);
  await hiddenFromGwen('rows written directly');
  // An outer member's wait on gwen does open it (the item made internal so that erin reads it).
  await setLevel('work_items', ginas, 'internal');
  await make('erin', '/waits', { work_item_id: ginas, waiting_on_user_id: people.gwen, reason: '外圈等訪客乙' });
  assert.equal((await call('gwen', '/spaces/' + space)).status, 200);
  assert.equal(ids((await call('gwen', '/spaces?limit=100')).json).includes(space), true);
});

void test('a new work item may name its level: core and inner only, and only one they read', async () => {
  const refusal = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
  const level = async (id: string) => (await sql<{ data_level: string }>`select data_level from work_items
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0]?.data_level;
  const mark = '選等級 ' + run + ' ';
  const body = (data_level?: string) => ({ title: mark + randomUUID(), description: '', owner_id: people.ivan,
    ...(data_level ? { data_level } : {}) });
  const made = async () => (await sql<{ n: string }>`select count(*) as n from work_items where tenant_id = ${tenantId}
    and title like ${mark + '%'}`.execute(admin)).rows[0].n;
  for (const [who, data_level, message] of [['erin', 'internal', '要自己選資料等級，需要內圈以上。'],
    ['gina', 'public', '要自己選資料等級，需要內圈以上。'], ['ivan', 'secret', '不能選你自己讀不到的資料等級。']] as const) {
    const refused = await call(who, '/work-items', 'POST', body(data_level));
    assert.equal(refused.status, 403, who);
    assert.equal(refusal.parse(refused.json).error.message, message, who);
  }
  assert.equal((await call('ivan', '/work-items', 'POST', body('nope'))).status, 400);
  assert.equal(await made(), '0');
  assert.equal(await level(await make('ivan', '/work-items', body('public'))), 'public');
  assert.equal(await level(await make('cora', '/work-items', body('secret'))), 'secret');
  assert.equal(await level(await make('ivan', '/work-items', body())), 'confidential');
  assert.equal(await level(await make('erin', '/work-items', body())), 'confidential');
});
