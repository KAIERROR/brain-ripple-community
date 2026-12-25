import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { type RawBuilder, sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import {
  kbDocDetail, kbRevisionList, kbShareLevelSuggestion, kbShareConflict, kbShareSpaceList, kbShareToCompanyResult,
} from '@brain-ripple/contracts/kb';
import { orgUnitDetail } from '@brain-ripple/contracts/org-units';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { memoryAuthz, withTimeout } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { KbService } from '../src/kb.ts';
import { kbVectorDims } from '../src/kb-vectors.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { fgaTestOptions, settled, TestAuthzSync } from './fga-test.ts';
import { type FixtureTier, joinAsFixture } from './fixture-member.ts';
import { openSpaces } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL (the local migrated fixture database)');
const scratch = 'br_s5b201_' + randomUUID().replaceAll('-', '').slice(0, 12);
const inScratch = (value: string) => {
  const next = new URL(value);
  next.pathname = '/' + scratch;
  return next.toString();
};
const cluster = openDb(adminUrl); // only to create and drop the scratch database
await sql.raw('create database ' + scratch).execute(cluster);
for (const step of ['migrate', 'seed']) {
  execFileSync(process.execPath, ['--experimental-strip-types', 'src/db-cli.ts', step], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'pipe',
    env: { ...process.env, DATABASE_MIGRATION_URL: inScratch(adminUrl) },
  });
}
const db = openDb(inScratch(url));
const admin = openDb(inScratch(adminUrl)); // fixture rows only (the sources, spaces and originals of the story)
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const syncDb = openDb(inScratch(syncUrl), undefined, { max: 2, name: 'test sync pool' });

const tenantId = 'tnt_belltech';
const otherTenant = 'tnt_s5b201x';
const run = randomUUID().slice(0, 8);
const person = (name: string) => ({ id: 'usr_s5b201_' + name + '_' + run, email: name + '-s5b201-' + run + '@example.test' });
const people = { alice: person('alice'), bob: person('bob'), ivan: person('ivan'), olivia: person('olivia'),
  gina: person('gina') } as const;
type Who = keyof typeof people;
const tier: Record<Who, FixtureTier> = { alice: 'core', bob: 'core', ivan: 'inner', olivia: 'outer', gina: 'guest' };

// Says in the test's output when a permission push is late. Only the fixed sentences of the two services, and only up to
// a colon: what follows one can be the text of an error.
const permissionLog = (message: string) => {
  const sentence = /^\[(?:authz|kb)\] [^:\r\n]+/.exec(message)?.[0];
  if (sentence) console.log(sentence);
};

const openFgaUrl = process.env.OPENFGA_TEST_URL;
const fga = openFgaUrl ? openFgaAuthz({ apiUrl: openFgaUrl, ...fgaTestOptions }) : memoryAuthz();
const sync = new TestAuthzSync(db, withTimeout(fga, openFgaUrl ? 2500 : 1000), permissionLog, { syncDb });
const access = new AgentAccess(sync);
const relaxed = () => Object.fromEntries(['post', 'document', 'create', 'member', 'read', 'agent', 'levelSuggest'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
// A cookie names the person; "or_tenant=other" puts Alice's id in another company (the cross-company case).
const resolveSession = (request: Request) => {
  const cookie = request.headers.get('cookie') ?? '';
  const userId = /(?:^|;\s*)or_user=([^;]+)/.exec(cookie)?.[1];
  const found = Object.values(people).find((one) => one.id === userId);
  const tenant = /(?:^|;\s*)or_tenant=other/.test(cookie) ? otherTenant : tenantId;
  return Promise.resolve(found ? { tenantId: tenant, userId: found.id } : null);
};
const kb = new KbService(db, sync, permissionLog);
// The person's own AI, faked: counts what reaches it.
const asked: { title: string; text: string }[] = [];
let aiAnswer: DataLevel | 'fail' = 'public';
kb.levelSuggester = (_session, input) => {
  asked.push(input);
  return aiAnswer === 'fail' ? Promise.reject(new Error('FAKE AI down')) : Promise.resolve(aiAnswer);
};
const app = createApp(db, resolveSession, audit, {
  agentAccess: access, rateLimits: relaxed(), bridgeTokenPepper: 'test-pepper-' + run, kb,
});
process.env.PGAPPNAME = 'brain-ripple-kb-test';
let server: Server;
let base = '';

const hex = () => randomUUID().replaceAll('-', '').slice(0, 24);
const commit = 'c'.repeat(40);
const ids = {
  pg: 'kbs_s5b201_pg_' + run, git: 'kbs_s5b201_git_' + run,
  room: 'chn_s5b201_room_' + run, closed: 'chn_s5b201_closed_' + run,
};
const space = {
  alice: 'ksp_' + hex(), bob: 'ksp_' + hex(), olivia: 'ksp_' + hex(), gina: 'ksp_' + hex(), aliceGit: 'ksp_' + hex(),
  pub: 'ksp_' + hex(), internal: 'ksp_' + hex(), waiting: 'ksp_' + hex(), room: 'ksp_' + hex(), closed: 'ksp_' + hex(),
};
const doc = {
  note: 'kbd_s5b201_note_' + run, secret: 'kbd_s5b201_secret_' + run, excluded: 'kbd_s5b201_excluded_' + run,
  git: 'kbd_s5b201_git_' + run, bob: 'kbd_s5b201_bob_' + run, olivia: 'kbd_s5b201_olivia_' + run,
  gina: 'kbd_s5b201_gina_' + run, company: 'kbd_s5b201_company_' + run, taken: 'kbd_s5b201_taken_' + run,
};

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, one] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: one.id, name, email: one.email, emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, one.id, tier[name as Who]);
    }
  });
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
      canonical, imported_at, imported_commit) values
    (${ids.pg}, ${tenantId}, 'S5b2-01 匯入', 'belltech/kb-share', 'main', ${people.alice.id}, 60, ${people.alice.id},
      'postgres', now(), ${commit}),
    (${ids.git}, ${tenantId}, 'S5b2-01 GitHub', 'belltech/kb-share-git', 'main', ${people.alice.id}, 60,
      ${people.alice.id}, 'github', null, null)`.execute(admin);
  await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level) values
    (${ids.room}, ${tenantId}, 'S5b2-01 專案室', 'private', ${people.alice.id}, 'internal'),
    (${ids.closed}, ${tenantId}, 'S5b2-01 別人的', 'private', ${people.bob.id}, 'confidential')`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role) values
    (${tenantId}, ${ids.room}, ${people.alice.id}, 'owner'), (${tenantId}, ${ids.room}, ${people.olivia.id}, 'member'),
    (${tenantId}, ${ids.closed}, ${people.bob.id}, 'owner')`.execute(admin);
  const spaces: [string, string, string, string, string | null, string | null, string | null, boolean][] = [
    [space.alice, ids.pg, '個人-alice', 'personal', null, people.alice.id, null, false],
    [space.bob, ids.pg, '個人-bob', 'personal', null, people.bob.id, null, false],
    [space.olivia, ids.pg, '個人-olivia', 'personal', null, people.olivia.id, null, false],
    [space.gina, ids.pg, '個人-gina', 'personal', null, people.gina.id, null, false],
    [space.aliceGit, ids.git, '個人', 'personal', null, people.alice.id, null, false],
    [space.pub, ids.pg, '公開', 'tenant', null, null, 'public', false],
    [space.internal, ids.pg, '內部', 'tenant', null, null, 'internal', false],
    [space.waiting, ids.pg, '待設定', 'tenant', null, null, null, true],
    [space.room, ids.pg, '專案室', 'channel', ids.room, null, null, false],
    [space.closed, ids.pg, '別人的', 'channel', ids.closed, null, null, false],
  ];
  for (const [id, source, folder, kind, channel, owner, classification, waiting] of spaces) {
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, channel_id, owner_id, classification,
      awaiting_setup) values (${id}, ${tenantId}, ${source}, ${folder}, ${kind}, ${channel}, ${owner}, ${classification},
      true)`.execute(admin);
    if (!waiting) await openSpaces(admin, tenantId, [id]);
  }
  const docs: [string, string, string, string, string, DataLevel][] = [
    [doc.note, ids.pg, space.alice, '個人-alice/週報.md', '假資料：本週進度。'.repeat(300), 'internal'],
    [doc.secret, ids.pg, space.alice, '個人-alice/薪資規劃.md', '假資料：機密內容。', 'confidential'],
    [doc.excluded, ids.pg, space.alice, '個人-alice/api-secret-notes.md', '假資料：排除清單上的。', 'internal'],
    [doc.git, ids.git, space.aliceGit, '個人/草稿.md', '假資料：GitHub 為主的來源。', 'internal'],
    [doc.bob, ids.pg, space.bob, '個人-bob/筆記.md', '假資料：Bob 的。', 'internal'],
    [doc.olivia, ids.pg, space.olivia, '個人-olivia/心得.md', '假資料：Olivia 的。', 'internal'],
    [doc.gina, ids.pg, space.gina, '個人-gina/訪客.md', '假資料：訪客的。', 'public'],
    [doc.company, ids.pg, space.internal, '內部/手冊.md', '假資料：公司的。', 'internal'],
    [doc.taken, ids.pg, space.pub, '公開/週報.md', '假資料：公司原本就有的週報。', 'public'],
  ];
  for (const [id, source, spaceId, path, body, level] of docs) {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level,
      commit, rev) values (${id}, ${tenantId}, ${source}, ${spaceId}, ${path}, ${path.split('/')[1].replace('.md', '')},
      ${body}, ${level}, ${level}, ${commit}, 1)`.execute(admin);
  }
  const objects = [
    { type: 'tenant' as const, id: tenantId },
    { type: 'channel' as const, id: ids.room }, { type: 'channel' as const, id: ids.closed },
    ...Object.values(space).map((id) => ({ type: 'kb_space' as const, id })),
    ...Object.values(doc).map((id) => ({ type: 'kb_doc' as const, id })),
  ];
  for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  assert.ok(await sync.flush(tenantId, objects));
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});

after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await sync.stopRetry();
  await Promise.all([db.destroy(), syncDb.destroy(), admin.destroy()]);
  await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(cluster);
  await cluster.destroy();
});

async function call(who: Who, path: string, body?: object, extraCookie = '') {
  const response = await fetch('http://' + base + '/api' + path, {
    method: body ? 'POST' : 'GET',
    headers: { cookie: 'or_user=' + people[who].id + extraCookie, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}
/** A copy stays closed to everyone until its permissions are confirmed, and a slow push is sent again in the background.
 *  So a successful share waits for that: a 200 or a 404 after it is then about the rules, not the timing. */
async function share(who: Who, docId: string, spaceId: string, level: DataLevel, extraCookie = '',
  replace: { expected_revision?: number; force?: boolean } = {}) {
  const answer = await call(who, '/kb/docs/' + docId + '/share-to-company',
    { space_id: spaceId, data_level: level, ...replace }, extraCookie);
  if (answer.status === 200 || answer.status === 201) await settled(admin, tenantId);
  return answer;
}
const suggest = (who: Who, docId: string, extraCookie = '') =>
  call(who, '/kb/docs/' + docId + '/share-to-company/suggest-level', {}, extraCookie);
const copyRow = async (id: string) => (await sql<{ path: string; data_level: string; rev: number;
  origin_doc_id: string | null; origin_revision_id: number | null; shared_by: string | null; space_id: string }>`
  select path, data_level, rev, origin_doc_id, origin_revision_id, shared_by, space_id from kb_docs
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows.at(0);
const revisions = async (id: string) => (await sql<{ rev: number; origin: string; author_id: string | null;
  body: string }>`select rev, origin, author_id, body from kb_revisions where tenant_id = ${tenantId} and doc_id = ${id}
  order by rev`.execute(admin)).rows;
const kbDocCount = async () => Number((await sql<{ n: string }>`select count(*) as n from kb_docs`.execute(admin)).rows[0].n);

/** One more note of Alice's own, only for the test that adds it. */
async function addNote(name: string, body: string) {
  const id = 'kbd_s5b201_' + hex();
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit,
    rev) values (${id}, ${tenantId}, ${ids.pg}, ${space.alice}, ${'個人-alice/' + name + '.md'}, ${name}, ${body}, 'internal',
    'internal', ${commit}, 1)`.execute(admin);
  await sync.markPendingCommitted(tenantId, { type: 'kb_doc', id });
  await sync.flush(tenantId, [{ type: 'kb_doc', id }]);
  await settled(admin, tenantId); // a push that timed out is sent again in the background
  return id;
}

let firstCopy = '';

void test('Alice shares her own note: a company copy, its first version signed by her, and an audit record', async () => {
  const shared = await share('alice', doc.note, space.pub, 'internal');
  assert.equal(shared.status, 201, shared.text);
  const result = kbShareToCompanyResult.parse(shared.json);
  assert.deepEqual({ ...result, copy_id: '' }, { copy_id: '', rev: 1, created: true, changed: true, space_id: space.pub,
    data_level: 'internal' });
  firstCopy = result.copy_id;
  const row = await copyRow(firstCopy);
  // The original's file name is taken in 公開: the copy gets " (2)".
  assert.deepEqual(row, { path: '公開/週報 (2).md', data_level: 'internal', rev: 1, origin_doc_id: doc.note,
    origin_revision_id: 1, shared_by: people.alice.id, space_id: space.pub });
  assert.deepEqual((await revisions(firstCopy)).map((one) => [one.rev, one.origin, one.author_id]),
    [[1, 'share', people.alice.id]]);
  const records = (await sql<{ object_id: string; metadata: Record<string, unknown> }>`select object_id, metadata
    from audit_records where tenant_id = ${tenantId} and action = 'kb.doc_shared_to_company'`.execute(admin)).rows;
  assert.deepEqual(records, [{ object_id: firstCopy, metadata: { origin_doc_id: doc.note, space_id: space.pub,
    data_level: 'internal', rev: 1, created: true } }]);
  // The company reads it under its level: inner Ivan yes, guest Gina no.
  assert.equal((await call('ivan', '/kb/docs/' + firstCopy)).status, 200);
  assert.equal((await call('gina', '/kb/docs/' + firstCopy)).status, 404);
  // Alice's own document lists the copy, up to date.
  const detail = kbDocDetail.parse((await call('alice', '/kb/docs/' + doc.note)).json);
  assert.deepEqual(detail.company_copies, [{ doc_id: firstCopy, space_id: space.pub, space: '公開', outdated: false }]);
});

void test('the level is raised to the space floor, never lowered below it', async () => {
  const shared = await share('alice', doc.note, space.internal, 'public');
  assert.equal(shared.status, 201, shared.text);
  const result = kbShareToCompanyResult.parse(shared.json);
  assert.equal(result.data_level, 'internal');
  assert.equal((await copyRow(result.copy_id))?.data_level, 'internal');
  assert.equal((await copyRow(result.copy_id))?.path, '內部/週報.md');
});

void test('a second share of the same text changes nothing; a newer original becomes a new version of the same copy',
  async () => {
    const again = await share('alice', doc.note, space.pub, 'internal');
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(kbShareToCompanyResult.parse(again.json),
      { copy_id: firstCopy, rev: 1, created: false, changed: false, space_id: space.pub, data_level: 'internal' });
    // Alice changes her original (rev 2): her document shows the copy as old; nothing is copied by itself.
    await sql`update kb_docs set body = '假資料：本週進度，第二版。', rev = 2 where id = ${doc.note}`.execute(admin);
    const stale = kbDocDetail.parse((await call('alice', '/kb/docs/' + doc.note)).json);
    assert.equal(stale.company_copies?.find((one) => one.doc_id === firstCopy)?.outdated, true);
    assert.equal((await copyRow(firstCopy))?.rev, 1);
    const updated = await share('alice', doc.note, space.pub, 'internal');
    assert.equal(updated.status, 200, updated.text);
    assert.deepEqual(kbShareToCompanyResult.parse(updated.json),
      { copy_id: firstCopy, rev: 2, created: false, changed: true, space_id: space.pub, data_level: 'internal' });
    assert.deepEqual((await revisions(firstCopy)).map((one) => [one.rev, one.origin, one.body]),
      [[1, 'share', '假資料：本週進度。'.repeat(300)], [2, 'share', '假資料：本週進度，第二版。']]);
    assert.equal((await copyRow(firstCopy))?.origin_revision_id, 2);
    const copies = (await sql`select 1 from kb_docs where origin_doc_id = ${doc.note} and space_id = ${space.pub}`
      .execute(admin)).rows.length;
    assert.equal(copies, 1);
    const fresh = kbDocDetail.parse((await call('alice', '/kb/docs/' + doc.note)).json);
    assert.equal(fresh.company_copies?.find((one) => one.doc_id === firstCopy)?.outdated, false);
    // Another person reading the copy never sees the reminder field.
    const ivan = kbDocDetail.parse((await call('ivan', '/kb/docs/' + firstCopy)).json);
    assert.equal(ivan.company_copies, undefined, 'only a document one may share carries the field');
  });

void test('sharing the same text again at a stricter level closes the copy at once; a looser level changes nothing',
  async () => {
    const id = await addNote('名單', '假資料：名單。');
    const open = kbShareToCompanyResult.parse((await share('alice', id, space.pub, 'public')).json);
    assert.equal((await call('gina', '/kb/docs/' + open.copy_id)).status, 200);
    const closed = await share('alice', id, space.pub, 'secret');
    assert.equal(closed.status, 200, closed.text);
    assert.deepEqual(kbShareToCompanyResult.parse(closed.json), { copy_id: open.copy_id, rev: 1, created: false,
      changed: true, space_id: space.pub, data_level: 'secret' });
    for (const who of ['gina', 'olivia', 'ivan'] as const) {
      assert.equal((await call(who, '/kb/docs/' + open.copy_id)).status, 404, who);
      assert.equal((await call(who, '/kb/docs/' + open.copy_id + '/revisions/1')).status, 404, who + ', version 1');
    }
    assert.equal((await call('bob', '/kb/docs/' + open.copy_id)).status, 200);
    assert.equal((await revisions(open.copy_id)).length, 1);
    const levels = (await sql<{ level: string }>`select metadata ->> 'data_level' as level from audit_records
      where tenant_id = ${tenantId} and action = 'kb.doc_shared_to_company' and object_id = ${open.copy_id}
      order by recorded_at`.execute(admin)).rows.map((row) => row.level);
    assert.deepEqual(levels, ['public', 'secret']);
    const loose = kbShareToCompanyResult.parse((await share('alice', id, space.pub, 'public')).json);
    assert.deepEqual([loose.changed, loose.data_level], [false, 'secret']);
    assert.equal((await call('gina', '/kb/docs/' + open.copy_id)).status, 404);
  });

void test('224d4207 必修 1: a new text shared at a looser level keeps the copy\'s level; a tier below the copy cannot overwrite it',
  async () => {
    const id = await addNote('薪資', '假資料：薪資表。');
    const copy = kbShareToCompanyResult.parse((await share('alice', id, space.pub, 'secret')).json).copy_id;
    await sql`update kb_docs set body = '假資料：薪資表，改一個字。', rev = 2 where id = ${id}`.execute(admin);
    const looser = await share('alice', id, space.pub, 'public');
    assert.equal(looser.status, 200, looser.text);
    assert.deepEqual(kbShareToCompanyResult.parse(looser.json), { copy_id: copy, rev: 2, created: false, changed: true,
      space_id: space.pub, data_level: 'secret' });
    for (const who of ['gina', 'olivia', 'ivan'] as const) {
      for (const rev of [1, 2]) {
        assert.equal((await call(who, `/kb/docs/${copy}/revisions/${String(rev)}`)).status, 404, `${who}, version ${String(rev)}`);
      }
      assert.equal((await call(who, '/kb/docs/' + copy)).status, 404, who);
    }
    const declared = async () => (await sql<{ declared_level: string; data_level: string; rev: number }>`select
      declared_level, data_level, rev from kb_docs where id = ${copy}`.execute(admin)).rows[0];
    assert.deepEqual(await declared(), { declared_level: 'secret', data_level: 'secret', rev: 2 });
    // Bob shares at 極機密, then his tier drops to 內圈 (Alice is the workspace admin and stays 核心): the copy is above
    // what he can read now, so he cannot write a new version over it, at any level.
    const bobs = 'kbd_s5b201_tierdrop_' + run;
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level,
        commit, rev) values (${bobs}, ${tenantId}, ${ids.pg}, ${space.bob}, '個人-bob/獎金.md', '獎金', '假資料：獎金表。',
        'internal', 'internal', ${commit}, 1)`.execute(admin);
    const bobCopy = kbShareToCompanyResult.parse((await share('bob', bobs, space.pub, 'secret')).json).copy_id;
    await sql`update kb_docs set body = '假資料：獎金表，第二版。', rev = 2 where id = ${bobs}`.execute(admin);
    await sql`update member_tiers set tier = 'inner' where tenant_id = ${tenantId} and user_id = ${people.bob.id}`
      .execute(admin);
    try {
      for (const level of ['confidential', 'secret'] as const) {
        const refused = await share('bob', bobs, space.pub, level);
        assert.equal(refused.status, 403, level + ': ' + refused.text);
      }
    } finally {
      await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${people.bob.id}`
        .execute(admin);
    }
    const bobRow = (await sql<{ declared_level: string; data_level: string; rev: number; body: string }>`select
      declared_level, data_level, rev, body from kb_docs where id = ${bobCopy}`.execute(admin)).rows[0];
    assert.deepEqual(bobRow, { declared_level: 'secret', data_level: 'secret', rev: 1, body: '假資料：獎金表。' });
  });

void test('224d4207 建議: the same text shared again at a higher declared level records it, even under the space floor',
  async () => {
    const id = await addNote('樓層', '假資料：樓層表。');
    const copy = kbShareToCompanyResult.parse((await share('alice', id, space.internal, 'public')).json).copy_id;
    const row = async () => (await sql<{ declared_level: string; data_level: string }>`select declared_level,
      data_level from kb_docs where id = ${copy}`.execute(admin)).rows[0];
    assert.deepEqual(await row(), { declared_level: 'public', data_level: 'internal' });
    const again = kbShareToCompanyResult.parse((await share('alice', id, space.internal, 'internal')).json);
    assert.deepEqual([again.changed, again.data_level, again.rev], [true, 'internal', 1]);
    // A later lower floor for 內部 would otherwise open the copy to guests.
    assert.deepEqual(await row(), { declared_level: 'internal', data_level: 'internal' });
    const lower = kbShareToCompanyResult.parse((await share('alice', id, space.internal, 'public')).json);
    assert.deepEqual([lower.changed, lower.data_level], [false, 'internal']);
    assert.deepEqual(await row(), { declared_level: 'internal', data_level: 'internal' });
  });

void test('(098): a share stays within the ceiling of the space', async () => {
  const id = await addNote('上限', '假資料：空間上限。');
  await sql`update kb_spaces set max_level = 'internal' where id = ${space.pub}`.execute(admin);
  try {
    const above = await share('alice', id, space.pub, 'confidential');
    assert.equal(above.status, 403, above.text);
    const within = await share('alice', id, space.pub, 'internal');
    assert.equal(within.status, 201, within.text);
    // The ceiling was lowered under an existing copy: the copy keeps its level, so a newer text is refused.
    const copy = kbShareToCompanyResult.parse(within.json).copy_id;
    await sql`update kb_spaces set max_level = 'public' where id = ${space.pub}`.execute(admin);
    await sql`update kb_docs set body = '假資料：空間上限，第二版。', rev = 2 where id = ${id}`.execute(admin);
    assert.equal((await share('alice', id, space.pub, 'public')).status, 403);
    assert.equal((await copyRow(copy))?.rev, 1);
  } finally {
    await sql`update kb_spaces set max_level = null where id = ${space.pub}`.execute(admin);
  }
});

void test('(098): a trashed original is not shared; a copy archived or in the trash is neither updated nor made twice',
  async () => {
    const session = { tenantId, userId: people.alice.id };
    const direct = (id: string) => withSession(db, session, (tx) => sql`select * from br_kb_share_to_company(${tenantId},
      ${id}, ${space.pub}, 'internal')`.execute(tx));
    const trashed = await addNote('垃圾桶', '假資料：丟掉的原件。');
    await sql`update kb_docs set trashed_at = now(), trashed_by = ${people.alice.id} where id = ${trashed}`.execute(admin);
    assert.equal((await share('alice', trashed, space.pub, 'internal')).status, 404);
    await assert.rejects(direct(trashed), { code: 'P0002' });

    const id = await addNote('停用', '假資料：副本停用。');
    const copy = kbShareToCompanyResult.parse((await share('alice', id, space.pub, 'internal')).json).copy_id;
    await sql`update kb_docs set body = '假資料：副本停用，第二版。', rev = 2 where id = ${id}`.execute(admin);
    const outdated = async () => kbDocDetail.parse((await call('alice', '/kb/docs/' + id)).json).company_copies
      ?.map((one) => one.outdated);
    const copies = async () => (await sql`select 1 from kb_docs where origin_doc_id = ${id}`.execute(admin)).rows.length;
    assert.deepEqual(await outdated(), [true]);
    await sql`update kb_docs set archived = true where id = ${copy}`.execute(admin);
    assert.equal((await share('alice', id, space.pub, 'internal')).status, 403);
    // Nothing to update any more, so no reminder either.
    assert.deepEqual(await outdated(), [false]);
    await sql`update kb_docs set archived = false, trashed_at = now(), trashed_by = ${people.bob.id} where id = ${copy}`
      .execute(admin);
    assert.equal((await share('alice', id, space.pub, 'internal')).status, 403);
    assert.deepEqual([(await copyRow(copy))?.rev, await copies()], [1, 1]);
    await sql`update kb_docs set trashed_at = null, trashed_by = null where id = ${copy}`.execute(admin);
    const back = await share('alice', id, space.pub, 'internal');
    assert.equal(back.status, 200, back.text);
    assert.equal((await copyRow(copy))?.rev, 2);
  });

/** Two sessions call the function on the same original at once: the first holds its transaction open until the
 *  second is seen waiting on a lock, then commits. */
async function racingShares(docId: string, first: DataLevel, second: DataLevel) {
  const direct = (tx: Parameters<Parameters<typeof withSession>[2]>[0], level: DataLevel) => sql<{ copy_level: string;
    created: boolean }>`select * from br_kb_share_to_company(${tenantId}, ${docId}, ${space.pub}, ${level})`.execute(tx);
  const session = { tenantId, userId: people.alice.id };
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let ran: () => void = () => undefined;
  const firstRan = new Promise<void>((resolve) => { ran = resolve; });
  const one = withSession(db, session, async (tx) => { const rows = await direct(tx, first); ran(); await held; return rows; });
  await firstRan;
  const two = withSession(db, session, (tx) => direct(tx, second));
  two.catch(() => undefined);
  try {
    for (let tries = 0; ; tries += 1) {
      const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`.execute(admin)).rows[0].n;
      if (Number(waiting) >= 1) break;
      if (tries > 100) assert.fail('the second share never waited for the first');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    release();
  }
  await one;
  return two;
}

void test('224d4207 必修 2: two shares at once of an original that has a copy: the second waits and never lowers it',
  async () => {
    const id = await addNote('同時一', '假資料：同時分享一。');
    const copy = kbShareToCompanyResult.parse((await share('alice', id, space.pub, 'internal')).json).copy_id;
    const second = await racingShares(id, 'secret', 'confidential');
    assert.deepEqual(second.rows.map((row) => [row.copy_level, row.created]), [['secret', false]]);
    assert.equal((await copyRow(copy))?.data_level, 'secret');
    assert.equal((await call('ivan', '/kb/docs/' + copy)).status, 404);
    // racingShares calls the function itself, so nothing has waited for the new level yet: closed before and after.
    await settled(admin, tenantId);
    assert.equal((await call('ivan', '/kb/docs/' + copy)).status, 404);
  });

void test('224d4207 必修 2: two first shares at once: the second finds the first copy (no duplicate, no error)',
  async () => {
    const id = await addNote('同時二', '假資料：同時分享二。');
    const second = await racingShares(id, 'secret', 'confidential');
    assert.deepEqual(second.rows.map((row) => [row.copy_level, row.created]), [['secret', false]]);
    const copies = (await sql<{ data_level: string }>`select data_level from kb_docs where origin_doc_id = ${id}`
      .execute(admin)).rows;
    assert.deepEqual(copies, [{ data_level: 'secret' }]);
  });

void test('bbed59cf 必修 1: a space reclassification in flight is not undone by a share of a newer text',
  async () => {
    const id = await addNote('重分類', '假資料：重分類一。');
    const copy = kbShareToCompanyResult.parse((await share('alice', id, space.pub, 'public')).json).copy_id;
    await sql`update kb_docs set body = '假資料：重分類二。', rev = 2 where id = ${id}`.execute(admin);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let ran: () => void = () => undefined;
    const firstRan = new Promise<void>((resolve) => { ran = resolve; });
    // What the space setting does (kb.ts): the documents' effective level rises in one transaction.
    const setting = admin.transaction().execute(async (tx) => {
      await sql`update kb_docs set data_level = 'secret' where id = ${copy}`.execute(tx);
      ran();
      await held;
    });
    await firstRan;
    const sharing = share('alice', id, space.pub, 'public');
    try {
      for (let tries = 0; ; tries += 1) {
        const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`.execute(admin)).rows[0].n;
        if (Number(waiting) >= 1) break;
        if (tries > 100) assert.fail('the share never waited for the reclassification');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      release();
    }
    await setting;
    const shared = await sharing;
    assert.equal(shared.status, 200, shared.text);
    assert.deepEqual(kbShareToCompanyResult.parse(shared.json),
      { copy_id: copy, rev: 2, created: false, changed: true, space_id: space.pub, data_level: 'secret' });
    assert.equal((await copyRow(copy))?.data_level, 'secret');
  });

/** Another transaction makes `changes` and stays open until `action` is seen waiting on a lock, then runs `next`
 *  (more statements in the same transaction) and commits. */
async function whileHeld<T>(changes: RawBuilder<unknown>[], action: () => Promise<T>,
  next: RawBuilder<unknown>[] = []): Promise<T> {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let ran: () => void = () => undefined;
  const changed = new Promise<void>((resolve) => { ran = resolve; });
  const holding = admin.transaction().execute(async (tx) => {
    for (const change of changes) await change.execute(tx);
    ran();
    await held;
    for (const step of next) await step.execute(tx);
  });
  await changed;
  const acting = action();
  acting.catch(() => undefined);
  try {
    for (let tries = 0; ; tries += 1) {
      const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`.execute(admin)).rows[0].n;
      if (Number(waiting) >= 1) break;
      if (tries > 100) assert.fail('the share never waited for the other transaction');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    release();
  }
  await holding;
  return acting;
}

void test('a first share while the space is being reclassified takes the new floor', async () => {
  const id = await addNote('首次重分類', '假資料：首次分享時空間改等級。');
  try {
    const shared = await whileHeld([sql`update kb_spaces set classification = 'secret' where id = ${space.pub}`],
      () => share('alice', id, space.pub, 'public'));
    assert.equal(shared.status, 201, shared.text);
    const copy = kbShareToCompanyResult.parse(shared.json).copy_id;
    assert.equal((await copyRow(copy))?.data_level, 'secret');
  } finally {
    await sql`update kb_spaces set classification = 'public' where id = ${space.pub}`.execute(admin);
  }
});

void test('(098): an original renamed onto the AI exclusion list while it is shared is refused, with no copy left',
  async () => {
    const id = await addNote('分享中改名', '假資料：分享時正在改名。');
    const shared = await whileHeld([sql`update kb_docs set path = ${'個人-alice/api-secret-' + id + '.md'} where id = ${id}`],
      () => share('alice', id, space.pub, 'internal'));
    assert.equal(shared.status, 403, shared.text);
    assert.equal((await sql`select 1 from kb_docs where origin_doc_id = ${id}`.execute(admin)).rows.length, 0);
  });

void test('a first share while the channel level is being lowered is refused at the new level', async () => {
  const id = await addNote('頻道降級', '假資料：首次分享時頻道降級。');
  try {
    const shared = await whileHeld([sql`update channels set data_level = 'public' where id = ${ids.room}`],
      () => share('alice', id, space.room, 'internal'));
    assert.equal(shared.status, 403, shared.text);
    const copies = (await sql`select 1 from kb_docs where origin_doc_id = ${id}`.execute(admin)).rows;
    assert.equal(copies.length, 0);
  } finally {
    await sql`update channels set data_level = 'internal' where id = ${ids.room}`.execute(admin);
  }
});

void test('d7951092 建議: posting in the channel while sharing to it takes the same lock order (no 40P01)',
  async () => {
    const id = await addNote('同時發文', '假資料：同時在頻道提及又分享。');
    // The two statements a channel post runs in one transaction: its channel row (chat.ts insertChannelMessage),
    // then the mentioned document (096 br_kb_share_on_mention). The share must not hold that document meanwhile.
    const shared = await whileHeld(
      [sql`update channels set last_seq = last_seq + 1 where id = ${ids.room}`],
      () => share('alice', id, space.room, 'internal'),
      [sql`select id from kb_docs where id = ${id} for update`]);
    assert.equal(shared.status, 201, shared.text);
    assert.equal((await copyRow(kbShareToCompanyResult.parse(shared.json).copy_id))?.data_level, 'internal');
  });

void test('a share while the space is moved to a lower-level channel is retried, never checked against the old channel',
  async () => {
    const id = await addNote('換頻道', '假資料：分享時空間換到等級較低的頻道。');
    // alice may write in both channels; the space moves from the confidential one to the internal one mid-share.
    // Checked against the old channel, a confidential copy would land in the internal channel.
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${tenantId}, ${ids.closed}, ${people.alice.id}, 'member')`.execute(admin);
    try {
      const shared = await whileHeld([sql`update kb_spaces set channel_id = ${ids.room} where id = ${space.closed}`],
        () => share('alice', id, space.closed, 'confidential'));
      assert.equal(shared.status, 503, shared.text);
      assert.equal((await sql`select 1 from kb_docs where origin_doc_id = ${id}`.execute(admin)).rows.length, 0);
    } finally {
      await sql`update kb_spaces set channel_id = ${ids.closed} where id = ${space.closed}`.execute(admin);
      await sql`delete from channel_members where channel_id = ${ids.closed} and user_id = ${people.alice.id}`
        .execute(admin);
    }
  });

void test('a tier that may not share is refused before it waits for any lock', async () => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let ran: () => void = () => undefined;
  const locked = new Promise<void>((resolve) => { ran = resolve; });
  const holding = admin.transaction().execute(async (tx) => {
    await sql`select id from kb_spaces where id = ${space.pub} for update`.execute(tx);
    ran();
    await held;
  });
  try {
    await locked;
    const answer = await Promise.race([share('gina', doc.gina, space.pub, 'public'),
      new Promise<'waited'>((resolve) => setTimeout(() => { resolve('waited'); }, 3000))]);
    if (answer === 'waited') assert.fail('the guest\'s share waited for the space lock');
    assert.equal(answer.status, 403, answer.text);
  } finally {
    release();
    await holding;
  }
});

void test('1f7d3802 必修 1: a tier lowered while the share is held is read again after the locks',
  async () => {
    const id = 'kbd_s5b201_demoted_' + run;
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, headings, declared_level,
        data_level, commit, rev) select ${id}, tenant_id, source_id, space_id, '個人-bob/降級.md', '降級',
        '假資料：分享途中被降成訪客。', headings, 'public', 'public', commit, 1 from kb_docs where id = ${doc.bob}`
      .execute(admin);
    const was = (await sql<{ tier: string }>`select tier from member_tiers where tenant_id = ${tenantId}
      and user_id = ${people.bob.id}`.execute(admin)).rows[0].tier;
    try {
      // bob passes the check before the locks, then waits for the space; the holder makes bob a guest and commits.
      const shared = await whileHeld([sql`select id from kb_spaces where id = ${space.pub} for update`],
        () => share('bob', id, space.pub, 'public'),
        [sql`update member_tiers set tier = 'guest' where tenant_id = ${tenantId} and user_id = ${people.bob.id}`]);
      assert.equal(shared.status, 403, shared.text);
      assert.equal((await sql`select 1 from kb_docs where origin_doc_id = ${id}`.execute(admin)).rows.length, 0);
    } finally {
      await sql`update member_tiers set tier = ${was} where tenant_id = ${tenantId} and user_id = ${people.bob.id}`
        .execute(admin);
    }
  });

void test('a new text takes the old text\'s vectors with it, and the index is queued again', async () => {
  const id = await addNote('向量', '假資料：併購價三億。');
  const queued: string[] = [];
  kb.onSynced = (_tenant, source) => { queued.push(source); return Promise.resolve(); };
  try {
    const copy = kbShareToCompanyResult.parse((await share('alice', id, space.pub, 'secret')).json).copy_id;
    await sql`insert into kb_chunks (tenant_id, doc_id, ord, text, content_sha256, model, embedding)
      select ${tenantId}, ${copy}, 0, '假資料：併購價三億。', repeat('0', 64), 'fake@1',
        array_fill(0.1::real, array[${kbVectorDims}::int])::vector`.execute(admin);
    await sql`update kb_docs set body = '假資料：公開版說明。', rev = 2 where id = ${id}`.execute(admin);
    assert.equal((await share('alice', id, space.pub, 'public')).status, 200);
    assert.equal((await sql`select 1 from kb_chunks where doc_id = ${copy}`.execute(admin)).rows.length, 0);
    assert.equal(queued.length, 2);
    await share('alice', id, space.pub, 'public'); // the same again: nothing to index
    assert.equal(queued.length, 2);
  } finally {
    kb.onSynced = undefined;
  }
});

void test('the company copy has the same versions list and restore as any document; a later share adds a version',
  async () => {
    // Ivan (inner tier, not the author) opens the copy's versions: a share is one of the kinds, signed by Alice.
    const before = await call('ivan', '/kb/docs/' + firstCopy + '/revisions');
    assert.equal(before.status, 200, before.text);
    assert.deepEqual(kbRevisionList.parse(before.json).items.map((one) => [one.rev, one.origin, one.author_id]),
      [[2, 'share', people.alice.id], [1, 'share', people.alice.id]]);
    const restored = await call('ivan', '/kb/docs/' + firstCopy + '/restore', { rev: 1, base_rev: 2 });
    assert.equal(restored.status, 200, restored.text);
    const asked = await share('alice', doc.note, space.pub, 'internal');
    assert.equal(asked.status, 409, asked.text);
    const again = await share('alice', doc.note, space.pub, 'internal', '', { expected_revision: 3, force: true });
    assert.equal(again.status, 200, again.text);
    assert.equal(kbShareToCompanyResult.parse(again.json).rev, 4);
    const after = await call('ivan', '/kb/docs/' + firstCopy + '/revisions');
    assert.deepEqual(kbRevisionList.parse(after.json).items.map((one) => [one.rev, one.origin, one.author_id]),
      [[4, 'share', people.alice.id], [3, 'restore', people.ivan.id], [2, 'share', people.alice.id],
        [1, 'share', people.alice.id]]);
  });

void test('a copy somebody edited since the last share is replaced only when the person says so, for that version',
  async () => {
    const restore = async (rev: number, base: number) => {
      const answer = await call('ivan', '/kb/docs/' + firstCopy + '/restore', { rev, base_rev: base });
      assert.equal(answer.status, 200, answer.text);
    };
    const audits = async () => (await sql`select 1 from audit_records where action = 'kb.doc_shared_to_company'
      and object_id = ${firstCopy}`.execute(admin)).rows.length;
    // Nobody edited it: a newer original is shared without a question (version 5).
    await sql`update kb_docs set body = '假資料：本週進度，第三版。', rev = rev + 1 where id = ${doc.note}`.execute(admin);
    const quiet = await share('alice', doc.note, space.pub, 'internal');
    assert.equal(quiet.status, 200, quiet.text);
    assert.equal(kbShareToCompanyResult.parse(quiet.json).rev, 5);
    // Ivan edits the copy (version 6): the next share is refused, and writes neither a version nor an audit row.
    await restore(1, 5);
    const auditsBefore = await audits();
    const asked = await share('alice', doc.note, space.pub, 'internal');
    assert.equal(asked.status, 409, asked.text);
    const conflict = kbShareConflict.parse(asked.json);
    assert.equal(conflict.copy.revision, 6);
    const saved = (await sql<{ authored_at: Date }>`select authored_at from kb_revisions where doc_id = ${firstCopy}
      and rev = 6`.execute(admin)).rows[0].authored_at;
    assert.equal(conflict.copy.modified_at, saved.toISOString());
    // It says when, never who or what.
    assert.deepEqual(Object.keys(asked.json as object).sort(), ['copy', 'error']);
    assert.deepEqual(Object.keys((asked.json as { copy: object }).copy).sort(), ['modified_at', 'revision']);
    assert.ok(!asked.text.includes(people.ivan.id) && !asked.text.includes('假資料'), asked.text);
    assert.equal((await copyRow(firstCopy))?.rev, 6);
    assert.equal(await audits(), auditsBefore);
    // Naming the version without 「仍要分享」 is the same question; 「仍要分享」 without a version is a bad request.
    assert.equal((await share('alice', doc.note, space.pub, 'internal', '', { expected_revision: 6 })).status, 409);
    assert.equal((await share('alice', doc.note, space.pub, 'internal', '', { force: true })).status, 400);
    // Ivan saves once more (version 7) while Alice is reading the question: her 「仍要分享」 was for version 6.
    await restore(2, 6);
    const late = await share('alice', doc.note, space.pub, 'internal', '', { expected_revision: 6, force: true });
    assert.equal(late.status, 409, late.text);
    assert.equal(kbShareConflict.parse(late.json).copy.revision, 7);
    assert.equal((await copyRow(firstCopy))?.rev, 7);
    const replaced = await share('alice', doc.note, space.pub, 'internal', '', { expected_revision: 7, force: true });
    assert.equal(replaced.status, 200, replaced.text);
    assert.equal(kbShareToCompanyResult.parse(replaced.json).rev, 8);
    // Both of Ivan's versions stay in the history and can be restored.
    const history = await revisions(firstCopy);
    assert.deepEqual(history.slice(4).map((one) => [one.rev, one.origin]),
      [[5, 'share'], [6, 'restore'], [7, 'restore'], [8, 'share']]);
    assert.equal(history[5].body, history[0].body);
    assert.equal(history[6].body, history[1].body);
    assert.equal(history[7].body, '假資料：本週進度，第三版。');
    // A person who may not share there learns nothing about the copy: still 404, not 409.
    await restore(1, 8);
    assert.equal((await share('bob', doc.note, space.pub, 'internal')).status, 404);
    // Saving and 「仍要分享」 at the same moment: exactly one wins, and no version is lost.
    const save = () => call('ivan', '/kb/docs/' + firstCopy + '/restore', { rev: 2, base_rev: 9 });
    const [edit, forced] = await Promise.all([
      save(),
      share('alice', doc.note, space.pub, 'internal', '', { expected_revision: 9, force: true }),
    ]);
    if (edit.status === 200) assert.equal(forced.status, 409, forced.text);
    else {
      // A share closes the copy to everyone until its permissions are written again, so a save that lands in that
      // moment is refused as "may not" or "not found" before its version is compared. Refused is what matters here;
      // once the share has answered, the same save gets the version answer.
      assert.equal(forced.status, 200, edit.text + forced.text);
      assert.ok([403, 404, 409].includes(edit.status), edit.text);
      const again = await save();
      assert.equal(again.status, 409, again.text);
    }
    assert.equal((await copyRow(firstCopy))?.rev, 10);
    assert.deepEqual((await revisions(firstCopy)).map((one) => one.rev), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // Whoever won, leave the copy as last shared for the tests after this one.
    if (forced.status === 409) {
      const rest = await share('alice', doc.note, space.pub, 'internal', '', { expected_revision: 10, force: true });
      assert.equal(rest.status, 200, rest.text);
    }
  });

void test('only one\'s own personal document, in an imported source: everything else is 404 and copies nothing',
  async () => {
    const before = await kbDocCount();
    for (const [who, id] of [
      ['alice', doc.bob],
      ['bob', doc.note], // and the other way round
      ['alice', doc.company], // a company document is not "mine" to share
      ['alice', doc.git],
      ['alice', 'kbd_s5b201_missing_' + run],
    ] as [Who, string][]) {
      assert.equal((await share(who, id, space.pub, 'internal')).status, 404, who + ' → ' + id);
      assert.equal((await suggest(who, id)).status, 404, who + ' suggest → ' + id);
    }
    // Another company: the same person id, the same document id, 404.
    assert.equal((await share('alice', doc.note, space.pub, 'internal', '; or_tenant=other')).status, 404);
    assert.equal((await suggest('alice', doc.note, '; or_tenant=other')).status, 404);
    assert.equal(await kbDocCount(), before);
  });

void test('where to and at what level: tier, channel membership, channel level, setup, kind; guests never share',
  async () => {
    const before = await kbDocCount();
    const refused: [Who, string, string, DataLevel, string][] = [
      ['gina', doc.gina, space.pub, 'public', 'a guest never shares to the company'],
      ['olivia', doc.olivia, space.pub, 'confidential', 'outer cannot mark a copy above outer'],
      ['olivia', doc.olivia, space.internal, 'secret', 'nor secret'],
      ['alice', doc.note, space.closed, 'internal', 'not a member of that channel'],
      ['alice', doc.note, space.room, 'confidential', 'above the channel\'s level (internal)'],
      ['alice', doc.note, space.waiting, 'internal', 'a space still waiting for its setting'],
      ['alice', doc.note, space.bob, 'internal', 'someone\'s personal space is not the company'],
      ['alice', doc.note, space.alice, 'internal', 'nor one\'s own'],
      ['alice', doc.note, space.aliceGit, 'internal', 'nor a space of a GitHub-canonical source'],
      ['alice', doc.note, 'ksp_' + 'f'.repeat(24), 'internal', 'a space that does not exist'],
      ['alice', doc.excluded, space.pub, 'internal', 'a document on the AI exclusion list'],
    ];
    for (const [who, id, spaceId, level, why] of refused) {
      const answer = await share(who, id, spaceId, level);
      assert.equal(answer.status, 403, why + ': ' + answer.text);
    }
    assert.equal(await kbDocCount(), before, 'no refusal leaves a copy');
    assert.equal((await call('alice', '/kb/docs/' + doc.note + '/share-to-company',
      { space_id: space.pub, data_level: 'top' })).status, 400);
    assert.equal((await call('alice', '/kb/docs/' + doc.note + '/share-to-company',
      { space_id: space.pub, data_level: 'internal', extra: 1 })).status, 400);
    // Within the limits it works: outer Olivia at internal; Alice into her channel at its level.
    const olivia = await share('olivia', doc.olivia, space.room, 'internal');
    assert.equal(olivia.status, 201, olivia.text);
    const room = await share('alice', doc.note, space.room, 'internal');
    assert.equal(room.status, 201, room.text);
  });

void test('the database refuses on its own, with the API bypassed (app role calling the function directly)', async () => {
  const direct = (who: Who, docId: string, spaceId: string, level: DataLevel) =>
    withSession(db, { tenantId, userId: people[who].id }, (tx) => sql`select * from br_kb_share_to_company(${tenantId},
      ${docId}, ${spaceId}, ${level})`.execute(tx));
  const before = await kbDocCount();
  await assert.rejects(direct('bob', doc.note, space.pub, 'internal'), { code: 'P0002' });
  await assert.rejects(direct('alice', doc.company, space.pub, 'internal'), { code: 'P0002' });
  await assert.rejects(direct('alice', doc.git, space.pub, 'internal'), { code: 'P0002' });
  await assert.rejects(direct('gina', doc.gina, space.pub, 'public'), { code: '42501' });
  await assert.rejects(direct('olivia', doc.olivia, space.pub, 'confidential'), { code: '42501' });
  await assert.rejects(direct('alice', doc.note, space.closed, 'internal'), { code: '42501' });
  await assert.rejects(direct('alice', doc.note, space.room, 'secret'), { code: '42501' });
  // Another company's session cannot name this one.
  await assert.rejects(withSession(db, { tenantId: otherTenant, userId: people.alice.id }, (tx) => sql`select * from
    br_kb_share_to_company(${tenantId}, ${doc.note}, ${space.pub}, 'internal')`.execute(tx)), { code: '42501' });
  // Nor can the app role write the tables itself.
  await assert.rejects(withSession(db, { tenantId, userId: people.alice.id }, (tx) => sql`update kb_docs
    set origin_doc_id = null where tenant_id = ${tenantId}`.execute(tx)), /permission denied/);
  assert.equal(await kbDocCount(), before);
});

void test('the copy belongs to the company: it stays when the original is deleted and the author leaves', async () => {
  const shared = kbShareToCompanyResult.parse((await share('olivia', doc.olivia, space.pub, 'internal')).json);
  await sql`delete from kb_docs where id = ${doc.olivia}`.execute(admin);
  await sql`delete from channel_members where user_id = ${people.olivia.id}`.execute(admin);
  await sql`delete from member_tiers where tenant_id = ${tenantId} and user_id = ${people.olivia.id}`.execute(admin);
  const row = await copyRow(shared.copy_id);
  assert.ok(row, 'the copy is still there');
  assert.equal(row.origin_doc_id, null);
  assert.equal(row.shared_by, people.olivia.id);
  assert.equal((await revisions(shared.copy_id)).length, 1);
  assert.equal((await call('ivan', '/kb/docs/' + shared.copy_id)).status, 200);
});

void test('the level suggestion: a confidential or excluded document never reaches the AI', async () => {
  asked.length = 0;
  assert.deepEqual(kbShareLevelSuggestion.parse((await suggest('alice', doc.secret)).json),
    { level: 'confidential', by: 'default', reason: 'confidential' });
  assert.deepEqual(kbShareLevelSuggestion.parse((await suggest('alice', doc.excluded)).json),
    { level: 'internal', by: 'default', reason: 'excluded' });
  assert.equal(asked.length, 0, 'no AI call for a confidential or excluded document');
  // An ordinary one: only the title and the first 2,000 characters.
  await sql`update kb_docs set body = ${'假'.repeat(5000)} where id = ${doc.note}`.execute(admin);
  assert.deepEqual(kbShareLevelSuggestion.parse((await suggest('alice', doc.note)).json), { level: 'public', by: 'ai' });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].title, '週報');
  assert.ok(asked[0].text.length <= 2000, String(asked[0].text.length));
  aiAnswer = 'fail';
  assert.deepEqual(kbShareLevelSuggestion.parse((await suggest('alice', doc.note)).json),
    { level: 'internal', by: 'default', reason: 'no_ai' });
});

void test('an archived channel takes no share, new or repeated, and is not in the list', async () => {
  const names = async () => kbShareSpaceList.parse((await call('alice', '/kb/docs/' + doc.note
    + '/share-to-company/spaces', undefined)).json).items.map((one) => one.space_id);
  const first = kbShareToCompanyResult.parse((await share('alice', doc.note, space.room, 'internal')).json);
  assert.ok((await names()).includes(space.room));
  const fresh = 'kbd_s5b201d_archived_' + run;
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level,
      commit, rev) values (${fresh}, ${tenantId}, ${ids.pg}, ${space.alice}, '個人-alice/封存.md', '封存', '假資料：封存測試。',
      'internal', 'internal', ${commit}, 1)`.execute(admin);
  const before = [await kbDocCount(), (await copyRow(first.copy_id))?.rev];
  await sql`update channels set archived = true where id = ${ids.room}`.execute(admin);
  try {
    assert.ok(!(await names()).includes(space.room), 'not offered');
    await sql`update kb_docs set body = body || ' 封存後又改。', rev = rev + 1 where id = ${doc.note}`.execute(admin);
    assert.equal((await share('alice', doc.note, space.room, 'internal')).status, 403, 'the copy there is not updated');
    assert.equal((await share('alice', fresh, space.room, 'internal')).status, 403, 'nor a new one made');
    assert.deepEqual([await kbDocCount(), (await copyRow(first.copy_id))?.rev], before);
  } finally {
    await sql`update channels set archived = false where id = ${ids.room}`.execute(admin);
  }
  assert.ok((await names()).includes(space.room), 'offered again when the channel is back');
});

void test('level suggestions are limited per person, before the document is read or the AI is asked', async () => {
  const tight = createApp(db, resolveSession, audit, {
    agentAccess: access, rateLimits: { ...relaxed(), levelSuggest: slidingWindowLimiter(1, 60_000) },
    bridgeTokenPepper: 'test-pepper-' + run, kb,
  });
  const ask = (who: Who, docId: string) => tight.fetch(new Request('http://local/api/kb/docs/' + docId
    + '/share-to-company/suggest-level', { method: 'POST', headers: { cookie: 'or_user=' + people[who].id,
    'content-type': 'application/json' }, body: '{}' }));
  aiAnswer = 'public';
  asked.length = 0;
  assert.equal((await ask('alice', doc.note)).status, 200);
  assert.equal(asked.length, 1);
  const refused = await ask('alice', doc.note);
  assert.equal(refused.status, 429);
  assert.equal(((await refused.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED');
  assert.equal(asked.length, 1, 'a refused ask does not reach the AI');
  assert.equal((await ask('alice', 'kbd_s5b201_missing_' + run)).status, 429, 'refused before the document is looked up');
  // The count is the person's own: another person still gets an answer (404, the document is not theirs).
  assert.equal((await ask('bob', doc.note)).status, 404);
});

void test('a default suggestion is the level the document has, never a wider one', async () => {
  aiAnswer = 'fail';
  for (const level of ['public', 'internal', 'confidential', 'secret'] as const) {
    for (const id of [doc.note, doc.excluded]) {
      await sql`update kb_docs set declared_level = ${level}, data_level = ${level} where id = ${id}`.execute(admin);
      const suggestion = kbShareLevelSuggestion.parse((await suggest('alice', id)).json);
      assert.deepEqual([suggestion.level, suggestion.by], [level, 'default'], id + ' at ' + level);
    }
  }
  await sql`update kb_docs set declared_level = 'internal', data_level = 'internal'
    where id in (${doc.note}, ${doc.excluded})`.execute(admin);
});

void test('a space with 100 files of this name answers 409, not an internal error, and nothing is written', async () => {
  const crowded = 'kbd_s5b201_crowded_' + run;
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level,
      commit, rev) values (${crowded}, ${tenantId}, ${ids.pg}, ${space.bob}, '個人-bob/會議.md', '會議', '假資料：會議。',
      'internal', 'internal', ${commit}, 1)`.execute(admin);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level,
      commit, rev) select ${crowded} || '_' || n, ${tenantId}, ${ids.pg}, ${space.pub},
      '公開/會議' || case when n = 1 then '' else ' (' || n || ')' end || '.md', '會議', '假資料：別的會議。', 'public',
      'public', ${commit}, 1 from generate_series(1, 100) n`.execute(admin);
  const before = await kbDocCount();
  assert.equal((await share('bob', crowded, space.pub, 'internal')).status, 409);
  assert.equal(await kbDocCount(), before);
});

void test('a project space takes no share yet, not even from its own lead', async () => {
  const created = await call('alice', '/org-units', { kind: 'project', name: 'S5b2-01 假專案 ' + run,
    lead_user_id: people.alice.id, member_ids: [] });
  assert.equal(created.status, 201, created.text);
  const unit = orgUnitDetail.parse(created.json).id;
  const project = 'ksp_' + hex();
  const plan = 'kbd_s5b201_plan_' + run;
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, unit_id, classification, awaiting_setup)
    values (${project}, ${tenantId}, ${ids.pg}, '假專案', 'unit', ${unit}, 'internal', true)`.execute(admin);
  await openSpaces(admin, tenantId, [project]);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level,
      commit, rev) values (${plan}, ${tenantId}, ${ids.pg}, ${project}, '假專案/計畫.md', '計畫', '假資料：專案的。',
      'internal', 'internal', ${commit}, 1)`.execute(admin);
  const fresh = [{ type: 'org_unit' as const, id: unit }, { type: 'kb_space' as const, id: project },
    { type: 'kb_doc' as const, id: plan }];
  for (const object of fresh) await sync.markPendingCommitted(tenantId, object);
  assert.ok(await sync.flush(tenantId, fresh));
  assert.equal((await call('alice', '/kb/docs/' + plan)).status, 200, 'she reads the space, so only its kind is in the way');
  const before = await kbDocCount();
  assert.equal((await share('alice', doc.note, project, 'internal')).status, 403);
  assert.equal(await kbDocCount(), before);
});

void test('a share builds the copy\'s links in its own transaction; a second share rebuilds them', async () => {
  const linked = 'kbd_s5b201_links_' + run;
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level,
      commit, rev) values (${linked}, ${tenantId}, ${ids.pg}, ${space.bob}, '個人-bob/連結.md', '連結',
      '假資料：看 [[手冊#開始]] 和 [[沒有這份]]。', 'internal', 'internal', ${commit}, 1)`.execute(admin);
  // A company document already links to 「連結」, a name the company did not have yet.
  await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, anchor)
    values (${tenantId}, ${doc.company}, 0, '連結', '連結', '連結', null)`.execute(admin);
  const links = async (from: string) => (await sql<{ ord: number; target: string; anchor: string | null;
    to_doc_id: string | null }>`select ord, target, anchor, to_doc_id from kb_links
    where tenant_id = ${tenantId} and from_doc_id = ${from} order by ord`.execute(admin)).rows
    .map((one) => [one.ord, one.target, one.anchor, one.to_doc_id]);
  const shared = await share('bob', linked, space.internal, 'internal');
  assert.equal(shared.status, 201, shared.text);
  const copy = kbShareToCompanyResult.parse(shared.json).copy_id;
  assert.deepEqual(await links(copy), [[0, '手冊', '開始', doc.company], [1, '沒有這份', null, null]]);
  // 094 links_rev: the share itself marks the index as built, so the first read does not build it a second time.
  assert.deepEqual((await sql`select rev, links_rev from kb_docs where id = ${copy}`.execute(admin)).rows,
    [{ rev: 1, links_rev: 1 }]);
  // The copy keeps its original's file name in the same source, so 「連結」 now names two files: by the Quartz/Foam
  // rule a sync uses (kb.ts, unique file-name match only), the company link stays broken rather than pick one.
  assert.deepEqual(await links(doc.company), [[0, '連結', null, null]], 'an ambiguous name stays broken, as in a sync');
  // A newer original shared again: the copy's links are rebuilt from its new text, not added to.
  await sql`update kb_docs set body = '假資料：只看 [[沒有這份]]。', rev = 2 where id = ${linked}`.execute(admin);
  const again = await share('bob', linked, space.internal, 'internal');
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(await links(copy), [[0, '沒有這份', null, null]]);
  // Only the copy shared in the caller's own transaction: afterwards, or by someone else, the database refuses.
  for (const who of ['bob', 'alice'] as Who[]) {
    await assert.rejects(withSession(db, { tenantId, userId: people[who].id }, (tx) => sql`select
      br_kb_set_share_links(${tenantId}, ${copy}, '[]'::jsonb)`.execute(tx)), { code: '42501' }, who);
  }
  assert.deepEqual(await links(copy), [[0, '沒有這份', null, null]]);
});

void test('an archived original can still be shared; the copy is not archived', async () => {
  const id = await addNote('封存的原件', '假資料：封存的原件。');
  await sql`update kb_docs set archived = true where id = ${id}`.execute(admin);
  const shared = await share('alice', id, space.pub, 'internal');
  assert.equal(shared.status, 201, shared.text);
  const copy = kbShareToCompanyResult.parse(shared.json).copy_id;
  const row = (await sql<{ archived: boolean; body: string }>`select archived, body from kb_docs where id = ${copy}`
    .execute(admin)).rows[0];
  assert.deepEqual(row, { archived: false, body: '假資料：封存的原件。' });
});

void test('a folder on the AI exclusion list refuses the original under it, though the copy would sit outside',
  async () => {
    const id = await addNote('不給AI/資料夾規則', '假資料：資料夾規則。');
    await sql`insert into tenant_settings (tenant_id, ai_exclude) values (${tenantId}, ${['個人-alice/不給AI/*']}::text[])
      on conflict (tenant_id) do update set ai_exclude = excluded.ai_exclude`.execute(admin);
    try {
      const refused = await share('alice', id, space.pub, 'internal');
      assert.equal(refused.status, 403, refused.text);
      assert.equal((await sql`select 1 from kb_docs where origin_doc_id = ${id}`.execute(admin)).rows.length, 0);
    } finally {
      await sql`update tenant_settings set ai_exclude = '{}' where tenant_id = ${tenantId}`.execute(admin);
    }
    assert.equal((await share('alice', id, space.pub, 'internal')).status, 201);
  });

void test('the list of spaces and levels is exactly what the share accepts (br_kb_can_share_to, one rule)',
  async () => {
    const levels: DataLevel[] = ['public', 'internal', 'confidential', 'secret'];
    const list = async (who: Who, docId: string, extraCookie = '') => {
      const answer = await call(who, '/kb/docs/' + docId + '/share-to-company/spaces', undefined, extraCookie);
      return { status: answer.status, items: answer.status === 200 ? kbShareSpaceList.parse(answer.json).items : [] };
    };
    const listed = await list('alice', doc.note);
    assert.equal(listed.status, 200);
    // Core Alice, member of 專案室 (an internal channel) only: 公開 and 內部 from their floor up, 專案室 up to the
    // channel's level; never 待設定 (not set up), 別人的 (not a member), anyone's personal space, the GitHub source.
    const byName = new Map(listed.items.map((one) => [one.space, one]));
    assert.deepEqual([...byName.keys()].sort(), ['公開', '內部', '專案室'].sort());
    assert.deepEqual(byName.get('公開'), { space_id: space.pub, space: '公開', kind: 'tenant', levels });
    assert.deepEqual(byName.get('內部'), { space_id: space.internal, space: '內部', kind: 'tenant',
      levels: ['internal', 'confidential', 'secret'] });
    assert.deepEqual(byName.get('專案室'), { space_id: space.room, space: '專案室', kind: 'channel',
      levels: ['public', 'internal'] });
    // Not one's own document: 404, as the share. A guest's own document: nothing to share to.
    assert.equal((await list('bob', doc.note)).status, 404);
    assert.equal((await list('alice', doc.bob)).status, 404);
    assert.equal((await list('alice', doc.git)).status, 404);
    assert.equal((await list('alice', doc.note, '; or_tenant=other')).status, 404);
    assert.deepEqual(await list('gina', doc.gina), { status: 200, items: [] });
    // Every space and level: a listed pair shares at that very level (a fresh original each, so each is a new copy);
    // an unlisted one is refused, except a level under the space's floor, which the share raises to the floor.
    let n = 0;
    for (const spaceId of Object.values(space)) {
      const accepted = listed.items.find((one) => one.space_id === spaceId)?.levels ?? [];
      for (const level of levels) {
        const original = 'kbd_s5b201d_' + String(n) + '_' + run;
        await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level,
            data_level, commit, rev) values (${original}, ${tenantId}, ${ids.pg}, ${space.alice},
            ${'個人-alice/清單' + String(n++) + '.md'}, '清單', '假資料：清單測試。', 'internal', 'internal', ${commit}, 1)`
          .execute(admin);
        const answer = await share('alice', original, spaceId, level);
        const where = spaceId + ' at ' + level + ': ' + answer.text;
        if (accepted.includes(level)) {
          assert.equal(answer.status, 201, where);
          assert.equal(kbShareToCompanyResult.parse(answer.json).data_level, level, where);
        } else if (accepted.length > 0 && levels.indexOf(level) < levels.indexOf(accepted[0])) {
          assert.equal(answer.status, 201, where);
          assert.equal(kbShareToCompanyResult.parse(answer.json).data_level, accepted[0], where);
        } else {
          assert.equal(answer.status, 403, where);
        }
      }
    }
  });
