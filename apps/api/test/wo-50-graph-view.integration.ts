import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { z } from 'zod';
import { audit } from '@brain-ripple/audit';
import { graphViewPage } from '@brain-ripple/contracts/work-graph';
import type { GraphViewPage } from '@brain-ripple/contracts/work-graph';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSystemTenant } from '../src/db.ts';
import { joinAsFixture } from './fixture-member.ts';
import type { FixtureTier } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL (fixture levels)');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => { await db.destroy(); await admin.destroy(); });

const tenantId = 'tnt_belltech';
const run = randomUUID().replaceAll('-', '').slice(0, 10);
type Who = 'cora' | 'ivan' | 'erin' | 'gina';
const tiers: Record<Who, FixtureTier> = { cora: 'core', ivan: 'inner', erin: 'outer', gina: 'guest' };
const people = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_wo50_' + name + '_' + run])) as Record<Who, string>;

const authz = memoryAuthz();
const appOf = (tenant: string) => createApp(db, (request) => {
  const who = request.headers.get('x-fixture-user') as Who | null;
  return Promise.resolve(who && people[who] ? { tenantId: tenant, userId: people[who] } : null);
}, audit, { authz });
const app = appOf(tenantId);
const elsewhere = appOf('tnt_other');
const created = z.object({ id: z.string() });
const make = async (who: Who, path: string, body: object) => {
  const response = await app.request('/api/' + path, {
    method: 'POST', body: JSON.stringify(body), headers: { 'x-fixture-user': who, 'content-type': 'application/json' },
  });
  assert.equal(response.status, 201, path + ' ' + await response.clone().text());
  return created.parse(await response.json()).id;
};
const setStatus = async (who: Who, id: string, statuses: string[]) => {
  for (const status of statuses) {
    const response = await app.request('/api/work-items/' + id + '/status', {
      method: 'PATCH', body: JSON.stringify({ status }), headers: { 'x-fixture-user': who, 'content-type': 'application/json' },
    });
    assert.equal(response.status, 200, status);
  }
};
const setLevel = (id: string, level: string) =>
  sql`update work_items set data_level = ${level} where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
const list = async (who: Who, query: string, from = app): Promise<GraphViewPage> => {
  const response = await from.request('/api/graph?' + query, { headers: { 'x-fixture-user': who } });
  assert.equal(response.status, 200, await response.clone().text());
  return graphViewPage.parse(await response.json());
};
/** Every row the person sees, all pages, keyed by id (other test files may add rows meanwhile, so no total here). */
const everything = async (who: Who, query = '', from = app) => {
  const rows = new Map<string, GraphViewPage['items'][number]>();
  let cursor: string | null = null;
  for (let pages = 0; pages < 800; pages += 1) {
    const page: GraphViewPage = await list(who, 'limit=50' + query + (cursor ? '&after=' + cursor : ''), from);
    for (const row of page.items) rows.set(row.id, row);
    cursor = page.next_after;
    if (!cursor) break;
  }
  assert.equal(cursor, null, who + ': ran out of pages');
  return rows;
};

const ids: Record<string, string> = {};
before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, tier] of Object.entries(tiers) as [Who, FixtureTier][]) {
      await tx.insertInto('user').values({ id: people[name], name, email: people[name] + '@example.test', emailVerified: true })
        .execute();
      await joinAsFixture(tx, tenantId, people[name], tier);
    }
  });
  await authz.syncTenantTiers(tenantId, (Object.entries(tiers) as [Who, FixtureTier][])
    .map(([name, tier]) => ({ user_id: people[name], tier })));
  // In the other company cora reads every level, so only the company rule keeps this company's rows out.
  await authz.syncTenantTiers('tnt_other', [{ user_id: people.cora, tier: 'core' }]);

  // cora's: a confidential item (the default) with a wait, an Agent's run record and a decision; an internal and a
  // public (done) item; ivan's own item; and a confidential item cora gave to erin, with a wait on erin and a run record.
  ids.secretItem = await make('cora', 'work-items', { title: '客戶甲案（假資料）', description: '報價細節', owner_id: people.cora });
  ids.secretWait = await make('cora', 'waits', { work_item_id: ids.secretItem, external_description: '供應商', reason: '等報價' });
  ids.agentRun = await make('cora', 'run-records', { actor: 'agt_wo50_' + run, work_item_id: ids.secretItem,
    summary: '研究助理整理報價', result: '讀不到檔案', status: 'failed' });
  ids.decision = await make('cora', 'decisions', { title: '選供應商（假資料）', context: '', decision: '乙', decided_by: people.cora });
  ids.internalItem = await make('cora', 'work-items', { title: '更新官網文案（假資料）', description: '', owner_id: people.cora });
  await setLevel(ids.internalItem, 'internal');
  ids.publicItem = await make('cora', 'work-items', { title: '公開活動整理（假資料）', description: '', owner_id: people.cora });
  await setLevel(ids.publicItem, 'public');
  await setStatus('cora', ids.publicItem, ['in_progress', 'in_review', 'done']);
  ids.ivanItem = await make('ivan', 'work-items', { title: '季度回顧（假資料）', description: '', owner_id: people.ivan });
  ids.erinItem = await make('cora', 'work-items', { title: '機密交接（假資料）', description: '交接細節', owner_id: people.erin });
  ids.erinWait = await make('cora', 'waits', { work_item_id: ids.erinItem, waiting_on_user_id: people.erin, reason: '等交接清單' });
  ids.erinRun = await make('cora', 'run-records', { actor: 'agt_wo50_' + run, work_item_id: ids.erinItem,
    summary: '研究助理整理交接', result: '完成', status: 'succeeded' });
});

const ours = (rows: Map<string, unknown>) => new Set(Object.values(ids).filter((id) => rows.has(id)));

void test('each tier lists only what it reads; the parent title follows the item', async () => {
  const all = new Set(Object.values(ids));
  assert.deepEqual(ours(await everything('cora')), all, 'core reads every level');
  assert.deepEqual(ours(await everything('ivan')), all, 'inner reads confidential');

  const erin = await everything('erin');
  assert.deepEqual(ours(erin), new Set([ids.internalItem, ids.publicItem, ids.erinWait, ids.erinRun]));
  assert.deepEqual([erin.get(ids.erinWait)?.parent_title, erin.get(ids.erinRun)?.parent_title], [null, null]);
  for (const row of erin.values()) assert.ok(row.type !== 'work_item' || row.data_level !== 'confidential', row.id);

  const gina = await everything('gina');
  assert.deepEqual(ours(gina), new Set([ids.publicItem]), 'a guest reads public only');
  for (const row of gina.values()) assert.ok(row.type !== 'work_item' || row.data_level === 'public', row.id);

  const cora = await everything('cora');
  assert.equal(cora.get(ids.secretWait)?.parent_title, '客戶甲案（假資料）');
  assert.equal(cora.get(ids.erinRun)?.parent_title, '機密交接（假資料）', 'core reads the title erin does not');
  assert.deepEqual([cora.get(ids.agentRun)?.parent_title, cora.get(ids.agentRun)?.detail], ['客戶甲案（假資料）', '讀不到檔案']);
  assert.equal(cora.get(ids.decision)?.detail, '乙');
  assert.equal(cora.get(ids.secretItem)?.data_level, 'confidential');
  const times = (await list('cora', 'limit=50')).items.map((row) => row.updated_at);
  assert.deepEqual(times, [...times].sort().reverse(), 'newest first');
});

void test('我的 is what I own or decide and run records I started; others\' rows only without it', async () => {
  const mine = await everything('cora', '&mine=true');
  assert.deepEqual(ours(mine),
    new Set([ids.secretItem, ids.decision, ids.internalItem, ids.publicItem, ids.agentRun, ids.erinRun]));
  const everyone = await everything('cora', '&mine=false');
  assert.ok(everyone.has(ids.ivanItem) && everyone.has(ids.erinItem) && everyone.has(ids.erinWait));
  assert.deepEqual(ours(await everything('ivan', '&mine=true')), new Set([ids.ivanItem]));
  assert.deepEqual(ours(await everything('erin', '&mine=true')), new Set([ids.erinWait]), 'her wait, not the item she cannot read');
});

void test('未結束 is unfinished; the work item status open (待接) is its own filter', async () => {
  assert.deepEqual(ours(await everything('cora', '&mine=true&status=unfinished')),
    new Set([ids.secretItem, ids.internalItem, ids.decision, ids.agentRun]),
    'two open items, the proposed decision and the failed run; not the done item');
  assert.deepEqual(ours(await everything('cora', '&mine=true&type=work_item&status=open')), new Set([ids.secretItem, ids.internalItem]));
  assert.deepEqual(ours(await everything('cora', '&mine=true&type=work_item&status=done')), new Set([ids.publicItem]));
  assert.deepEqual(ours(await everything('cora', '&mine=true&type=decision')), new Set([ids.decision]));
});

void test('pages follow the cursor; every page says the same total', async () => {
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page: GraphViewPage = await list('cora', 'mine=true&limit=2' + (cursor ? '&after=' + cursor : ''));
    assert.equal(page.total, 6);
    assert.ok(page.items.length <= 2);
    seen.push(...page.items.map((row) => row.id));
    cursor = page.next_after;
    pages += 1;
  } while (cursor && pages < 10);
  assert.equal(pages, 3);
  assert.equal(new Set(seen).size, 6);
  assert.equal(seen.length, 6, 'no row twice');
});

void test('another company neither lists nor counts any of it, even for someone who reads every level there', async () => {
  assert.equal(ours(await everything('cora', '', elsewhere)).size, 0);
  assert.equal((await list('cora', 'mine=true', elsewhere)).total, 0);
  const anonymous = createApp(db, () => Promise.resolve(null), audit, { authz });
  assert.equal((await anonymous.request('/api/graph')).status, 401);
});

void test('only the fixed types, their own statuses and the server\'s cursor', async () => {
  for (const query of ['type=goal', 'type=sources', 'status=done', 'status=open', 'type=wait&status=done', 'limit=500',
    'limit=0', 'after=not-a-cursor', 'after=' + Buffer.from('2026-01-01|wi_xxxx').toString('base64url'),
    'after=' + Buffer.from('2026-13-45T25:61:61.000000Z|wi_xxxx').toString('base64url'), 'columns=title',
    'mine=yes']) {
    const response = await app.request('/api/graph?' + query, { headers: { 'x-fixture-user': 'cora' } });
    assert.equal(response.status, 400, query);
  }
});

void test('a decision is listed by its level only, not to the one who decides it', async () => {
  const id = await make('cora', 'decisions', { title: '請外圈決定（假資料）', context: '', decision: '', decided_by: people.erin });
  assert.equal((await everything('erin', '&type=decision')).has(id), false);
  assert.equal((await everything('erin', '&mine=true&type=decision')).has(id), false);
  assert.equal((await everything('ivan', '&type=decision')).has(id), true);
  await sql`update decisions set data_level = 'internal' where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  assert.equal((await everything('erin', '&mine=true&type=decision')).has(id), true);
  assert.equal((await everything('gina', '&type=decision')).has(id), false);
});
