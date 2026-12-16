import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { z } from 'zod';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { workItemTransitions } from '@brain-ripple/contracts/work-graph';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');

const db = openDb(url);
after(() => db.destroy());

const tester = 'usr_testing_' + randomUUID().slice(0, 8);
const session = { tenantId: 'tnt_belltech', userId: tester };
before(() => withSystemTenant(db, session.tenantId, async (tx) => {
  await tx.insertInto('user').values({ id: tester, name: 'tester', email: tester + '@example.test', emailVerified: true }).execute();
  await joinAsFixture(tx, session.tenantId, tester, 'core');
}));
const authz = memoryAuthz();
before(() => authz.syncTenantTiers(session.tenantId, [{ user_id: tester, tier: 'core' }]));
const app = createApp(db, () => Promise.resolve(session), audit, { authz });
const work = { title: 'Review input', description: '', owner_id: tester };
const recordSchema = z.object({ id: z.string(), tenant_id: z.string(), status: z.string().optional() });
const send = (path: string, body: object, method = 'POST') => app.request(path, {
  method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
});

void test('every graph resource creates, lists and reads, and buckets its creation event', async () => {
  const resources = [
    ['goals', { title: 'Goal', description: '', owner_id: tester }],
    ['spaces', { name: 'Team', description: '' }],
    ['work-items', work],
    ['waits', null],
    ['decisions', { title: 'Decision', context: '', decision: '', decided_by: tester }],
    ['sources', { kind: 'file', uri: 'src_fixture', title: 'Reference' }],
    ['run-records', { actor: tester, summary: '', result: '', status: 'failed' }],
  ] as const;
  let workItemId = '';
  for (const [resource, input] of resources) {
    const path = '/api/' + resource;
    const create = await send(path, input ?? { work_item_id: workItemId, external_description: 'vendor', reason: '' });
    assert.equal(create.status, 201);
    const record = recordSchema.parse(await create.json());
    if (resource === 'work-items') workItemId = record.id;
    assert.equal(record.tenant_id, session.tenantId);
    assert.equal((await app.request(path + '/' + record.id)).status, 200);
    assert.equal((await app.request(path)).status, 200);
    const events = await withSession(db, session, (tx) =>
      tx.selectFrom('events').selectAll().where('object_id', '=', record.id).execute());
    assert.deepEqual(events.map((event) => event.type), ['created']);
  }
});

void test('source URI accepts web URLs, mail addresses and internal IDs only', async () => {
  const source = { kind: 'url', title: 'Reference' };
  for (const uri of ['http://example.test', 'https://example.test/ref', 'mailto:dev@example.test', 'src_fixture']) {
    const response = await send('/api/sources', { ...source, uri });
    assert.equal(response.status, 201);
    assert.equal(z.object({ uri: z.string() }).parse(await response.json()).uri, uri);
  }
  for (const uri of ['javascript:fixture', 'file:///fixture', '//example.test', 'https:example.test', 'fixture']) {
    const response = await send('/api/sources', { ...source, uri });
    assert.equal(response.status, 400);
    assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(await response.json()).error.code, 'BAD_REQUEST');
  }
});

void test('work items obey the six-state transition table and reject missing owner and injected tenant', async () => {
  assert.deepEqual(Object.keys(workItemTransitions).sort(),
    ['cancelled', 'done', 'in_progress', 'in_review', 'open', 'waiting']);
  assert.equal((await send('/api/work-items', { ...work, owner_id: undefined })).status, 400);
  assert.equal((await send('/api/work-items', { ...work, tenant_id: 'tnt_other' })).status, 400);
  const item = recordSchema.parse(await (await send('/api/work-items', work)).json());
  const statuses = ['in_progress', 'waiting', 'in_progress', 'in_review', 'done'];
  for (const status of statuses) {
    const response = await send('/api/work-items/' + item.id + '/status', { status }, 'PATCH');
    assert.equal(response.status, 200);
    assert.equal(recordSchema.parse(await response.json()).status, status);
  }
  assert.equal((await send('/api/work-items/' + item.id + '/status', { status: 'open' }, 'PATCH')).status, 409);
  const cancelled = recordSchema.parse(await (await send('/api/work-items', work)).json());
  assert.equal((await send('/api/work-items/' + cancelled.id + '/status', { status: 'cancelled' }, 'PATCH')).status, 200);
  assert.equal((await send('/api/work-items/' + cancelled.id + '/status', { status: 'open' }, 'PATCH')).status, 409);
  const events = await withSession(db, session, (tx) =>
    tx.selectFrom('events').selectAll().where('object_id', '=', item.id).execute());
  assert.equal(events.length, 6);
  assert.equal(events.filter((event) => event.type === 'status_changed').length, 5);
});

void test('unauthenticated traffic is rejected and RLS denies cross-tenant and unset reads', async () => {
  const item = recordSchema.parse(await (await send('/api/work-items', work)).json());
  const anonymous = createApp(db, () => Promise.resolve(null), audit);
  assert.equal((await anonymous.request('/api/work-items')).status, 401);
  const other = createApp(db, () => Promise.resolve({ ...session, tenantId: 'tnt_other' }), audit, { authz });
  assert.equal((await other.request('/api/work-items/' + item.id)).status, 404);
  assert.deepEqual(await withSystemTenant(db, 'tnt_other', (tx) => tx.selectFrom('work_items').select('id').execute()), []);
  assert.deepEqual(await db.selectFrom('work_items').select('id').execute(), []);
  assert.deepEqual((await sql`select rolsuper,rolbypassrls from pg_roles where rolname = current_user`.execute(db)).rows,
    [{ rolsuper: false, rolbypassrls: false }]);
});

void test('events are append only and audit failure rolls back both writes', async () => {
  for (const statement of ["UPDATE events SET type = 'updated'", 'DELETE FROM events']) {
    await assert.rejects(withSystemTenant(db, session.tenantId, (tx) => sql.raw(statement).execute(tx)), { code: '42501' });
  }
  let id: string | undefined;
  const failed = createApp(db, () => Promise.resolve(session), {
    record(_, input) {
      id = input.objectId;
      return Promise.reject(new Error('fixture audit failure'));
    },
  }, { authz });
  assert.equal((await failed.request('/api/work-items', {
    method: 'POST', body: JSON.stringify(work), headers: { 'content-type': 'application/json' },
  })).status, 500);
  assert.ok(id);
  const rolledBackId = id;
  assert.equal((await app.request('/api/work-items/' + id)).status, 404);
  const event = await withSession(db, session, (tx) =>
    tx.selectFrom('events').select('id').where('object_id', '=', rolledBackId).executeTakeFirst());
  assert.equal(event, undefined);
});

void test('a wait opens no work item above the ceiling of the person waited on', async () => {
  const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
  if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL (fixture levels and rows from before the rule)');
  const admin = openDb(adminUrl);
  try {
    const run = randomUUID().slice(0, 8);
    const tiers = { cora: 'core', ivan: 'inner', olga: 'outer', gina: 'guest', gwen: 'guest' } as const;
    type Who = keyof typeof tiers;
    const people = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s165_' + name + '_' + run])) as Record<Who, string>;
    await withSystemTenant(db, session.tenantId, async (tx) => {
      for (const name of Object.keys(tiers) as Who[]) {
        await tx.insertInto('user').values({ id: people[name], name, email: people[name] + '@example.test', emailVerified: true })
          .execute();
        await joinAsFixture(tx, session.tenantId, people[name], tiers[name]);
      }
    });
    const levels = memoryAuthz();
    await levels.syncTenantTiers(session.tenantId, (Object.keys(tiers) as Who[]).map((name) => ({ user_id: people[name], tier: tiers[name] })));
    const as = createApp(db, (request) => {
      const who = request.headers.get('x-fixture-user') as Who | null;
      return Promise.resolve(who && people[who] ? { tenantId: session.tenantId, userId: people[who] } : null);
    }, audit, { authz: levels });
    const call = (who: Who, path: string, body?: object) => as.request('/api' + path, {
      method: body ? 'POST' : 'GET', headers: { 'x-fixture-user': who, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const make = async (who: Who, path: string, body: object) => {
      const response = await call(who, path, body);
      assert.equal(response.status, 201, path);
      return recordSchema.parse(await response.json()).id;
    };
    const listed = async (who: Who, path: string) =>
      z.object({ items: z.array(recordSchema) }).parse(await (await call(who, path)).json()).items.map((row) => row.id);
    const setLevel = (id: string, level: string) =>
      sql`update work_items set data_level = ${level} where tenant_id = ${session.tenantId} and id = ${id}`.execute(admin);
    const runOn = (item: string) => sql`insert into run_records (id, tenant_id, created_by, actor, work_item_id, summary, result, status)
      values (${'run_s165_' + randomUUID().slice(0, 8)}, ${session.tenantId}, ${people.cora}, ${people.cora}, ${item}, 'FAKE', 'FAKE',
        'succeeded')`.execute(admin);
    const hidden = async (who: Who, item: string, wait: string, step: string) => {
      assert.equal((await call(who, '/work-items/' + item)).status, 404, step + ' item');
      assert.equal((await call(who, '/waits/' + wait)).status, 404, step + ' wait');
      assert.equal((await listed(who, '/work-items?owner_id=' + people.gina + '&limit=100')).includes(item), false, step);
      assert.equal((await listed(who, '/work-items?owner_id=' + people.cora + '&limit=100')).includes(item), false, step);
      const seen = await withSession(db, { tenantId: session.tenantId, userId: people[who] }, async (tx) => ({
        rows: (await sql<{ id: string }>`select id from work_items where id = ${item}`.execute(tx)).rows.length,
        waits: (await sql<{ id: string }>`select id from waits where id = ${wait}`.execute(tx)).rows.length,
        runs: (await sql<{ id: string }>`select id from run_records where work_item_id = ${item}`.execute(tx)).rows.length,
        fn: (await sql<{ ok: boolean }>`select br_reads_work_item(${session.tenantId}, ${item}, true) as ok`.execute(tx)).rows[0].ok,
      }));
      assert.deepEqual(seen, { rows: 0, waits: 0, runs: 0, fn: false }, step + ' database');
    };

    // PROBE G: gina owns a confidential item cora assigned her; her wait on gwen, the other guest, opens nothing.
    const ginas = await make('cora', '/work-items', { title: '機密項目', description: '只給甲', owner_id: people.gina });
    assert.equal((await call('gina', '/work-items/' + ginas)).status, 404);
    assert.equal((await withSession(db, { tenantId: session.tenantId, userId: people.gina }, async (tx) =>
      (await sql<{ ok: boolean }>`select br_reads_work_item(${session.tenantId}, ${ginas}, false) as ok`.execute(tx)).rows[0].ok)),
    true, 'gina reads her own item as its owner');
    await runOn(ginas);
    const ginasWait = await make('gina', '/waits', { work_item_id: ginas, waiting_on_user_id: people.gwen, reason: '等訪客乙' });
    await hidden('gwen', ginas, ginasWait, 'guest wait');
    // The item's creator waiting on gwen does not either, nor a wait written past the API (rows from before the rule).
    const corasWait = await make('cora', '/waits', { work_item_id: ginas, waiting_on_user_id: people.gwen, reason: '核心等訪客乙' });
    await hidden('gwen', ginas, corasWait, 'creator wait');
    const legacy = 'wait_' + randomUUID();
    await sql`insert into waits (id, tenant_id, created_by, work_item_id, waiting_on_user_id, reason, status)
      values (${legacy}, ${session.tenantId}, ${people.cora}, ${ginas}, ${people.gwen}, '', 'waiting')`.execute(admin);
    await hidden('gwen', ginas, legacy, 'row written directly');
    // Every tier: a secret item cora waits on ivan (inner, ceiling confidential) for stays hidden from ivan.
    const secret = await make('cora', '/work-items', { title: '最高機密', description: '', owner_id: people.cora });
    await setLevel(secret, 'secret');
    await runOn(secret);
    const ivansWait = await make('cora', '/waits', { work_item_id: secret, waiting_on_user_id: people.ivan, reason: '等 ivan' });
    await hidden('ivan', secret, ivansWait, 'inner waited on secret');
    // The outer ring (ceiling internal): a confidential item cora waits on olga for stays hidden from olga.
    const inner = await make('cora', '/work-items', { title: '機密給內圈', description: '', owner_id: people.cora });
    await setLevel(inner, 'confidential');
    await runOn(inner);
    const olgasWait = await make('cora', '/waits', { work_item_id: inner, waiting_on_user_id: people.olga, reason: '等外圈' });
    await hidden('olga', inner, olgasWait, 'outer waited on confidential');
    await setLevel(inner, 'internal');
    assert.equal((await call('olga', '/work-items/' + inner)).status, 200);
    assert.equal((await call('olga', '/waits/' + olgasWait)).status, 200);
    // Within the ceiling the level decides, with or without the wait.
    await setLevel(secret, 'confidential');
    assert.equal((await call('ivan', '/work-items/' + secret)).status, 200);
    assert.equal((await call('ivan', '/waits/' + ivansWait)).status, 200);
    assert.equal((await withSession(db, { tenantId: session.tenantId, userId: people.ivan }, async (tx) =>
      (await sql<{ id: string }>`select id from run_records where work_item_id = ${secret}`.execute(tx)).rows.length)), 1);
    await setLevel(ginas, 'public');
    assert.equal((await call('gwen', '/work-items/' + ginas)).status, 200);
  } finally {
    await admin.destroy();
  }
});
