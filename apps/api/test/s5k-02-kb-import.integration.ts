import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { channelRecord, chatApiError } from '@brain-ripple/contracts/chat';
import {
  kbApiPaths, kbDocDetail, kbDocMoved, kbDocPurged, kbDocRenamed, kbDocSaved, kbRevision, kbRevisionList, kbSourceList, kbSourceRecord, kbSpaceList,
  kbSpaceRecord, kbSyncRun, kbTrashList, kbTree,
} from '@brain-ripple/contracts/kb';
import type { KbTrashItem } from '@brain-ripple/contracts/kb';
import { orgUnitDetail } from '@brain-ripple/contracts/org-units';
import { syncKnowledgeOnce } from '../../bridge/src/kb-sync.ts';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import type { AuditInput } from '../src/audit-port.ts';
import { withTimeout } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import type { DbSession, DbTransaction } from '../src/db.ts';
import { KbService, withKb, withKbSync } from '../src/kb.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { type FixtureTier, joinAsFixture } from './fixture-member.ts';
import { fakeSourceEmailKey, previewingMemoryAuthz, saveSpace } from './kb-space-fixture.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL (the local migrated fixture database)');
const scratch = 'br_s5k02_' + randomUUID().replaceAll('-', '').slice(0, 12);
const inScratch = (value: string, database = scratch) => {
  const next = new URL(value);
  next.pathname = '/' + database;
  return next.toString();
};
const cluster = openDb(adminUrl); // only to create and drop the scratch database
function runDbCli(step: 'migrate' | 'seed', migrationUrl: string) {
  execFileSync(process.execPath, ['--experimental-strip-types', 'src/db-cli.ts', step], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'pipe',
    env: { ...process.env, DATABASE_MIGRATION_URL: migrationUrl },
  });
}
await sql.raw('create database ' + scratch).execute(cluster);
runDbCli('migrate', inScratch(adminUrl));
runDbCli('seed', inScratch(adminUrl));
const db = openDb(inScratch(url));
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const syncDb = openDb(inScratch(syncUrl), undefined, { max: 2, name: 'test sync pool' });

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const people = {
  alice: { id: 'usr_s5k02_alice_' + run, email: 'alice-s5k02-' + run + '@example.test' },
  bob: { id: 'usr_s5k02_bob_' + run, email: 'bob-s5k02-' + run + '@example.test' },
  dave: { id: 'usr_s5k02_dave_' + run, email: 'dave-s5k02-' + run + '@example.test' },
  erin: { id: 'usr_s5k02_erin_' + run, email: 'erin-s5k02-' + run + '@example.test' },
} as const;
type Who = keyof typeof people;
const tier: Record<Who, FixtureTier> = { alice: 'core', bob: 'inner', dave: 'guest', erin: 'outer' };
const session = (who: Who): DbSession => ({ tenantId, userId: people[who].id });

const openFgaUrl = process.env.OPENFGA_TEST_URL;
const fga = openFgaUrl ? openFgaAuthz({ apiUrl: openFgaUrl, ...fgaTestOptions }) : previewingMemoryAuthz();
const sync = new TestAuthzSync(db, withTimeout(fga, openFgaUrl ? 2500 : 1000), () => undefined, { syncDb });
const access = new AgentAccess(sync);
const relaxed = () => Object.fromEntries(['post', 'document', 'create', 'member', 'read', 'agent', 'importPreview'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const userId = /(?:^|;\s*)or_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  const who = Object.values(people).find((person) => person.id === userId);
  return Promise.resolve(who ? { tenantId, userId: who.id } : null);
};
const kb = new KbService(db, sync, () => undefined);
const audited: AuditInput[] = [];
const purgeRecordSawDoc: boolean[] = [];
const recordingAudit = { async record(tx: Parameters<typeof audit.record>[0], input: AuditInput) {
  await audit.record(tx, input);
  if (input.action === 'kb.doc_purged') {
    purgeRecordSawDoc.push((await sql<{ n: number }>`select count(*)::int as n from kb_docs
      where tenant_id = ${input.tenantId} and id = ${input.objectId ?? ''}`.execute(tx)).rows[0].n === 1);
  }
  audited.push(input);
} };
const app = createApp(db, resolveSession, recordingAudit, {
  agentAccess: access, rateLimits: relaxed(), bridgeTokenPepper: 'test-pepper-' + run, kb,
  sourceEmailHmacKey: fakeSourceEmailKey,
});
process.env.PGAPPNAME = 'brain-ripple-kb-test';
let server: Server;
let base = '';

// The fixture vault, committed in two steps by two fake authors at fixed times.
const vault = mkdtempSync(join(tmpdir(), 's5k02-vault-'));
cpSync(new URL('../../../fixtures/kb-vault/', import.meta.url).pathname, vault, { recursive: true });
const git = (args: string[], env: Record<string, string> = {}) =>
  execFileSync('git', args, { cwd: vault, stdio: 'pipe', env: { ...process.env, ...env } }).toString().trim();
const by = (name: string, at: string) => ({
  GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: 'author-' + run + '@example.test', GIT_AUTHOR_DATE: at,
  GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test', GIT_COMMITTER_DATE: at,
});
git(['init', '-q', '-b', 'main']);
git(['add', '-A']);
git(['commit', '-q', '-m', 's5k-02: vault'], by('王小明', '2026-11-02T09:30:00+08:00'));

let sourceId = '';
let aliceBridge = { id: '', token: '' };

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.email, emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, person.id, tier[name as Who]);
    }
  });
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});

after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await sync.stopRetry();
  await Promise.all([db.destroy(), syncDb.destroy()]);
  await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(cluster);
  await cluster.destroy();
  rmSync(vault, { recursive: true, force: true });
});

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch('http://' + base + '/api' + path, {
    method,
    headers: { cookie: 'or_user=' + people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json: unknown = response.status === 204 ? null : await response.json();
  return { status: response.status, json };
}
const beat = () => fetch('http://' + base + '/api/bridge/heartbeat', {
  method: 'POST', headers: { authorization: 'Bearer ' + aliceBridge.token, 'content-type': 'application/json' },
  body: JSON.stringify({ accounts: [], running_task_ids: [] }),
});
async function syncOnce() {
  assert.equal(await syncKnowledgeOnce('http://' + base, aliceBridge.token, AbortSignal.timeout(10_000), vault), true);
}
async function source() {
  const list = kbSourceList.parse((await call('alice', '/kb/sources')).json);
  const found = list.items.find((item) => item.id === sourceId);
  assert.ok(found);
  return found;
}
const readRevisions = async (tx: DbTransaction) => (await sql<{
  path: string; rev: number; origin: string; author_name: string | null; authored_at: Date; commit: string | null;
}>`select r.path, r.rev, r.origin, r.author_name, r.authored_at, r.commit from kb_revisions r join kb_docs d
    on d.tenant_id = r.tenant_id and d.id = r.doc_id where d.source_id = ${sourceId} order by r.path, r.rev`
  .execute(tx)).rows;
const readFolders = async (tx: DbTransaction) => (await sql<{ path: string }>`
  select path from kb_folders where source_id = ${sourceId} order by path`.execute(tx)).rows.map((row) => row.path);
const revisions = (who: Who) => withKb(db, session(who), readRevisions);
const folders = (who: Who) => withKb(db, session(who), readFolders);

void test('setup: Alice (core) adds a source and pairs her Bridge', async () => {
  const created = await call('alice', '/kb/sources', {
    name: 'S5k-02 匯入 ' + run, repo: 'belltech/kb-import-' + run, branch: 'main', sync_user_id: people.alice.id,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  sourceId = kbSourceRecord.parse(created.json).id;
  // The API here runs on this file's scratch database, so the pairing is confirmed there.
  const owner = openDb(inScratch(adminUrl));
  let asked: Awaited<ReturnType<typeof confirmedPair>>;
  try {
    asked = await confirmedPair((p, b) => call('alice', p, b), { device_name: 'S5k-02 筆電 ' + run }, owner);
  } finally {
    await owner.destroy();
  }
  const paired = await call('alice', '/bridges', asked);
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  const result = bridgePairResult.parse(paired.json);
  aliceBridge = { id: result.bridge.id, token: result.token };
  assert.equal((await beat()).status, 200);
  assert.equal((await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST')).status, 202);
  await syncOnce();
  assert.equal((await source()).canonical, 'github');
});

void test('a sync keeps a version per changed text, with the git author and time; folders follow the paths', async () => {
  const first = await withKbSync(db, tenantId, readRevisions);
  assert.ok(first.length >= 5);
  for (const row of first) {
    assert.equal(row.rev, 1);
    assert.equal(row.origin, 'sync');
    assert.equal(row.author_name, '王小明');
    assert.equal(row.authored_at.toISOString(), '2026-11-02T01:30:00.000Z');
  }
  assert.deepEqual((await withKbSync(db, tenantId, readFolders)).sort(), ['個人', '內部', '公開', '專案', '頻道'].sort());
  writeFileSync(join(vault, '內部', '手冊.md'), '---\nclassification: 內部\n---\n\n# 手冊\n\n假資料：第二版。');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'second'], by('林美華', '2026-11-20T14:05:00+08:00'));
  assert.equal((await beat()).status, 200);
  assert.equal((await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST')).status, 202);
  await syncOnce();
  const second = await withKbSync(db, tenantId, readRevisions);
  const handbook = second.filter((row) => row.path === '內部/手冊.md');
  assert.deepEqual(handbook.map((row) => [row.rev, row.author_name]), [[1, '王小明'], [2, '林美華']]);
  // Unchanged files get no new version.
  assert.equal(second.length, first.length + 1);
});

void test('versions and folders stay hidden from all members until the space is set up', async () => {
  for (const who of ['alice', 'bob', 'dave'] as const) {
    assert.deepEqual(await revisions(who), [], who);
    assert.deepEqual(await folders(who), [], who);
  }
});

void test('versions and folders follow the space setting: tier, level, and personal spaces (D8: not even core)', async () => {
  const set = (folder: string, setting: object) =>
    saveSpace((path, body, method) => call('alice', path, body, method), sourceId, { ...setting, folder });
  assert.equal((await set('公開', { kind: 'tenant', classification: 'public' })).status, 200);
  assert.equal((await set('內部', { kind: 'tenant', classification: 'internal' })).status, 200);
  assert.equal((await set('個人', { kind: 'personal', owner_id: people.bob.id, classification: null })).status, 200);
  // Dave (guest) reaches public only; Bob (inner) also internal and his own personal space.
  assert.deepEqual(await folders('dave'), ['公開']);
  assert.deepEqual((await folders('bob')).sort(), ['個人', '內部', '公開'].sort());
  assert.ok(!(await folders('alice')).includes('個人'));
  const daveSees = new Set((await revisions('dave')).map((row) => row.path.split('/')[0]));
  assert.deepEqual([...daveSees], ['公開']);
  const aliceSees = new Set((await revisions('alice')).map((row) => row.path.split('/')[0]));
  assert.ok(!aliceSees.has('個人'));
  assert.ok((await revisions('bob')).some((row) => row.path.startsWith('個人/')));
});

void test('a version keeps the level its text declared; a document made 公開 later never opens it', async () => {
  const commitAndSync = async (text: string, at: string) => {
    writeFileSync(join(vault, '公開', '轉公開.md'), text);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'level ' + at], by('林美華', at));
    assert.equal((await beat()).status, 200);
    assert.equal((await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST')).status, 202);
    await syncOnce();
  };
  await commitAndSync('---\nclassification: 極機密\n---\n\n# 轉公開\n\n假資料：極機密的第一版。', '2026-11-21T09:00:00+08:00');
  await commitAndSync('---\nclassification: 公開\n---\n\n# 轉公開\n\n假資料：公開的第二版。', '2026-11-22T09:00:00+08:00');
  const id = await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`select id from kb_docs
    where tenant_id = ${tenantId} and source_id = ${sourceId} and path = '公開/轉公開.md'`.execute(tx)).rows[0].id);
  // Dave (guest) reads the document as it is now, and only the version written at 公開.
  assert.match(kbDocDetail.parse((await call('dave', '/kb/docs/' + id)).json).body, /公開的第二版/);
  const listed = kbRevisionList.parse((await call('dave', '/kb/docs/' + id + '/revisions')).json).items;
  assert.deepEqual(listed.map((item) => item.rev), [2]);
  assert.equal((await call('dave', '/kb/docs/' + id + '/revisions/1')).status, 404);
  assert.equal((await call('bob', '/kb/docs/' + id + '/revisions/1')).status, 404, 'inner is not cleared for 極機密');
  assert.match(kbRevision.parse((await call('alice', '/kb/docs/' + id + '/revisions/1')).json).body, /極機密的第一版/);
  // The database says the same to both roles when the API is bypassed (the knowledge role's views, the app role's restore).
  for (const asRole of [withKb, withSession]) {
    const revs = await asRole(db, session('dave'), async (tx) => (await sql<{ rev: number }>`select rev from kb_revisions
      where tenant_id = ${tenantId} and doc_id = ${id} order by rev`.execute(tx)).rows.map((row) => row.rev));
    assert.deepEqual(revs, [2]);
  }
  // The level comes from the document at insert time, whatever the writer says.
  const levels = await withKbSync(db, tenantId, async (tx) => (await sql<{ rev: number; declared_level: string }>`
    select rev, declared_level from kb_revisions where tenant_id = ${tenantId} and doc_id = ${id} order by rev`
    .execute(tx)).rows);
  assert.deepEqual(levels.map((row) => [row.rev, row.declared_level]), [[1, 'secret'], [2, 'public']]);
});

void test('a document raised to 極機密 by its frontmatter alone and made 公開 again keeps its old versions closed', async () => {
  const commitAndSync = async (text: string, at: string) => {
    writeFileSync(join(vault, '公開', '升降.md'), text);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'raise ' + at], by('林美華', at));
    assert.equal((await beat()).status, 200);
    assert.equal((await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST')).status, 202);
    await syncOnce();
  };
  const paragraph = '假資料：之後才知道是極機密的段落。';
  await commitAndSync('---\nclassification: 公開\n---\n\n# 升降\n\n' + paragraph, '2026-11-22T10:00:00+08:00');
  const id = await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`select id from kb_docs
    where tenant_id = ${tenantId} and source_id = ${sourceId} and path = '公開/升降.md'`.execute(tx)).rows[0].id);
  assert.equal((await call('dave', '/kb/docs/' + id + '/revisions/1')).status, 200, 'written at 公開: the guest reads it');
  await commitAndSync('---\nclassification: 極機密\n---\n\n# 升降\n\n' + paragraph, '2026-11-22T11:00:00+08:00');
  await commitAndSync('---\nclassification: 公開\n---\n\n# 升降\n\n假資料：刪掉那段之後的公開版。', '2026-11-22T12:00:00+08:00');
  const levels = await withKbSync(db, tenantId, async (tx) => (await sql<{ rev: number; declared_level: string; body: string }>`
    select rev, declared_level, body from kb_revisions where tenant_id = ${tenantId} and doc_id = ${id} order by rev`
    .execute(tx)).rows);
  const latest = levels.at(-1);
  assert.ok(latest);
  assert.equal(latest.declared_level, 'public');
  assert.ok(!latest.body.includes(paragraph));
  for (const row of levels.slice(0, -1)) assert.equal(row.declared_level, 'secret', 'version ' + String(row.rev) + ' rose');
  // Dave (guest) reads the document as it is now, and no version that still has the paragraph.
  assert.doesNotMatch(kbDocDetail.parse((await call('dave', '/kb/docs/' + id)).json).body, /之後才知道/);
  assert.deepEqual(kbRevisionList.parse((await call('dave', '/kb/docs/' + id + '/revisions')).json).items
    .map((item) => item.rev), [latest.rev]);
  const old = await call('dave', '/kb/docs/' + id + '/revisions/1');
  assert.equal(old.status, 404);
  assert.ok(!JSON.stringify(old.json).includes('之後才知道'));
  for (const asRole of [withKb, withSession]) {
    const bodies = await asRole(db, session('dave'), async (tx) => (await sql<{ body: string }>`select body from kb_revisions
      where tenant_id = ${tenantId} and doc_id = ${id}`.execute(tx)).rows.map((row) => row.body));
    assert.ok(!bodies.some((body) => body.includes(paragraph)), `${asRole === withKb ? 'knowledge' : 'app'} role`);
  }
  // Alice (core) still reads every version.
  assert.match(kbRevision.parse((await call('alice', '/kb/docs/' + id + '/revisions/1')).json).body, /之後才知道/);
});

void test('two documents in 內部, synced before the import', async () => {
  // Declared 公開 but written in 內部: only the space keeps a guest out of its first versions.
  writeFileSync(join(vault, '內部', '搬家.md'), '---\nclassification: 公開\n---\n\n# 搬家\n\n假資料：在內部空間時寫的第一版。');
  // The title is in the frontmatter, which the editor never sees; the first heading says something else.
  writeFileSync(join(vault, '內部', '有標題.md'),
    '---\nclassification: 內部\ntitle: 年度計畫\n---\n\n# 草稿\n\n假資料：標題寫在 frontmatter。');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'move and title'], by('林美華', '2026-11-23T09:00:00+08:00'));
  assert.equal((await beat()).status, 200);
  assert.equal((await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST')).status, 202);
  await syncOnce();
});

const handbookId = async () => {
  const tree = kbTree.parse((await call('bob', '/kb/tree?source_id=' + sourceId)).json);
  const found = tree.items.flatMap((item) => item.docs).find((doc) => doc.path === '內部/手冊.md');
  assert.ok(found);
  return found.id;
};

void test('the versions API lists and shows versions only to readers of the document', async () => {
  const tree = kbTree.parse((await call('bob', '/kb/tree?source_id=' + sourceId)).json);
  const docOf = (path: string) => {
    const found = tree.items.flatMap((item) => item.docs).find((doc) => doc.path === path);
    assert.ok(found, path);
    return found.id;
  };
  const handbook = docOf('內部/手冊.md');
  const mine = docOf(tree.items.find((item) => item.space === '個人')?.docs[0]?.path ?? '個人/');
  const auditedBefore = audited.length;
  const listed = await call('bob', kbApiPaths.docRevisions(handbook).slice(4));
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  assert.equal(audited.length, auditedBefore, 'S6p-172: the list has no text, so it is not an open');
  const items = kbRevisionList.parse(listed.json).items;
  assert.deepEqual(items.map((item) => [item.rev, item.origin, item.author_name, item.author_id]),
    [[2, 'sync', '林美華', null], [1, 'sync', '王小明', null]]);
  assert.ok(!JSON.stringify(listed.json).includes('@'), 'no e-mail in versions');
  assert.equal(kbDocDetail.parse((await call('bob', '/kb/docs/' + handbook)).json).rev, 2);
  assert.equal(kbDocDetail.parse((await call('bob', '/kb/docs/' + handbook)).json).editable, false, 'GitHub-canonical');
  const second = kbRevision.parse((await call('bob', kbApiPaths.docRevision(handbook, 2).slice(4))).json);
  assert.match(second.body, /假資料：第二版。/);
  assert.deepEqual(audited.at(-1), { tenantId, actorId: people.bob.id, action: 'kb.doc_opened', objectId: handbook,
    metadata: { data_level: 'internal', via: 'web', rev: 2 } });
  const first = kbRevision.parse((await call('bob', kbApiPaths.docRevision(handbook, 1).slice(4))).json);
  assert.doesNotMatch(first.body, /第二版/);
  assert.equal(first.path, '內部/手冊.md');
  for (const bad of ['3', '0', '-1', '1abc', '01']) {
    assert.equal((await call('bob', '/kb/docs/' + handbook + '/revisions/' + bad)).status, 404, bad);
  }
  assert.equal((await call('dave', '/kb/docs/' + handbook + '/revisions')).status, 404);
  assert.equal((await call('dave', '/kb/docs/' + handbook + '/revisions/1')).status, 404);
  assert.deepEqual(audited.at(-1), { tenantId, actorId: people.dave.id, action: 'access.denied', objectId: handbook,
    metadata: { kind: 'kb_doc', result: 'not_accessible' } });
  assert.equal((await call('bob', '/kb/docs/' + mine + '/revisions')).status, 200);
  assert.equal((await call('alice', '/kb/docs/' + mine + '/revisions')).status, 404);
  assert.equal((await call('alice', '/kb/docs/' + mine + '/revisions/1')).status, 404);
  assert.equal((await call('alice', '/kb/docs/kbd_nope/revisions')).status, 404);
  assert.equal((await call('bob', '/kb/docs/' + handbook + '/body', { body: '# 手冊\n\n不該寫進去', base_rev: 2 }, 'PUT')).status,
    403);
  assert.equal((await call('bob', '/kb/docs/' + handbook + '/restore', { rev: 1, base_rev: 2 })).status, 403);
});

void test('a document or version whose reading cannot be recorded is not given: 500 and no text', async () => {
  const handbook = await handbookId();
  const reads: [string, number | undefined][] = [['/kb/docs/' + handbook, undefined], ['/kb/docs/' + handbook + '/revisions/1', 1]];
  // The audit store refuses the reading record only; everything before it works.
  const refused: unknown[] = [];
  const brokenAudit = { record: (tx: Parameters<typeof audit.record>[0], input: AuditInput) => {
    if (input.action !== 'kb.doc_opened') return recordingAudit.record(tx, input);
    refused.push((input.metadata as { rev?: number }).rev);
    return Promise.reject(new Error('audit store down'));
  } };
  const broken = createApp(db, resolveSession, brokenAudit, {
    agentAccess: access, rateLimits: relaxed(), bridgeTokenPepper: 'test-pepper-' + run, kb,
  });
  const before = audited.length;
  for (const [path] of reads) {
    const response = await broken.request('/api' + path, { headers: { cookie: 'or_user=' + people.bob.id } });
    const body = await response.text();
    assert.equal(response.status, 500, path + ' ' + body);
    assert.equal(chatApiError.parse(JSON.parse(body)).error.code, 'INTERNAL');
    assert.ok(!body.includes('手冊'), path);
  }
  assert.deepEqual(refused, reads.map(([, rev]) => rev));
  assert.equal(audited.length, before, 'a failure is not recorded as a denial');
  // The same reads with a working audit store: the failures above were the record, not the document.
  for (const [path] of reads) {
    const { status, json } = await call('bob', path);
    assert.equal(status, 200, path);
    assert.ok(JSON.stringify(json).includes('手冊'), path);
  }
});

void test('a document one may not read and a missing one answer alike; readings share the read limit', async () => {
  const handbook = await handbookId();
  for (const rest of ['', '/revisions/1']) {
    const blocked = await call('dave', '/kb/docs/' + handbook + rest);
    assert.equal(blocked.status, 404);
    assert.deepEqual(blocked, await call('dave', '/kb/docs/kbd_missing' + rest), rest);
    const strict = createApp(db, resolveSession, recordingAudit, {
      agentAccess: access, rateLimits: { ...relaxed(), read: slidingWindowLimiter(1, 60_000) },
      bridgeTokenPepper: 'test-pepper-' + run, kb,
    });
    const read = async (who: Who) =>
      (await strict.request('/api/kb/docs/' + handbook + rest, { headers: { cookie: 'or_user=' + people[who].id } })).status;
    assert.equal(await read('bob'), 200, rest);
    assert.equal(await read('bob'), 429, rest);
    assert.equal(await read('dave'), 404, 'the limit is per person');
  }
});

void test('2.7 (9): a GitHub-canonical source takes no organize change from anyone, core included (D2)', async () => {
  // Before the import. Alice (core) and Bob (inner) read the handbook and could organize it in a Postgres-canonical source.
  const row = async () => (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string; path: string; rev: number;
    space_id: string; archived: boolean; trashed: boolean; canonical: string }>`select d.id, d.path, d.rev, d.space_id, d.archived,
      d.trashed_at is not null as trashed, s.canonical from kb_docs d
      join kb_sources s on s.tenant_id = d.tenant_id and s.id = d.source_id
    where d.tenant_id = ${tenantId} and d.source_id = ${sourceId} and d.path = '內部/手冊.md'`.execute(tx)).rows[0]));
  const before = await row();
  assert.equal(before.canonical, 'github');
  const publicSpace = (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`select id from kb_spaces
    where tenant_id = ${tenantId} and source_id = ${sourceId} and folder = '公開'`.execute(tx)).rows[0].id));
  const at = '/kb/docs/' + before.id;
  for (const who of ['alice', 'bob'] as const) {
    assert.equal((await call(who, at)).status, 200, who + ' reads it');
    const base_rev = before.rev;
    for (const [what, body] of [['archive', { archived: true, base_rev }], ['archive', { archived: false, base_rev }],
      ['trash', { base_rev }], ['move', { base_rev, space_id: publicSpace }],
      ['rename', { base_rev, path: '內部/新手冊.md' }]] as const) {
      const res = await call(who, at + '/' + what, body);
      assert.equal(res.status, 403, `${who} ${what} ${JSON.stringify(res.json)}`);
    }
    // It cannot be in the trash, so there is nothing to bring back; the permanent delete is refused before that check.
    assert.equal((await call(who, at + '/untrash', { base_rev })).status, 404, who);
    assert.equal((await call(who, at, undefined, 'DELETE')).status, 403, who);
    // The space takes nothing either, asked straight from the person's own SQL.
    assert.equal((await withSession(db, session(who), async (tx) => (await sql<{ ok: boolean }>`
      select br_kb_can_add(${tenantId}, ${publicSpace}, 'public') as ok`.execute(tx)).rows[0])).ok, false, who);
  }
  assert.deepEqual(await row(), before);
});

void test('a person cannot write versions or folders; the app role never rewrites a version and has no folders', async () => {
  await assert.rejects(withKb(db, session('alice'), (tx) => sql`insert into kb_folders (id, tenant_id, source_id, space_id, path)
    select 'kbf_' || substr(md5(random()::text), 1, 24), tenant_id, source_id, space_id, path || '/新'
    from kb_folders where source_id = ${sourceId} limit 1`.execute(tx)), /row-level security/);
  // UPDATE and DELETE under a policy that does not allow them touch no row (no error): history stays.
  const rewritten = await withKb(db, session('alice'), (tx) => sql`update kb_revisions set body = 'x'
    where tenant_id = ${tenantId} returning 1`.execute(tx));
  assert.equal(rewritten.rows.length, 0);
  const erased = await withKb(db, session('alice'), (tx) => sql`delete from kb_revisions
    where tenant_id = ${tenantId} returning 1`.execute(tx));
  assert.equal(erased.rows.length, 0);
  await assert.rejects(withSession(db, session('alice'), (tx) => sql`update kb_revisions set body = 'x'`.execute(tx)),
    /permission denied/);
  await assert.rejects(withSession(db, session('alice'), (tx) => sql`delete from kb_revisions`.execute(tx)),
    /permission denied/);
  await assert.rejects(withSession(db, session('alice'), (tx) => sql`select 1 from kb_folders`.execute(tx)),
    /permission denied/);
});

void test('an import missing a file or without Markdown changes nothing and is not final', async () => {
  const docCount = async () => withKbSync(db, tenantId, async (tx) => (await sql<{ n: number }>`select count(*)::int as n
    from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId}`.execute(tx)).rows[0].n);
  const before = { docs: await docCount(), versions: (await revisions('alice')).length };
  assert.ok(before.docs >= 5);
  const synced: string[] = [];
  const onSynced = kb.onSynced;
  kb.onSynced = (_tenant, id) => { synced.push(id); return Promise.resolve(); };
  const tryImport = async () => {
    assert.equal((await beat()).status, 200);
    assert.equal((await call('alice', '/kb/sources/' + sourceId + '/import', undefined, 'POST')).status, 202);
    await syncOnce();
    const now = await source();
    assert.equal(now.canonical, 'github', 'not final');
    assert.equal(now.imported_at, null);
    assert.equal(await docCount(), before.docs, 'no document deleted');
    assert.equal((await revisions('alice')).length, before.versions, 'no import version written');
    assert.equal(now.import_error, now.last_error);
    assert.deepEqual(synced, [], 'onSynced not called');
    return now.last_error;
  };
  // A file over 1 MiB: the Bridge skips it, and the service would have deleted it as gone from the repo.
  writeFileSync(join(vault, '內部', '手冊.md'), '---\nclassification: 內部\n---\n\n# 手冊\n\n' + '假'.repeat(400_000));
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'too large'], by('林美華', '2026-11-25T10:00:00+08:00'));
  assert.equal(await tryImport(), 'import_incomplete');
  git(['reset', '-q', '--hard', 'HEAD~1']);
  // A branch without any Markdown would have emptied the source.
  git(['rm', '-q', '-r', '.']);
  writeFileSync(join(vault, 'README.txt'), 'no markdown here');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'empty'], by('林美華', '2026-11-26T10:00:00+08:00'));
  assert.equal(await tryImport(), 'import_empty');
  git(['reset', '-q', '--hard', 'HEAD~1']);
  rmSync(join(vault, '內部', '手冊.md'));
  symlinkSync('../公開/公告.md', join(vault, '內部', '手冊.md'));
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'symlink'], by('林美華', '2026-11-27T10:00:00+08:00'));
  assert.equal(await tryImport(), 'import_incomplete');
  git(['reset', '-q', '--hard', 'HEAD~1']);
  assert.equal((await beat()).status, 200);
  assert.equal((await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST')).status, 202);
  await syncOnce();
  const later = await source();
  assert.equal(later.last_error, null);
  assert.equal(later.import_error, 'import_incomplete');
  assert.deepEqual(synced, [sourceId], 'an ordinary sync still calls onSynced');
  kb.onSynced = onSynced;
});

void test('import: core only, one at a time', async () => {
  const bob = await call('bob', '/kb/sources/' + sourceId + '/import', undefined, 'POST');
  assert.equal(bob.status, 403);
  // A file is deleted and another changed in the repo, with no sync in between: the import alone must catch both.
  git(['rm', '-q', '專案/舊檔.md']);
  writeFileSync(join(vault, '公開', '公告.md'), '---\nclassification: 公開\n---\n\n# 公司公告\n\n假資料：匯入前最後一版。');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'third'], by('陳大文', '2026-12-01T10:00:00+08:00'));
  assert.equal((await beat()).status, 200);
  const started = await call('alice', '/kb/sources/' + sourceId + '/import', undefined, 'POST');
  assert.equal(started.status, 202, JSON.stringify(started.json));
  assert.equal(kbSyncRun.parse(started.json).trigger, 'import');
  assert.equal((await call('alice', '/kb/sources/' + sourceId + '/import', undefined, 'POST')).status, 409);
  assert.equal((await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST')).status, 409);
});

void test('import: every file gets an import version with its own last author and time; Postgres is canonical', async () => {
  await syncOnce();
  const after = await source();
  const head = git(['rev-parse', 'HEAD']);
  assert.equal(after.canonical, 'postgres');
  assert.equal(after.import_error, null, 'S5k-02f ②: gone once an import finishes');
  assert.equal(after.imported_commit, head);
  assert.ok(after.imported_at);
  const project = await saveSpace((path, body, method) => call('alice', path, body, method), sourceId, {
    folder: '專案', kind: 'tenant', classification: 'secret',
  });
  assert.equal(project.status, 200, JSON.stringify(project.json));
  const rows = await revisions('alice');
  assert.ok(!rows.some((row) => row.path === '專案/舊檔.md'), 'a file gone from the repo is not imported');
  const imports = rows.filter((row) => row.origin === 'import');
  const paths = new Set(rows.map((row) => row.path));
  assert.equal(imports.length, paths.size, 'one import version per document');
  const by = new Map(imports.map((row) => [row.path, row]));
  assert.equal(by.get('公開/公告.md')?.author_name, '陳大文');
  assert.equal(by.get('公開/公告.md')?.authored_at.toISOString(), '2026-12-01T02:00:00.000Z');
  assert.equal(by.get('內部/手冊.md')?.author_name, '林美華');
  assert.equal(by.get('內部/手冊.md')?.rev, 3);
  assert.equal(by.get('專案/路線圖.md')?.author_name, '王小明');
  for (const row of imports) assert.equal(row.commit, head);
  const docRev = await withKb(db, session('alice'), async (tx) => (await sql<{ path: string; rev: number }>`
    select path, rev from kb_docs where source_id = ${sourceId}`.execute(tx)).rows);
  for (const doc of docRev) assert.equal(doc.rev, Math.max(...rows.filter((row) => row.path === doc.path).map((row) => row.rev)));
});

void test('after the import: no more syncs from any path, and the repo stays as it was configured', async () => {
  assert.equal((await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST')).status, 409);
  assert.equal((await call('alice', '/kb/sources/' + sourceId + '/import', undefined, 'POST')).status, 409);
  // The service says so itself, before the database trigger below would refuse the run (both answer 409 on the API).
  const record = () => assert.fail('an imported source adds no sync request or audit');
  assert.equal(await kb.triggerSync(session('alice'), sourceId, 'manual', record), 'imported');
  assert.equal(await kb.triggerSync(session('alice'), sourceId, 'import', record), 'imported');
  assert.equal((await call('alice', '/kb/sources/' + sourceId, { repo: 'belltech/other-' + run }, 'PATCH')).status, 409);
  assert.equal((await call('alice', '/kb/sources/' + sourceId, { name: '改名 ' + run }, 'PATCH')).status, 200);
  // The database refuses a run for it even when the API is bypassed.
  await assert.rejects(withKbSync(db, tenantId, (tx) => sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status)
    values (${'kbr_s5k02' + run}, ${tenantId}, ${sourceId}, 'manual', 'queued')`.execute(tx)), /is imported/);
  // The sweep never schedules it, however long ago it synced.
  await withKbSync(db, tenantId, (tx) => sql`update kb_sources set last_synced_at = now() - interval '2 days'
    where id = ${sourceId}`.execute(tx));
  assert.equal((await beat()).status, 200);
  await kb.sweep();
  const unfinished = await withKbSync(db, tenantId, async (tx) => (await sql`select 1 from kb_sync_runs
    where source_id = ${sourceId} and status in ('queued', 'waiting_bridge', 'running')`.execute(tx)).rows.length);
  assert.equal(unfinished, 0);
  // A later repo change is not picked up.
  writeFileSync(join(vault, '公開', '公告.md'), '---\nclassification: 公開\n---\n\n# 公司公告\n\n假資料：匯入後在 GitHub 改的，不該進來。');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'after import'], by('陳大文', '2026-12-05T10:00:00+08:00'));
  await syncOnce();
  assert.ok(!(await revisions('alice')).some((row) => row.authored_at.toISOString() === '2026-12-05T02:00:00.000Z'));
});

void test('after the import a reader with at least the outer tier edits; versions and a restore stay', async () => {
  const tree = async (who: Who) => kbTree.parse((await call(who, '/kb/tree?source_id=' + sourceId)).json);
  const docOf = async (who: Who, path: string) => {
    const found = (await tree(who)).items.flatMap((item) => item.docs).find((doc) => doc.path === path);
    assert.ok(found, who + ' ' + path);
    return found.id;
  };
  const detail = async (who: Who, id: string) => kbDocDetail.parse((await call(who, '/kb/docs/' + id)).json);
  const put = (who: Who, id: string, body: string, baseRev: number) =>
    call(who, '/kb/docs/' + id + '/body', { body, base_rev: baseRev }, 'PUT');
  const handbook = await docOf('bob', '內部/手冊.md');
  const roadmap = await docOf('alice', '專案/路線圖.md');
  assert.equal((await detail('bob', handbook)).rev, 3);
  assert.equal((await detail('bob', handbook)).editable, true);
  const text = '# 手冊\n\n假資料：第四版，見 [[路線圖]]。';
  const saved = await put('bob', handbook, text, 3);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual(kbDocSaved.parse(saved.json), { rev: 4, changed: true });
  // Someone who started from version 3 gets a conflict; nothing is written.
  const stale = await put('alice', handbook, '# 手冊\n\n假資料：蓋掉別人', 3);
  assert.equal(stale.status, 409);
  const now = await detail('alice', handbook);
  assert.equal(now.body, text);
  assert.equal(now.rev, 4);
  assert.equal(now.data_level, 'internal', 'the level comes from the frontmatter, which the editor does not touch');
  assert.equal(now.links.find((link) => link.raw === '路線圖')?.doc_id, roadmap);
  // The same text again: no new version.
  assert.deepEqual(kbDocSaved.parse((await put('bob', handbook, text, 4)).json), { rev: 4, changed: false });
  // A body that starts with its own '---' block is kept whole and changes no level.
  const ruled = '---\nclassification: 公開\n---\n\n假資料：這三行是正文。';
  assert.deepEqual(kbDocSaved.parse((await put('alice', handbook, ruled, 4)).json), { rev: 5, changed: true });
  assert.equal((await detail('bob', handbook)).body, ruled);
  assert.equal((await detail('bob', handbook)).data_level, 'internal');
  assert.equal((await call('dave', '/kb/docs/' + handbook)).status, 404);
  // Restore: a new version with the old text; every version stays.
  const restored = await call('bob', '/kb/docs/' + handbook + '/restore', { rev: 2, base_rev: 5 });
  assert.deepEqual(kbDocSaved.parse(restored.json), { rev: 6, changed: true });
  const listed = kbRevisionList.parse((await call('bob', '/kb/docs/' + handbook + '/revisions')).json).items;
  assert.deepEqual(listed.map((item) => [item.rev, item.origin]),
    [[6, 'restore'], [5, 'edit'], [4, 'edit'], [3, 'import'], [2, 'sync'], [1, 'sync']]);
  assert.deepEqual(listed.slice(0, 3).map((item) => [item.author_id, item.author_name, item.commit]),
    [[people.bob.id, null, null], [people.alice.id, null, null], [people.bob.id, null, null]]);
  const second = kbRevision.parse((await call('bob', '/kb/docs/' + handbook + '/revisions/2')).json);
  assert.equal((await detail('bob', handbook)).body, second.body);
  assert.equal((await call('bob', '/kb/docs/' + handbook + '/restore', { rev: 99, base_rev: 6 })).status, 404);
  assert.equal((await call('bob', '/kb/docs/' + handbook + '/restore', { rev: 1, base_rev: 5 })).status, 409);
  assert.equal((await call('bob', '/kb/docs/' + handbook + '/body', { body: 'x' }, 'PUT')).status, 400);
  assert.equal((await call('bob', '/kb/docs/' + handbook + '/body', { body: 'x', base_rev: 6, title: 'y' }, 'PUT')).status, 400);
  const notice = await docOf('dave', '公開/公告.md');
  const noticeRev = (await detail('dave', notice)).rev ?? 0;
  assert.equal((await detail('dave', notice)).editable, false);
  assert.equal((await detail('bob', notice)).editable, true);
  assert.equal((await put('dave', notice, '# 公告\n\n訪客改的', noticeRev)).status, 403);
  assert.equal((await put('dave', handbook, '# 手冊\n\n訪客改的', 6)).status, 404);
  const mine = (await tree('bob')).items.find((item) => item.space === '個人')?.docs[0];
  assert.ok(mine);
  const mineRev = (await detail('bob', mine.id)).rev ?? 0;
  assert.equal((await put('alice', mine.id, '# 核心圈改別人的個人文件', mineRev)).status, 404);
  assert.equal((await call('alice', '/kb/docs/' + mine.id + '/restore', { rev: 1, base_rev: mineRev })).status, 404);
  assert.equal((await put('bob', mine.id, '# 我的筆記\n\n假資料：自己改。', mineRev)).status, 200);
  const lowered = await docOf('dave', '公開/轉公開.md');
  const loweredRev = (await detail('dave', lowered)).rev ?? 0;
  assert.equal((await call('bob', '/kb/docs/' + lowered + '/restore', { rev: 1, base_rev: loweredRev })).status, 404);
  assert.equal((await call('alice', '/kb/docs/' + lowered + '/restore', { rev: 1, base_rev: loweredRev })).status, 403);
  assert.doesNotMatch((await detail('dave', lowered)).body, /極機密/);
  // A person still cannot write versions directly; history is never deleted (UPDATE/DELETE touch no row).
  const deleted = await withKb(db, session('bob'), async (tx) => (await sql`delete from kb_revisions
    where doc_id = ${handbook}`.execute(tx)).numAffectedRows);
  assert.equal(deleted, 0n);
  // Audit: who and which version, never the text.
  const edits = audited.filter((entry) => entry.action === 'kb.doc_edited' || entry.action === 'kb.doc_restored');
  assert.deepEqual(edits.map((entry) => [entry.action, entry.actorId, entry.objectId, entry.metadata]), [
    ['kb.doc_edited', people.bob.id, handbook, { rev: 4 }],
    ['kb.doc_edited', people.alice.id, handbook, { rev: 5 }],
    ['kb.doc_restored', people.bob.id, handbook, { rev: 6, from_rev: 2 }],
    ['kb.doc_edited', people.bob.id, mine.id, { rev: mineRev + 1 }],
  ]);
  assert.ok(!JSON.stringify(edits).includes('假資料'));
});

const kbDoc = async (path: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string; rev: number;
  space_id: string }>`select id, rev, space_id from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId}
  and path = ${path}`.execute(tx)).rows[0]));
const kbSpace = async (folder: string) => withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`
  select id from kb_spaces where tenant_id = ${tenantId} and source_id = ${sourceId} and folder = ${folder}`.execute(tx))
  .rows[0].id);
const listed = async (who: Who, id: string) =>
  kbRevisionList.parse((await call(who, '/kb/docs/' + id + '/revisions')).json).items.map((item) => item.rev);

void test('a version keeps its space; after a move only readers of that space read what it said there', async () => {
  const moved = await kbDoc('內部/搬家.md');
  const inner = await kbSpace('內部');
  const open = await kbSpace('公開');
  assert.equal(moved.rev, 2, 'its sync and import versions, both written in 內部');
  assert.equal((await call('dave', '/kb/docs/' + moved.id)).status, 404, 'a guest does not reach 內部');
  // No screen moves a document yet (a rename across folders makes a new document); this is what a move writes: the
  // document's space and the level that follows from it. Then Alice writes the first version in the new space.
  await withKbSync(db, tenantId, (tx) => sql`update kb_docs set space_id = ${open}, data_level = 'public'
    where tenant_id = ${tenantId} and id = ${moved.id}`.execute(tx));
  await kb.pushSettings(tenantId, [{ type: 'kb_doc', id: moved.id }]);
  const saved = await call('alice', '/kb/docs/' + moved.id + '/body',
    { body: '# 搬家\n\n假資料：搬到公開空間後寫的第三版。', base_rev: 2 }, 'PUT');
  assert.deepEqual(kbDocSaved.parse(saved.json), { rev: 3, changed: true });
  // The database records each version's space at insert time.
  const spaces = await withKbSync(db, tenantId, async (tx) => (await sql<{ rev: number; space_id: string }>`
    select rev, space_id from kb_revisions where tenant_id = ${tenantId} and doc_id = ${moved.id} order by rev`
    .execute(tx)).rows);
  assert.deepEqual(spaces.map((row) => [row.rev, row.space_id]), [[1, inner], [2, inner], [3, open]]);
  // 1. Dave (guest) is not a reader of 內部: the versions written there are neither listed nor readable, in the API or
  // in the database (both roles), although every version declared 公開.
  assert.deepEqual(await listed('dave', moved.id), [3]);
  for (const rev of [1, 2]) assert.equal((await call('dave', '/kb/docs/' + moved.id + '/revisions/' + String(rev))).status, 404);
  for (const asRole of [withKb, withSession]) {
    const revs = await asRole(db, session('dave'), async (tx) => (await sql<{ rev: number }>`select rev from kb_revisions
      where tenant_id = ${tenantId} and doc_id = ${moved.id} order by rev`.execute(tx)).rows.map((row) => row.rev));
    assert.deepEqual(revs, [3]);
  }
  // 2. Bob reads 內部: he still reads what it said there.
  assert.deepEqual(await listed('bob', moved.id), [3, 2, 1]);
  assert.match(kbRevision.parse((await call('bob', '/kb/docs/' + moved.id + '/revisions/1')).json).body, /在內部空間時寫的第一版/);
  assert.match(kbRevision.parse((await call('dave', '/kb/docs/' + moved.id + '/revisions/3')).json).body, /搬到公開空間後/);
  assert.match(kbDocDetail.parse((await call('dave', '/kb/docs/' + moved.id)).json).body, /搬到公開空間後/);
  // Text written in 內部 is not brought back into 公開 by a restore, even by someone who reads it.
  assert.equal((await call('bob', '/kb/docs/' + moved.id + '/restore', { rev: 1, base_rev: 3 })).status, 403);
  assert.doesNotMatch(kbDocDetail.parse((await call('dave', '/kb/docs/' + moved.id)).json).body, /內部空間/);
  // A version whose space is gone is read by no one, not even core.
  await withKbSync(db, tenantId, (tx) => sql`update kb_revisions set space_id = ${'kbsp_gone_' + run}
    where tenant_id = ${tenantId} and doc_id = ${moved.id} and rev = 1`.execute(tx));
  assert.deepEqual(await listed('alice', moved.id), [3, 2]);
  assert.equal((await call('alice', '/kb/docs/' + moved.id + '/revisions/1')).status, 404);
});

void test('a save keeps the title unless the first heading changed; a restore brings back its title', async () => {
  const doc = await kbDoc('內部/有標題.md');
  const detail = async () => kbDocDetail.parse((await call('bob', '/kb/docs/' + doc.id)).json);
  const put = async (body: string, baseRev: number) =>
    kbDocSaved.parse((await call('bob', '/kb/docs/' + doc.id + '/body', { body, base_rev: baseRev }, 'PUT')).json);
  const first = await detail();
  assert.equal(first.title, '年度計畫');
  assert.equal(first.rev, 2);
  // The same text: no version, and the title from the frontmatter stays (it used to become the heading).
  assert.deepEqual(await put(first.body, 2), { rev: 2, changed: false });
  assert.equal((await detail()).title, '年度計畫');
  // Another paragraph under the same heading: the title stays.
  assert.deepEqual(await put('# 草稿\n\n假資料：改了內文。', 2), { rev: 3, changed: true });
  assert.equal((await detail()).title, '年度計畫');
  // A new first heading is a new title; a text without a heading keeps it (never the file name).
  assert.deepEqual(await put('# 定稿\n\n假資料：改了大標題。', 3), { rev: 4, changed: true });
  assert.equal((await detail()).title, '定稿');
  assert.deepEqual(await put('假資料：沒有大標題。', 4), { rev: 5, changed: true });
  assert.equal((await detail()).title, '定稿');
  // A restore brings back that version's title with its text.
  const restored = await call('bob', '/kb/docs/' + doc.id + '/restore', { rev: 2, base_rev: 5 });
  assert.deepEqual(kbDocSaved.parse(restored.json), { rev: 6, changed: true });
  const now = await detail();
  assert.equal(now.title, '年度計畫');
  assert.match(now.body, /標題寫在 frontmatter/);
});

void test('a save takes a document as large as an imported file (1 MiB of UTF-8), and no more', async () => {
  const doc = await kbDoc('內部/有標題.md');
  const put = (body: string) => call('bob', '/kb/docs/' + doc.id + '/body', { body, base_rev: doc.rev }, 'PUT');
  // 349,000 Chinese characters: 1,047,010 bytes of UTF-8, far over the 128 KiB every other request may have.
  const big = '# 定稿\n\n' + '假'.repeat(349_000);
  const saved = await put(big);
  assert.equal(saved.status, 200, JSON.stringify(saved.json).slice(0, 200));
  assert.deepEqual(kbDocSaved.parse(saved.json), { rev: doc.rev + 1, changed: true });
  assert.equal(kbDocDetail.parse((await call('bob', '/kb/docs/' + doc.id)).json).body.length, big.length);
  // One byte over the import's limit: refused as a bad request, nothing written.
  const over = await call('bob', '/kb/docs/' + doc.id + '/body', { body: '假'.repeat(349_525) + 'ab', base_rev: doc.rev + 1 }, 'PUT');
  assert.equal(over.status, 400);
  assert.equal((await kbDoc('內部/有標題.md')).rev, doc.rev + 1);
  // Every other route keeps 128 KiB. Asked without a socket: the server cuts the connection 500 ms after it refuses a
  // body it did not read (@hono/node-server), which broke a later test's request on the same connection.
  const body = JSON.stringify({ rev: 1, base_rev: doc.rev + 1, pad: 'x'.repeat(200_000) });
  const restore = await app.request('/api/kb/docs/' + doc.id + '/restore', {
    method: 'POST', body,
    headers: { cookie: 'or_user=' + people.bob.id, 'content-type': 'application/json', 'content-length': String(body.length) },
  });
  assert.equal(restore.status, 413);
});

void test('a link the reader cannot follow looks exactly like a broken link; a missed rebuild is made on read', async () => {
  const doc = async (path: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string; rev: number;
    links_rev: number }>`select id, rev, links_rev from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId}
    and path = ${path}`.execute(tx)).rows[0]));
  const handbook = await doc('內部/手冊.md');
  const roadmap = await doc('專案/路線圖.md');
  const links = async (who: Who) => {
    const response = await call(who, '/kb/docs/' + handbook.id);
    assert.equal(response.status, 200);
    return (response.json as { links: Record<string, unknown>[] }).links;
  };
  const saved = await call('bob', '/kb/docs/' + handbook.id + '/body',
    { body: '# 手冊\n\n假資料：見 [[路線圖]] 和 [[沒有這份]]。', base_rev: handbook.rev }, 'PUT');
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  // Bob (inner) cannot read 專案/路線圖: his link to it carries the same fields and values as one to no document.
  const [hidden, broken] = await links('bob');
  assert.equal(hidden.raw, '路線圖');
  assert.equal(broken.raw, '沒有這份');
  const withoutRaw = (link: Record<string, unknown>) => Object.fromEntries(Object.entries(link).filter(([key]) => key !== 'raw'));
  const hiddenRest = withoutRaw(hidden);
  const brokenRest = withoutRaw(broken);
  assert.deepEqual(Object.keys(hidden).sort(), Object.keys(broken).sort());
  assert.deepEqual(hiddenRest, brokenRest);
  assert.deepEqual(hiddenRest, { doc_id: null, anchor: null }); // kbDocDetail.parse drops data_level
  assert.equal((await links('alice'))[0].doc_id, roadmap.id, 'core reads the target, so the same link resolves');
  await withKbSync(db, tenantId, async (tx) => {
    await sql`delete from kb_links where tenant_id = ${tenantId} and from_doc_id = ${handbook.id}`.execute(tx);
    await sql`update kb_docs set links_rev = rev - 1 where tenant_id = ${tenantId} and id = ${handbook.id}`.execute(tx);
  });
  assert.deepEqual((await links('alice')).map((link) => [link.raw, link.doc_id]), [['路線圖', roadmap.id], ['沒有這份', null]]);
  const after = await doc('內部/手冊.md');
  assert.equal(after.links_rev, after.rev);
});

void test('a save runs as the person: only text columns, own name on the version, own company, own rights', async () => {
  const doc = async (path: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string; rev: number }>`
    select id, rev from kb_docs where tenant_id = ${tenantId} and path = ${path}`.execute(tx)).rows[0]));
  const handbook = await doc('內部/手冊.md');
  const notice = await doc('公開/公告.md');
  const asApp = <T>(who: DbSession, run: Parameters<typeof withSession<T>>[2]) => withSession(db, who, run);
  for (const column of ['declared_level', 'source_id', 'share', 'unresolved_share', 'commit']) {
    await assert.rejects(asApp(session('bob'), (tx) => sql`update kb_docs set ${sql.ref(column)} = ${sql.ref(column)}
      where id = ${handbook.id}`.execute(tx)), /permission denied/, column);
  }
  const touched = await asApp(session('bob'), async (tx) => (await sql`update kb_docs set title = title
    where id = ${handbook.id} returning 1`.execute(tx)).rows.length);
  assert.equal(touched, 1);
  // A guest reads the notice but changes no row of it; someone of another company reaches nothing.
  const guest = await asApp(session('dave'), async (tx) => (await sql`update kb_docs set title = 'x'
    where id = ${notice.id} returning 1`.execute(tx)).rows.length);
  assert.equal(guest, 0);
  const outsider: DbSession = { tenantId: 'tnt_s5k03x_' + run, userId: people.bob.id };
  const far = await asApp(outsider, async (tx) => (await sql`update kb_docs set title = 'x'
    where tenant_id = ${tenantId} returning 1`.execute(tx)).rows.length);
  assert.equal(far, 0);
  assert.equal(await asApp(outsider, async (tx) => (await sql<{ n: number }>`select count(*)::int as n from kb_revisions
    where tenant_id = ${tenantId}`.execute(tx)).rows[0].n), 0);
  // A version always carries the person who saved it, as an edit or a restore, never a git author or commit.
  const version = (who: Who, author: string, extra: { origin?: string; name?: string | null; tenant?: string } = {}) =>
    asApp(session(who), (tx) => sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id,
      author_name, authored_at) values (${extra.tenant ?? tenantId}, ${handbook.id}, 900, '內部/手冊.md', 'x', 'x',
      ${extra.origin ?? 'edit'}, ${author}, ${extra.name ?? null}, now())`.execute(tx));
  await assert.rejects(version('bob', people.alice.id), /row-level security/);
  await assert.rejects(version('bob', people.bob.id, { origin: 'import' }), /row-level security/);
  await assert.rejects(version('bob', people.bob.id, { name: 'Alice' }), /row-level security/);
  await assert.rejects(version('dave', people.dave.id), /row-level security/);
  await assert.rejects(version('bob', people.bob.id, { tenant: 'tnt_s5k03x_' + run }), /row-level security/);
});

void test('(098): an organize change runs as the person; the trigger holds each change to its own rule', async () => {
  const doc = async (path: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{
    id: string; space_id: string; data_level: string; archived: boolean; trashed_at: Date | null; trashed_by: string | null;
  }>`select id, space_id, data_level, archived, trashed_at, trashed_by from kb_docs where tenant_id = ${tenantId}
      and path = ${path}`.execute(tx)).rows.at(0)));
  const spaceOf = async (folder: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`
    select id from kb_spaces where tenant_id = ${tenantId} and source_id = ${sourceId} and folder = ${folder}`.execute(tx)).rows[0].id));
  const asApp = <T>(who: Who, op: Parameters<typeof withSession<T>>[2]) => withSession(db, session(who), op);
  const update = (who: Who, id: string, set: RawBuilder<unknown>) => asApp(who, async (tx) =>
    (await sql`update kb_docs set ${set} where id = ${id} returning 1`.execute(tx)).rows.length);
  const handbook = await doc('內部/手冊.md');
  assert.ok(handbook);
  assert.equal(handbook.data_level, 'internal');
  const [publicSpace, internalSpace, bobSpace] = [await spaceOf('公開'), await spaceOf('內部'), await spaceOf('個人')];

  // The level is the sync's rule, max(declared, space floor): nobody types one in, up or down.
  for (const level of ['secret', 'public']) {
    await assert.rejects(update('bob', handbook.id, sql`data_level = ${level}`), /max\(declared, space classification\)/, level);
  }
  // The path's first folder is the space's folder, both ways.
  await assert.rejects(update('bob', handbook.id, sql`path = '公開/手冊.md'`), /first folder/);
  await assert.rejects(update('bob', handbook.id, sql`space_id = ${publicSpace}`), /first folder/);
  // A move into a space the mover may add to: internal stays internal under the public floor.
  assert.equal(await update('bob', handbook.id, sql`space_id = ${publicSpace}, path = '公開/手冊.md'`), 1);
  assert.equal((await doc('公開/手冊.md'))?.space_id, publicSpace);
  assert.equal(await update('bob', handbook.id, sql`space_id = ${internalSpace}, path = '內部/手冊.md'`), 1);
  await assert.rejects(update('alice', handbook.id, sql`space_id = ${bobSpace}, path = '個人/手冊.md'`), /cannot add/);
  await assert.rejects(update('bob', handbook.id, sql`space_id = ${bobSpace}, path = '個人/手冊.md'`),
    /does not move into a personal space/);
  assert.equal((await doc('內部/手冊.md'))?.space_id, internalSpace);
  // In Bob's personal space, core does not even reach a row (br_kb_can_read says no): nothing changes.
  const own = (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`select id from kb_docs
    where tenant_id = ${tenantId} and space_id = ${bobSpace} order by id limit 1`.execute(tx)).rows.at(0)))?.id;
  assert.ok(own, 'Bob has a personal document');
  assert.equal(await update('alice', own, sql`archived = true`), 0);
  // A guest reads the notice but organizes nothing.
  const notice = await doc('公開/公告.md');
  assert.ok(notice);
  assert.equal(await update('dave', notice.id, sql`archived = true`), 0);

  // Archived: no text edit, no move, no trash; only leaving the archive.
  assert.equal(await update('bob', handbook.id, sql`archived = true`), 1);
  await assert.rejects(update('bob', handbook.id, sql`title = 'x'`), /edit right/);
  await assert.rejects(update('bob', handbook.id, sql`space_id = ${publicSpace}, path = '公開/手冊.md'`), /edit right/);
  await assert.rejects(update('bob', handbook.id, sql`trashed_at = now()`), /edit right/);
  assert.equal(await update('bob', handbook.id, sql`archived = false`), 1);

  // Trash: signed by the caller and timed by the database, whatever was sent (kb_edit_app's WITH CHECK passes the
  // same row, so the policy's trashed_by check alone would not hold); leaving it clears who trashed it.
  assert.equal(await update('bob', handbook.id,
    sql`trashed_at = '2000-01-01T00:00:00Z'::timestamptz, trashed_by = ${people.alice.id}`), 1);
  const trashed = await doc('內部/手冊.md');
  assert.equal(trashed?.trashed_by, people.bob.id);
  assert.ok(trashed.trashed_at && trashed.trashed_at.getFullYear() >= 2026, 'the database sets the trash time');
  await assert.rejects(update('bob', handbook.id, sql`title = 'x'`), /edit right/);
  // A version of leaving the trash needs the manage right only; a move version needs the edit right.
  const version = (origin: string) => asApp('bob', (tx) => sql`insert into kb_revisions (tenant_id, doc_id, rev, path,
    title, body, origin, author_id, authored_at) values (${tenantId}, ${handbook.id}, 950, '內部/手冊.md', 'x', 'x',
    ${origin}, ${people.bob.id}, now())`.execute(tx));
  await assert.rejects(version('move'), /row-level security/);
  assert.equal(await update('bob', handbook.id, sql`trashed_at = null`), 1);
  const back = await doc('內部/手冊.md');
  assert.equal(back?.trashed_at, null);
  assert.equal(back.trashed_by, null);

  const cap = (level: string | null) => withKbSync(db, tenantId, (tx) => sql`update kb_spaces set max_level = ${level}
    where tenant_id = ${tenantId} and id = any(${[internalSpace, publicSpace]}::text[])`.execute(tx));
  await cap('public');
  try {
    assert.equal(await update('bob', handbook.id, sql`archived = true`), 1);
    assert.equal(await update('bob', handbook.id, sql`archived = false`), 1);
    assert.equal(await update('bob', handbook.id, sql`trashed_at = now()`), 1);
    assert.equal(await update('bob', handbook.id, sql`trashed_at = null`), 1);
    assert.equal(await update('bob', handbook.id, sql`path = '內部/手冊-改.md'`), 1);
    assert.equal(await update('bob', handbook.id, sql`path = '內部/手冊.md'`), 1);
    await assert.rejects(update('bob', handbook.id, sql`space_id = ${publicSpace}, path = '公開/手冊.md'`), /cannot add/);
    // In place still needs the manage right: the guest reaches no row, core gets nothing in Bob's space.
    assert.equal(await update('dave', notice.id, sql`archived = true`), 0);
    assert.equal(await update('alice', own, sql`archived = true`), 0);
  } finally {
    await cap(null);
  }
  assert.deepEqual(await doc('內部/手冊.md').then((row) => [row?.space_id, row?.archived, row?.trashed_at]),
    [internalSpace, false, null]);
});

void test('2.5/2.6: archive and trash through the API; a trashed document is gone but for the trash list', async () => {
  const tree = async (who: Who) => kbTree.parse((await call(who, '/kb/tree?source_id=' + sourceId)).json);
  const listed = async (who: Who) => (await tree(who)).items.flatMap((item) => item.docs);
  const detail = async (who: Who, id: string) => kbDocDetail.parse((await call(who, '/kb/docs/' + id)).json);
  const act = (who: Who, id: string, what: 'archive' | 'trash' | 'untrash', body: object) =>
    call(who, '/kb/docs/' + id + '/' + what, body);
  const trashList = async (who: Who) => kbTrashList.parse((await call(who, '/kb/trash?source_id=' + sourceId)).json).items;
  const handbook = (await listed('bob')).find((doc) => doc.path === '內部/手冊.md')?.id;
  const notice = (await listed('dave')).find((doc) => doc.path === '公開/公告.md')?.id;
  const mine = (await tree('bob')).items.find((item) => item.space === '個人')?.docs[0]?.id;
  assert.ok(handbook && notice && mine);
  const rev = async (who: Who, id: string) => (await detail(who, id)).rev ?? 0;
  const start = await rev('bob', handbook);
  const auditedBefore = audited.length;

  // Archive needs the edit right: a guest who reads the notice gets 403; one who cannot read the handbook gets 404.
  assert.equal((await act('dave', notice, 'archive', { archived: true, base_rev: await rev('dave', notice) })).status, 403);
  assert.equal((await act('dave', handbook, 'archive', { archived: true, base_rev: start })).status, 404);
  assert.equal((await act('bob', handbook, 'archive', { archived: true, base_rev: start - 1 })).status, 409);
  assert.equal((await act('bob', handbook, 'archive', { archived: 'yes', base_rev: start })).status, 400);
  const archived = await act('bob', handbook, 'archive', { archived: true, base_rev: start });
  assert.equal(archived.status, 200, JSON.stringify(archived.json));
  assert.deepEqual(kbDocSaved.parse(archived.json), { rev: start + 1, changed: true });
  // Archived: still opens (marked), gone from the tree; no text edit and no trash (the edit right needs it unarchived).
  assert.equal((await detail('alice', handbook)).archived, true);
  assert.ok(!(await listed('alice')).some((doc) => doc.id === handbook));
  assert.equal((await call('bob', '/kb/docs/' + handbook + '/body', { body: '# x', base_rev: start + 1 }, 'PUT')).status, 403);
  assert.equal((await act('bob', handbook, 'trash', { base_rev: start + 1 })).status, 403);
  // Leaving the archive needs the manage right only.
  assert.deepEqual(kbDocSaved.parse((await act('alice', handbook, 'archive', { archived: false, base_rev: start + 1 })).json),
    { rev: start + 2, changed: true });
  assert.deepEqual(kbDocSaved.parse((await act('bob', handbook, 'archive', { archived: false, base_rev: start + 2 })).json),
    { rev: start + 2, changed: false });

  // Trash: opens as 404 for everyone, even the one who trashed it; gone from the tree, search and versions.
  assert.deepEqual(kbDocSaved.parse((await act('bob', handbook, 'trash', { base_rev: start + 2 })).json),
    { rev: start + 3, changed: true });
  for (const who of ['alice', 'bob'] as const) {
    assert.equal((await call(who, '/kb/docs/' + handbook)).status, 404, who);
    assert.equal((await call(who, '/kb/docs/' + handbook + '/revisions')).status, 404, who);
    assert.ok(!(await listed(who)).some((doc) => doc.id === handbook), who);
    assert.ok(!JSON.stringify((await call(who, '/kb/search?q=' + encodeURIComponent('手冊'))).json).includes(handbook), who);
  }
  assert.equal((await act('bob', handbook, 'trash', { base_rev: start + 3 })).status, 404);
  assert.equal((await act('bob', handbook, 'archive', { archived: true, base_rev: start + 3 })).status, 404);
  assert.equal((await call('bob', '/kb/docs/' + handbook + '/body', { body: '# x', base_rev: start + 3 }, 'PUT')).status, 404);
  // The trash list: those who may manage it (Bob, core Alice) see who trashed it and when; a guest sees nothing.
  for (const who of ['alice', 'bob'] as const) {
    const entries = await trashList(who);
    const item: KbTrashItem | undefined = entries.find((entry) => entry.id === handbook);
    assert.ok(item, who);
    assert.equal(item.trashed_by, people.bob.id);
    assert.equal(item.rev, start + 3);
  }
  assert.deepEqual(await trashList('dave'), []);
  assert.equal((await call('bob', '/kb/trash?source_id=nope')).status, 400);
  // Untrash: the manage right; anyone else gets 404, as for a document that does not exist.
  assert.equal((await act('dave', handbook, 'untrash', { base_rev: start + 3 })).status, 404);
  assert.equal((await act('bob', handbook, 'untrash', { base_rev: start + 2 })).status, 409);
  assert.deepEqual(kbDocSaved.parse((await act('bob', handbook, 'untrash', { base_rev: start + 3 })).json),
    { rev: start + 4, changed: true });
  assert.equal((await detail('alice', handbook)).rev, start + 4);
  assert.ok(!(await trashList('bob')).some((entry) => entry.id === handbook));
  assert.equal((await act('bob', handbook, 'untrash', { base_rev: start + 4 })).status, 404);

  const mineRev = await rev('bob', mine);
  assert.equal((await act('alice', mine, 'archive', { archived: true, base_rev: mineRev })).status, 404);
  assert.equal((await act('alice', mine, 'trash', { base_rev: mineRev })).status, 404);
  assert.equal((await act('bob', mine, 'trash', { base_rev: mineRev })).status, 200);
  assert.ok(!(await trashList('alice')).some((entry) => entry.id === mine));
  assert.ok((await trashList('bob')).some((entry) => entry.id === mine));
  assert.equal((await act('alice', mine, 'untrash', { base_rev: mineRev + 1 })).status, 404);
  assert.equal((await act('bob', mine, 'untrash', { base_rev: mineRev + 1 })).status, 200);

  // Each change is a version signed by its author, in its space; the audit has ids and states, never text.
  const versions = kbRevisionList.parse((await call('bob', '/kb/docs/' + handbook + '/revisions')).json).items;
  assert.deepEqual(versions.slice(0, 4).map((item) => [item.rev, item.origin, item.author_id]), [
    [start + 4, 'untrash', people.bob.id], [start + 3, 'trash', people.bob.id],
    [start + 2, 'unarchive', people.alice.id], [start + 1, 'archive', people.bob.id],
  ]);
  const sameSpace = await withKbSync(db, tenantId, async (tx) => (await sql<{ same: boolean }>`
    select r.space_id = d.space_id as same from kb_revisions r join kb_docs d on d.tenant_id = r.tenant_id
      and d.id = r.doc_id where r.tenant_id = ${tenantId} and r.doc_id = ${handbook} and r.rev > ${start}`
    .execute(tx)).rows.map((row) => row.same));
  assert.deepEqual(sameSpace, [true, true, true, true]);
  const changes = audited.slice(auditedBefore)
    .filter((entry) => entry.action.startsWith('kb.doc_') && entry.action !== 'kb.doc_opened');
  assert.deepEqual(changes.map((entry) => [entry.action, entry.actorId, entry.objectId, entry.metadata]), [
    ['kb.doc_archived', people.bob.id, handbook, { rev: start + 1, archived: true }],
    ['kb.doc_archived', people.alice.id, handbook, { rev: start + 2, archived: false }],
    ['kb.doc_trashed', people.bob.id, handbook, { rev: start + 3 }],
    ['kb.doc_untrashed', people.bob.id, handbook, { rev: start + 4 }],
    ['kb.doc_trashed', people.bob.id, mine, { rev: mineRev + 1 }],
    ['kb.doc_untrashed', people.bob.id, mine, { rev: mineRev + 2 }],
  ]);
});

void test('2.2: a move needs both rights, stays under the target ceiling, and is unreadable until OpenFGA confirms it', async () => {
  const tree = async (who: Who) => kbTree.parse((await call(who, '/kb/tree?source_id=' + sourceId)).json);
  const listed = async (who: Who) => (await tree(who)).items.flatMap((item) => item.docs);
  const detail = async (who: Who, id: string) => kbDocDetail.parse((await call(who, '/kb/docs/' + id)).json);
  const move = (who: Who, id: string, body: object) => call(who, '/kb/docs/' + id + '/move', body);
  const spaceOf = async (folder: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`
    select id from kb_spaces where tenant_id = ${tenantId} and source_id = ${sourceId} and folder = ${folder}`.execute(tx)).rows[0].id));
  const [publicSpace, internalSpace, bobSpace] = [await spaceOf('公開'), await spaceOf('內部'), await spaceOf('個人')];
  const handbook = (await listed('bob')).find((doc) => doc.path === '內部/手冊.md')?.id;
  const notice = (await listed('dave')).find((doc) => doc.path === '公開/公告.md')?.id;
  const mine = (await tree('bob')).items.find((item) => item.space === '個人')?.docs[0]?.id;
  assert.ok(handbook && notice && mine);
  const start = (await detail('bob', handbook)).rev ?? 0;
  const auditedBefore = audited.length;

  assert.equal((await move('dave', handbook, { base_rev: start, space_id: publicSpace })).status, 404);
  assert.equal((await move('dave', notice, { base_rev: 0, space_id: internalSpace })).status, 404);
  assert.equal((await move('dave', notice, { base_rev: (await detail('dave', notice)).rev ?? 0, space_id: publicSpace,
    path: '公開/新公告.md' })).status, 403);
  assert.equal((await move('alice', handbook, { base_rev: start, space_id: bobSpace })).status, 404);
  assert.equal((await move('alice', mine, { base_rev: 0, space_id: internalSpace })).status, 404);
  assert.equal((await move('bob', handbook, { base_rev: start - 1, space_id: publicSpace })).status, 409);
  assert.equal((await move('bob', handbook, { base_rev: start, space_id: publicSpace, path: '內部/手冊2.md' })).status, 400);
  assert.equal((await move('bob', handbook, { base_rev: start, space_id: 'ksp_nope' })).status, 404);
  assert.equal((await move('bob', handbook, { base_rev: start })).status, 400);
  for (const [id, rev] of [[handbook, start], [notice, (await detail('bob', notice)).rev ?? 0]] as const) {
    const before = await detail('bob', id);
    const into = await move('bob', id, { base_rev: rev, space_id: bobSpace });
    assert.equal(into.status, 403, JSON.stringify(into.json));
    const after = await detail('bob', id);
    assert.deepEqual([after.path, after.data_level, after.rev], [before.path, before.data_level, before.rev]);
  }

  // Above the target's ceiling: 409 and nothing changes (an internal document into a space capped at public).
  await withKbSync(db, tenantId, (tx) => sql`update kb_spaces set max_level = 'public'
    where tenant_id = ${tenantId} and id = ${publicSpace}`.execute(tx));
  try {
    const over = await move('bob', handbook, { base_rev: start, space_id: publicSpace });
    assert.equal(over.status, 409, JSON.stringify(over.json));
    assert.match(JSON.stringify(over.json), /上限/);
    assert.equal((await detail('bob', handbook)).rev, start);
  } finally {
    await withKbSync(db, tenantId, (tx) => sql`update kb_spaces set max_level = null
      where tenant_id = ${tenantId} and id = ${publicSpace}`.execute(tx));
  }

  // A move: the file name stays under the new folder, the level is max(declared, target floor), one version.
  const moved = await move('bob', handbook, { base_rev: start, space_id: publicSpace });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  assert.deepEqual(kbDocSaved.parse(moved.json), { rev: start + 1, changed: true });
  assert.equal((await detail('alice', handbook)).path, '公開/手冊.md');
  assert.equal((await call('dave', '/kb/docs/' + handbook)).status, 404, 'still internal: the guest does not read it');
  // The move's own version belongs to the new space (094 keeps each version's space); the one before stays in the old.
  const versionSpaces = async () => (await withKbSync(db, tenantId, async (tx) => (await sql<{ rev: number; space_id: string }>`
    select rev, space_id from kb_revisions where tenant_id = ${tenantId} and doc_id = ${handbook} and rev >= ${start}
    order by rev`.execute(tx)).rows));
  assert.deepEqual(await versionSpaces(), [{ rev: start, space_id: internalSpace }, { rev: start + 1, space_id: publicSpace }]);
  // The same place again writes nothing.
  assert.deepEqual(kbDocSaved.parse((await move('bob', handbook, { base_rev: start + 1, space_id: publicSpace })).json),
    { rev: start + 1, changed: false });

  // OpenFGA does not confirm: 503, and until it does nobody reads the document (page, tree, search), not even the mover.
  const flush = sync.flush.bind(sync);
  sync.flush = () => Promise.resolve(false);
  try {
    const unconfirmed = await move('bob', handbook, { base_rev: start + 1, space_id: internalSpace, path: '內部/手冊.md' });
    assert.equal(unconfirmed.status, 503, JSON.stringify(unconfirmed.json));
    for (const who of ['alice', 'bob'] as const) {
      assert.equal((await call(who, '/kb/docs/' + handbook)).status, 404, who);
      assert.ok(!(await listed(who)).some((doc) => doc.id === handbook), who);
      assert.ok(!JSON.stringify((await call(who, '/kb/search?q=' + encodeURIComponent('手冊'))).json).includes(handbook), who);
      // The rule is the database's (br_kb_can_read, 098), not only the API's: the person's own SQL sees no row,
      // and no versions of the pending document either.
      interface Direct { can_read: boolean; docs: number; revisions: number }
      const direct: Direct = await withSession(db, session(who), async (tx): Promise<Direct> => (await sql<Direct>`
        select br_kb_can_read(${tenantId}, ${handbook}) as can_read,
          (select count(*)::int from kb_docs where id = ${handbook}) as docs,
          (select count(*)::int from kb_revisions where doc_id = ${handbook}) as revisions`.execute(tx)).rows[0]);
      assert.deepEqual(direct, { can_read: false, docs: 0, revisions: 0 }, who);
    }
  } finally {
    sync.flush = flush;
  }
  assert.equal(await sync.reconcile(tenantId), true);
  const back = await detail('bob', handbook);
  assert.equal(back.path, '內部/手冊.md');
  assert.equal(back.rev, start + 2);

  // Versions are signed by the mover, in the new space, sharing one operation per move; the audit has ids and levels.
  const versions = await withKbSync(db, tenantId, async (tx) => (await sql<{ rev: number; origin: string;
    author_id: string; same_space: boolean; operation_id: string | null }>`select r.rev, r.origin, r.author_id,
      r.space_id = (case r.rev when ${start + 1} then ${publicSpace} else ${internalSpace} end) as same_space, r.operation_id
    from kb_revisions r where r.tenant_id = ${tenantId} and r.doc_id = ${handbook} and r.rev > ${start} order by r.rev`
    .execute(tx)).rows);
  assert.deepEqual(versions.map((row) => [row.rev, row.origin, row.author_id, row.same_space]), [
    [start + 1, 'move', people.bob.id, true], [start + 2, 'move', people.bob.id, true]]);
  assert.ok(versions.every((row) => /^kbo_[0-9a-f]{24}$/.test(row.operation_id ?? '')));
  const moves = audited.slice(auditedBefore)
    .filter((entry) => entry.action.startsWith('kb.doc_') && entry.action !== 'kb.doc_opened');
  assert.deepEqual(moves.map((entry) => [entry.action, entry.actorId, entry.objectId, entry.metadata]), [
    ['kb.doc_moved', people.bob.id, handbook, { rev: start + 1, from_space_id: internalSpace, to_space_id: publicSpace,
      from_level: 'internal', to_level: 'internal', readers_grew: false, operation_id: versions[0].operation_id }],
    // The unconfirmed move committed, so it is audited too.
    ['kb.doc_moved', people.bob.id, handbook, { rev: start + 2, from_space_id: publicSpace, to_space_id: internalSpace,
      from_level: 'internal', to_level: 'internal', readers_grew: false, operation_id: versions[1].operation_id }],
  ]);
});

void test('project knowledge uses the project level, human membership and sync state', async () => {
  const home = await call('alice', '/channels', { name: '頻道-' + run, visibility: 'private', member_ids: [] });
  assert.equal(home.status, 201, JSON.stringify(home.json));
  const made = await call('alice', '/agents', {
    kind: 'team', name: '公司助理-' + run, system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '測試用', skills: [], examples: [] }, home_channel_id: channelRecord.parse(home.json).id, position: 'outer',
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const agentId = agentDetail.parse(made.json).id;
  // The guest is a plain member, so only "a guest never adds" keeps dave out.
  const project = await call('alice', '/org-units', {
    kind: 'project', name: '知識庫測試專案', data_level: 'public', lead_user_id: people.bob.id,
    member_ids: [people.dave.id], agent_ids: [agentId],
  });
  assert.equal(project.status, 201, JSON.stringify(project.json));
  const unitId = orgUnitDetail.parse(project.json).id;
  const spaceId = 'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24);
  const docId = 'kbd_project_' + run;
  const folder = '專案測試';
  await withKbSync(db, tenantId, async (tx) => {
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, awaiting_setup)
      values (${spaceId}, ${tenantId}, ${sourceId}, ${folder}, true)`.execute(tx);
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
      values (${docId}, ${tenantId}, ${sourceId}, ${spaceId}, ${folder + '/檔案.md'}, '假資料', '# 假資料', 'public', 'public',
        ${'0'.repeat(40)})`.execute(tx);
  });

  const settingsPath = '/kb/sources/' + sourceId + '/spaces';
  const save = (levels: { classification?: string; max_level?: string | null }) =>
    call('alice', settingsPath, { folder, kind: 'unit', unit_id: unitId, ...levels }, 'PUT');
  const saved = await saveSpace((path, body, method) => call('alice', path, body, method), sourceId,
    { folder, kind: 'unit', unit_id: unitId });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(kbSpaceRecord.parse(saved.json).unit_id, unitId);

  const rights = (who: Who | { userId: string }, level: 'public' | 'internal' = 'public') =>
    withSession(db, typeof who === 'string' ? session(who) : { tenantId, userId: who.userId }, async (tx) =>
      (await sql<{ can_read: boolean; can_add: boolean; ceiling: string }>`
        select br_kb_can_read(${tenantId}, ${docId}) as can_read,
               br_kb_can_add(${tenantId}, ${spaceId}, ${level}) as can_add,
               br_kb_space_ceiling(${tenantId}, ${spaceId}) as ceiling`.execute(tx)).rows[0]);
  const readable = { can_read: true, can_add: true, ceiling: 'public' };
  assert.deepEqual(await rights('bob'), readable, 'the human lead may read and add');
  assert.deepEqual(await rights('alice'), { ...readable, can_read: false, can_add: false },
    'core and project creator still needs membership');
  assert.deepEqual(await rights('dave'), { ...readable, can_add: false }, 'a guest member reads the public document, never adds');
  assert.deepEqual(await rights('bob', 'internal'), { ...readable, can_add: false }, 'the project level caps additions');
  await withSystemTenant(db, tenantId, async (tx) => {
    await tx.insertInto('user').values({ id: agentId, name: 'agent-id person', email: agentId + '@example.test', emailVerified: true })
      .execute();
    await joinAsFixture(tx, tenantId, agentId, 'core');
  });
  assert.deepEqual(await rights({ userId: agentId }), { ...readable, can_read: false, can_add: false },
    'the Agent in the project is not one of its people');

  assert.equal((await save({ max_level: 'internal' })).status, 409);
  assert.equal((await save({ classification: 'internal' })).status, 409);
  const afterRefusal = kbSpaceList.parse((await call('alice', '/kb/sources/' + sourceId + '/spaces')).json)
    .items.find((item) => item.folder === folder);
  assert.ok(afterRefusal);
  assert.equal(afterRefusal.max_level, null);
  assert.equal(afterRefusal.classification, null);

  const owner = openDb(inScratch(adminUrl));
  try {
    // No sign-in makes a person with an Agent's id, and a preview asks the permission service about every member: the
    // made-up one above would make each later preview of this workspace 503, so it leaves again.
    await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${agentId}`.execute(owner);
    await sql`update org_units set data_level = 'internal' where tenant_id = ${tenantId} and id = ${unitId}`.execute(owner);
  } finally {
    await owner.destroy();
  }
  assert.deepEqual(await rights('bob', 'internal'), { ...readable, ceiling: 'internal' }, 'the ceiling follows a level rise');
  assert.equal((await save({ max_level: 'public' })).status, 200);
  assert.deepEqual(await rights('bob', 'internal'), { ...readable, can_add: false }, 'max_level can lower the ceiling');

  await sync.markPendingCommitted(tenantId, { type: 'kb_doc', id: docId });
  assert.equal((await rights('bob')).can_read, false, 'even a project member waits for sync');
  assert.ok(await sync.flush(tenantId, [{ type: 'kb_doc', id: docId }]));
  assert.equal((await rights('bob')).can_read, true);

  assert.equal((await call('alice', '/org-units/' + unitId, { archived: true }, 'PATCH')).status, 200);
  assert.deepEqual(await rights('bob'), { ...readable, can_add: false }, 'an archived project accepts no additions');
});

void test('2.4: only core sets a space ceiling; below a document already there (trashed too) is 409 and keeps the old one', async () => {
  const space = (who: Who, folder: string, body: object) =>
    call(who, '/kb/sources/' + sourceId + '/spaces', { ...body, folder }, 'PUT');
  const ceiling = async (folder: string) => kbSpaceList.parse((await call('alice', '/kb/sources/' + sourceId + '/spaces'))
    .json).items.find((item) => item.folder === folder)?.max_level ?? null;
  const internal = { kind: 'tenant', classification: 'internal' };
  const detail = async (who: Who, id: string) => kbDocDetail.parse((await call(who, '/kb/docs/' + id)).json);
  const handbook = kbTree.parse((await call('bob', '/kb/tree?source_id=' + sourceId)).json).items
    .flatMap((item) => item.docs).find((doc) => doc.path === '內部/手冊.md')?.id;
  assert.ok(handbook);
  assert.equal((await detail('bob', handbook)).data_level, 'internal');
  const auditedBefore = audited.length;

  // Not core: refused, nothing saved.
  assert.equal((await space('bob', '內部', { ...internal, max_level: 'confidential' })).status, 403);
  assert.equal(await ceiling('內部'), null);
  // Core: a ceiling at or above every document saves; below the internal handbook is 409 and keeps the one before.
  const saved = await space('alice', '內部', { ...internal, max_level: 'confidential' });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(kbSpaceRecord.parse(saved.json).max_level, 'confidential');
  // The floor is public here, so only the handbook already in the space can refuse it.
  const onlyDocs = { kind: 'tenant', classification: 'public', max_level: 'public' };
  const below = await space('alice', '內部', onlyDocs);
  assert.equal(below.status, 409, JSON.stringify(below.json));
  assert.match(JSON.stringify(below.json), /上限/);
  assert.equal(await ceiling('內部'), 'confidential');
  // Leaving max_level out keeps it; a floor above the ceiling is refused the same way.
  assert.equal((await space('alice', '內部', internal)).status, 200);
  assert.equal(await ceiling('內部'), 'confidential');
  assert.equal((await space('alice', '內部', { kind: 'tenant', classification: 'secret' })).status, 409);
  assert.equal(await ceiling('內部'), 'confidential');
  assert.equal((await detail('bob', handbook)).data_level, 'internal', 'the refused floor raised no document');

  // A trashed document still counts: it can come back from the trash into the space.
  const trashed = await call('bob', '/kb/docs/' + handbook + '/trash', { base_rev: (await detail('bob', handbook)).rev });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.json));
  try {
    assert.equal((await space('alice', '內部', onlyDocs)).status, 409);
    assert.equal(await ceiling('內部'), 'confidential');
  } finally {
    assert.equal((await call('bob', '/kb/docs/' + handbook + '/untrash',
      { base_rev: kbDocSaved.parse(trashed.json).rev })).status, 200);
  }

  const bobs = { kind: 'personal', owner_id: people.bob.id, classification: null };
  assert.equal((await space('alice', '個人', { ...bobs, max_level: 'public' })).status, 403);
  assert.equal((await space('alice', '個人', { ...bobs, max_level: 'secret' })).status, 403);
  assert.equal(await ceiling('個人'), null);
  assert.equal((await space('alice', '個人', bobs)).status, 200, 'the same setting without a ceiling still saves');

  // Back to the default for the tests after this one; the audit has the ceiling only when the save set it.
  assert.equal((await space('alice', '內部', { ...internal, max_level: null })).status, 200);
  assert.equal(await ceiling('內部'), null);
  assert.deepEqual(audited.slice(auditedBefore).filter((entry) => entry.action === 'kb.space_updated')
    .map((entry) => entry.metadata), [
    { kind: 'tenant', classification: 'internal', max_level: 'confidential' },
    { kind: 'tenant', classification: 'internal' },
    { kind: 'personal', classification: null },
    { kind: 'tenant', classification: 'internal', max_level: null },
  ]);
});

void test('2.3: a rename points the links at the new name, only in documents the caller may edit; hidden ones are not named or counted', async () => {
  const tree = async (who: Who) => kbTree.parse((await call(who, '/kb/tree?source_id=' + sourceId)).json);
  const listed = async (who: Who) => (await tree(who)).items.flatMap((item) => item.docs);
  const detail = async (who: Who, id: string) => kbDocDetail.parse((await call(who, '/kb/docs/' + id)).json);
  const rename = (who: Who, id: string, body: object) => call(who, '/kb/docs/' + id + '/rename', body);
  const put = async (who: Who, id: string, body: string) => {
    const saved = await call(who, '/kb/docs/' + id + '/body', { body, base_rev: (await detail(who, id)).rev }, 'PUT');
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
  };
  const row = async (id: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ path: string; body: string;
    rev: number }>`select path, body, rev from kb_docs where tenant_id = ${tenantId} and id = ${id}`.execute(tx)).rows[0]));
  const linksTo = async (from: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ raw: string;
    to_doc_id: string | null }>`select raw, to_doc_id from kb_links where tenant_id = ${tenantId} and from_doc_id = ${from}
    order by ord`.execute(tx)).rows));
  const pathHash = (path: string) => createHash('sha256').update(tenantId + '\0' + path).digest('hex');
  const notice = (await listed('dave')).find((doc) => doc.path === '公開/公告.md')?.id;
  const handbook = (await listed('bob')).find((doc) => doc.path === '內部/手冊.md')?.id;
  const roadmap = (await listed('alice')).find((doc) => doc.path === '專案/路線圖.md')?.id;
  const mine = (await tree('bob')).items.find((item) => item.space === '個人')?.docs[0]?.id;
  assert.ok(notice && handbook && roadmap && mine);
  const original = { handbook: (await row(handbook)).body, roadmap: (await row(roadmap)).body, mine: (await row(mine)).body };
  await put('alice', handbook, original.handbook + '\n\n假資料：見 [[公告#第一段|公告欄]] 和 [公告](../公開/公告.md#x)。');
  await put('alice', roadmap, original.roadmap + '\n\n假資料：[[公告]]');
  await put('bob', mine, original.mine + '\n\n假資料：[[公告]]');
  const hidden = 'kbd_s5k04_hidden_' + run;
  await withKbSync(db, tenantId, async (tx) => {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit,
        rev, links_rev)
      select ${hidden}, tenant_id, source_id, space_id, '公開/機密名單.md', '機密名單', '假資料：[[公告]]', declared_level,
        data_level, commit, 1, 1
      from kb_docs where tenant_id = ${tenantId} and id = ${notice}`.execute(tx);
    await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, anchor, to_doc_id)
      values (${tenantId}, ${hidden}, 0, '公告', '公告', '公告', null, ${notice})`.execute(tx);
  });
  try {
    const archived = await call('alice', '/kb/docs/' + roadmap + '/archive',
      { archived: true, base_rev: (await detail('alice', roadmap)).rev });
    assert.equal(archived.status, 200, JSON.stringify(archived.json));
    for (const from of [handbook, roadmap, mine, hidden]) {
      assert.ok((await linksTo(from)).some((link) => link.to_doc_id === notice), from);
    }
    const start = (await detail('alice', notice)).rev ?? 0;
    const before = { handbook: await row(handbook), roadmap: await row(roadmap), mine: await row(mine), hidden: await row(hidden) };
    const auditedBefore = audited.length;

    assert.equal((await rename('dave', handbook, { base_rev: 0, path: '內部/新手冊.md' })).status, 404);
    assert.equal((await rename('alice', mine, { base_rev: 0, path: '個人/改名.md' })).status, 404);
    assert.equal((await rename('dave', notice, { base_rev: start, path: '公開/告示.md' })).status, 403);
    assert.equal((await rename('alice', notice, { base_rev: start, path: '內部/告示.md' })).status, 400);
    assert.equal((await rename('alice', notice, { base_rev: start, path: '公開/告示.txt' })).status, 400);
    assert.equal((await rename('alice', notice, { base_rev: start - 1, path: '公開/告示.md' })).status, 409);
    // The same path writes nothing.
    assert.deepEqual(kbDocRenamed.parse((await rename('alice', notice, { base_rev: start, path: '公開/公告.md' })).json),
      { rev: start, changed: false, updated: [], not_updated: [] });
    // A path taken by a document Alice cannot read: the constraint's one answer, the same as for any taken path.
    const takenHidden = await rename('alice', notice, { base_rev: start, path: '公開/機密名單.md' });
    assert.equal(takenHidden.status, 409, JSON.stringify(takenHidden.json));
    assert.equal((await row(notice)).rev, start);

    const renamed = await rename('alice', notice, { base_rev: start, path: '公開/告示.md' });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    assert.deepEqual(kbDocRenamed.parse(renamed.json), { rev: start + 1, changed: true, updated: [handbook],
      not_updated: [{ doc_id: roadmap, path: '專案/路線圖.md' }] });
    assert.equal((await detail('dave', notice)).path, '公開/告示.md');
    // Only the link targets changed: anchor, alias, label and the written directory stay.
    assert.equal((await row(handbook)).body,
      original.handbook + '\n\n假資料：見 [[告示#第一段|公告欄]] 和 [公告](../公開/告示.md#x)。');
    assert.equal((await row(handbook)).rev, before.handbook.rev + 1);
    assert.deepEqual((await linksTo(handbook)).filter((link) => link.to_doc_id === notice).map((link) => link.raw),
      ['告示#第一段', '../公開/告示.md#x']);
    for (const [name, id] of [['roadmap', roadmap], ['mine', mine], ['hidden', hidden]] as const) {
      assert.deepEqual(await row(id), before[name], name);
      assert.ok(!(await linksTo(id)).some((link) => link.to_doc_id === notice), name + ' links no longer resolve here');
    }
    // A taken path that Alice can read answers exactly as the hidden one did (here through a move into the space).
    const publicSpace = (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`select id from kb_spaces
      where tenant_id = ${tenantId} and source_id = ${sourceId} and folder = '公開'`.execute(tx)).rows[0].id));
    const takenReadable = await call('alice', '/kb/docs/' + handbook + '/move',
      { base_rev: (await detail('alice', handbook)).rev, space_id: publicSpace, path: '公開/告示.md' });
    assert.equal(takenReadable.status, 409);
    assert.deepEqual(takenReadable.json, takenHidden.json);

    // One operation: the renamed document's version and each rewritten one, all signed by Alice.
    const versions = await withKbSync(db, tenantId, async (tx) => (await sql<{ doc_id: string; rev: number; origin: string;
      author_id: string; path: string; operation_id: string | null }>`select doc_id, rev, origin, author_id, path, operation_id
      from kb_revisions where tenant_id = ${tenantId} and origin = 'rename' and doc_id = any(${[notice, handbook]}::text[])
      order by doc_id = ${notice} desc`.execute(tx)).rows);
    assert.deepEqual(versions.map((version) => [version.doc_id, version.rev, version.author_id, version.path]), [
      [notice, start + 1, people.alice.id, '公開/告示.md'], [handbook, before.handbook.rev + 1, people.alice.id, '內部/手冊.md']]);
    const operationId = versions[0].operation_id ?? '';
    assert.match(operationId, /^kbo_[0-9a-f]{24}$/);
    assert.equal(versions[1].operation_id, operationId);
    // The audit has path hashes and the number of rewritten documents (hidden ones are not counted), never a path.
    const renames = audited.slice(auditedBefore).filter((entry) => entry.action === 'kb.doc_renamed');
    assert.deepEqual(renames.map((entry) => [entry.actorId, entry.objectId, entry.metadata]), [[people.alice.id, notice,
      { rev: start + 1, from_path_hash: pathHash('公開/公告.md'), to_path_hash: pathHash('公開/告示.md'),
        operation_id: operationId, updated_doc_count: 1 }]]);
    assert.ok(!JSON.stringify(renames).includes('公告'));

    // Back: the handbook's text returns, and the links nobody rewrote resolve here again.
    const back = await rename('alice', notice, { base_rev: start + 1, path: '公開/公告.md' });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.equal((await row(handbook)).body, original.handbook + '\n\n假資料：見 [[公告#第一段|公告欄]] 和 [公告](../公開/公告.md#x)。');
    for (const id of [roadmap, mine, hidden]) {
      assert.ok((await linksTo(id)).some((link) => link.to_doc_id === notice), id);
    }
  } finally {
    await withKbSync(db, tenantId, (tx) => sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${hidden}`.execute(tx));
    if ((await detail('alice', roadmap)).archived) {
      assert.equal((await call('alice', '/kb/docs/' + roadmap + '/archive',
        { archived: false, base_rev: (await detail('alice', roadmap)).rev })).status, 200);
    }
    await put('alice', roadmap, original.roadmap);
    await put('alice', handbook, original.handbook);
    await put('bob', mine, original.mine);
  }
});

void test('2.3: a move under a new file name points the links at it like a rename; hidden ones are not named or counted', async () => {
  const tree = async (who: Who) => kbTree.parse((await call(who, '/kb/tree?source_id=' + sourceId)).json);
  const listed = async (who: Who) => (await tree(who)).items.flatMap((item) => item.docs);
  const detail = async (who: Who, id: string) => kbDocDetail.parse((await call(who, '/kb/docs/' + id)).json);
  const move = (who: Who, id: string, body: object) => call(who, '/kb/docs/' + id + '/move', body);
  const put = async (who: Who, id: string, body: string) => {
    const saved = await call(who, '/kb/docs/' + id + '/body', { body, base_rev: (await detail(who, id)).rev }, 'PUT');
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
  };
  const row = async (id: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ path: string; body: string;
    rev: number }>`select path, body, rev from kb_docs where tenant_id = ${tenantId} and id = ${id}`.execute(tx)).rows[0]));
  const linksTo = async (from: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ raw: string;
    to_doc_id: string | null }>`select raw, to_doc_id from kb_links where tenant_id = ${tenantId} and from_doc_id = ${from}
    order by ord`.execute(tx)).rows));
  const spaceOf = async (folder: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string }>`
    select id from kb_spaces where tenant_id = ${tenantId} and source_id = ${sourceId} and folder = ${folder}`.execute(tx)).rows[0].id));
  const [publicSpace, internalSpace] = [await spaceOf('公開'), await spaceOf('內部')];
  const notice = (await listed('dave')).find((doc) => doc.path === '公開/公告.md')?.id;
  const handbook = (await listed('bob')).find((doc) => doc.path === '內部/手冊.md')?.id;
  const roadmap = (await listed('alice')).find((doc) => doc.path === '專案/路線圖.md')?.id;
  const mine = (await tree('bob')).items.find((item) => item.space === '個人')?.docs[0]?.id;
  assert.ok(notice && handbook && roadmap && mine);
  const original = { handbook: (await row(handbook)).body, roadmap: (await row(roadmap)).body, mine: (await row(mine)).body };
  const linked = original.handbook + '\n\n假資料：見 [[公告#第一段|公告欄]] 和 [公告](../公開/公告.md#x)。';
  await put('alice', handbook, linked);
  await put('alice', roadmap, original.roadmap + '\n\n假資料：[[公告]]');
  await put('bob', mine, original.mine + '\n\n假資料：[[公告]]');
  const hidden = 'kbd_s5k04_hidden_move_' + run;
  await withKbSync(db, tenantId, async (tx) => {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit,
        rev, links_rev)
      select ${hidden}, tenant_id, source_id, space_id, '公開/機密名單.md', '機密名單', '假資料：[[公告]]', declared_level,
        data_level, commit, 1, 1
      from kb_docs where tenant_id = ${tenantId} and id = ${notice}`.execute(tx);
    await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, anchor, to_doc_id)
      values (${tenantId}, ${hidden}, 0, '公告', '公告', '公告', null, ${notice})`.execute(tx);
  });
  try {
    const archived = await call('alice', '/kb/docs/' + roadmap + '/archive',
      { archived: true, base_rev: (await detail('alice', roadmap)).rev });
    assert.equal(archived.status, 200, JSON.stringify(archived.json));
    for (const from of [handbook, roadmap, mine, hidden]) {
      assert.ok((await linksTo(from)).some((link) => link.to_doc_id === notice), from);
    }
    const start = (await detail('alice', notice)).rev ?? 0;
    const before = { handbook: await row(handbook), roadmap: await row(roadmap), mine: await row(mine), hidden: await row(hidden) };
    // The read-only, Bob's own and the hidden one, each checked against what it held before.
    const eachOther = async (check: (name: keyof typeof before, id: string) => Promise<void>) => {
      for (const [name, id] of [['roadmap', roadmap], ['mine', mine], ['hidden', hidden]] as const) {
        await check(name, id);
      }
    };
    const auditedBefore = audited.length;

    // The same file name in another space and back: exactly the answer and the writes a move always had. The way back lets
    // the guest read it again, which Alice confirms.
    for (const [rev, space, path] of [[start, internalSpace, '內部/公告.md'], [start + 1, publicSpace, '公開/公告.md']] as const) {
      const kept = await move('alice', notice, { base_rev: rev, space_id: space, confirm_more_readers: true });
      assert.equal(kept.status, 200, JSON.stringify(kept.json));
      assert.deepEqual(kept.json, { rev: rev + 1, changed: true });
      assert.equal((await detail('alice', notice)).path, path);
      assert.deepEqual(await row(handbook), before.handbook, 'handbook');
      assert.ok((await linksTo(handbook)).some((link) => link.to_doc_id === notice), 'handbook still links here');
      await eachOther(async (name, id) => {
        assert.deepEqual(await row(id), before[name], name);
        assert.ok((await linksTo(id)).some((link) => link.to_doc_id === notice), name + ' still links here');
      });
    }

    const moved = await move('alice', notice, { base_rev: start + 2, space_id: internalSpace, path: '內部/告示.md' });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.deepEqual(moved.json, { rev: start + 3, changed: true, updated: [handbook],
      not_updated: [{ doc_id: roadmap, path: '專案/路線圖.md' }] });
    assert.deepEqual(kbDocMoved.parse(moved.json), moved.json);
    assert.equal((await detail('alice', notice)).path, '內部/告示.md');
    // As in a rename only the link targets changed: a wiki link names the file, a Markdown link keeps its written folder
    // (links resolve by file name).
    assert.equal((await row(handbook)).body,
      original.handbook + '\n\n假資料：見 [[告示#第一段|公告欄]] 和 [公告](../公開/告示.md#x)。');
    assert.equal((await row(handbook)).rev, before.handbook.rev + 1);
    assert.deepEqual((await linksTo(handbook)).filter((link) => link.to_doc_id === notice).map((link) => link.raw),
      ['告示#第一段', '../公開/告示.md#x']);
    // Read-only (archived) is listed and unchanged; Bob's own and the hidden one are unchanged and never mentioned.
    await eachOther(async (name, id) => {
      assert.deepEqual(await row(id), before[name], name);
      assert.ok(!(await linksTo(id)).some((link) => link.to_doc_id === notice), name + ' links no longer resolve here');
    });
    assert.ok(!JSON.stringify(moved.json).includes(mine) && !JSON.stringify(moved.json).includes(hidden));

    // One operation: the moved document's version and the rewritten one, both a move signed by Alice.
    const versions = await withKbSync(db, tenantId, async (tx) => (await sql<{ doc_id: string; rev: number; origin: string;
      author_id: string; path: string; operation_id: string | null }>`select doc_id, rev, origin, author_id, path, operation_id
      from kb_revisions where tenant_id = ${tenantId} and ((doc_id = ${notice} and rev = ${start + 3})
        or (doc_id = ${handbook} and rev = ${before.handbook.rev + 1}))
      order by doc_id = ${notice} desc`.execute(tx)).rows);
    assert.deepEqual(versions.map((version) => [version.doc_id, version.rev, version.origin, version.author_id, version.path]), [
      [notice, start + 3, 'move', people.alice.id, '內部/告示.md'],
      [handbook, before.handbook.rev + 1, 'move', people.alice.id, '內部/手冊.md']]);
    assert.match(versions[0].operation_id ?? '', /^kbo_[0-9a-f]{24}$/);
    assert.equal(versions[1].operation_id, versions[0].operation_id);
    // The audit counts the rewritten documents only for the move that changed the name (hidden ones are not counted).
    const moves = audited.slice(auditedBefore).filter((entry) => entry.action === 'kb.doc_moved' && entry.objectId === notice);
    assert.deepEqual(moves.map((entry) => [entry.actorId, entry.metadata?.rev, entry.metadata?.updated_doc_count]), [
      [people.alice.id, start + 1, undefined], [people.alice.id, start + 2, undefined], [people.alice.id, start + 3, 1]]);
    assert.ok(moves.slice(0, 2).every((entry) => !('updated_doc_count' in (entry.metadata ?? {}))));
    assert.equal(moves[2].metadata?.operation_id, versions[0].operation_id);

    // Back under the old name: the handbook's text returns, and the links nobody rewrote resolve here again. The archived
    // document is not listed this time: its link stopped pointing here with the move above.
    const back = await move('alice', notice, { base_rev: start + 3, space_id: publicSpace, path: '公開/公告.md',
      confirm_more_readers: true });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.deepEqual(back.json, { rev: start + 4, changed: true, updated: [handbook], not_updated: [] });
    assert.equal((await row(handbook)).body, linked);
    for (const id of [roadmap, mine, hidden]) {
      assert.ok((await linksTo(id)).some((link) => link.to_doc_id === notice), id);
    }
  } finally {
    const now = await detail('alice', notice);
    if (now.path !== '公開/公告.md') {
      assert.equal((await move('alice', notice, { base_rev: now.rev ?? 0, space_id: publicSpace, path: '公開/公告.md',
        confirm_more_readers: true })).status, 200);
    }
    await withKbSync(db, tenantId, (tx) => sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${hidden}`.execute(tx));
    if ((await detail('alice', roadmap)).archived) {
      assert.equal((await call('alice', '/kb/docs/' + roadmap + '/archive',
        { archived: false, base_rev: (await detail('alice', roadmap)).rev })).status, 200);
    }
    await put('alice', roadmap, original.roadmap);
    await put('alice', handbook, original.handbook);
    await put('bob', mine, original.mine);
  }
});

void test('2.3: a rename keeps a title that came from the frontmatter', async () => {
  const doc = await kbDoc('內部/有標題.md');
  // The first version: its title is in the frontmatter, and its first heading says something else.
  const restored = await call('bob', '/kb/docs/' + doc.id + '/restore', { rev: 1, base_rev: doc.rev });
  assert.equal(restored.status, 200, JSON.stringify(restored.json));
  const detail = async () => kbDocDetail.parse((await call('bob', '/kb/docs/' + doc.id)).json);
  assert.equal((await detail()).title, '年度計畫');
  const renamed = await call('bob', '/kb/docs/' + doc.id + '/rename', { base_rev: doc.rev + 1, path: '內部/換名.md' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  const now = await detail();
  assert.deepEqual([now.path, now.title], ['內部/換名.md', '年度計畫']);
  const back = await call('bob', '/kb/docs/' + doc.id + '/rename', { base_rev: now.rev, path: '內部/有標題.md' });
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.equal((await detail()).title, '年度計畫');
});

void test('a rename writes no text past 1 MiB, its own or a linking document\'s; and no name a link cannot hold', async () => {
  const doc = await kbDoc('內部/有標題.md');
  const handbook = await kbDoc('內部/手冊.md');
  const row = async (id: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ path: string; title: string;
    body: string; rev: number }>`select path, title, body, rev from kb_docs where tenant_id = ${tenantId} and id = ${id}`
    .execute(tx)).rows[0]));
  const versions = async (id: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ n: number }>`
    select count(*)::int as n from kb_revisions where tenant_id = ${tenantId} and doc_id = ${id}`.execute(tx)).rows[0].n));
  const put = async (id: string, body: string) => {
    const saved = await call('bob', '/kb/docs/' + id + '/body', { body, base_rev: (await row(id)).rev }, 'PUT');
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
  };
  const rename = async (id: string, path: string) =>
    call('bob', '/kb/docs/' + id + '/rename', { base_rev: (await row(id)).rev, path });
  const original = { doc: (await row(doc.id)).body, handbook: (await row(handbook.id)).body };
  const longName = '內部/' + '長'.repeat(490) + '.md';
  try {
    // 900 links of 1.5 KB each would be 1.3 MB of UTF-8 (one character, 3 bytes): under 1 MiB counted in characters.
    await put(doc.id, '# 大檔\n\n' + '[[有標題]]\n'.repeat(900));
    const before = [await row(doc.id), await versions(doc.id)];
    const own = await rename(doc.id, longName);
    assert.equal(own.status, 413, JSON.stringify(own.json).slice(0, 300));
    assert.match(JSON.stringify(own.json), /1 MiB/);
    assert.deepEqual([await row(doc.id), await versions(doc.id)], before, 'name, text and versions as they were');

    // The renamed document is small; one linking document would pass the limit, its own text stays and it is listed.
    await put(doc.id, '# 大檔\n\n' + '[[手冊]]\n'.repeat(900));
    await put(handbook.id, '# 手冊\n\n假資料：見 [[手冊]]。');
    const linking = [await row(doc.id), await versions(doc.id)];
    const renamed = await rename(handbook.id, longName);
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json).slice(0, 300));
    const answer = kbDocRenamed.parse(renamed.json);
    assert.ok(answer.not_updated.some((entry) => entry.doc_id === doc.id && entry.path === '內部/有標題.md'));
    assert.ok(!answer.updated.includes(doc.id));
    assert.deepEqual([await row(doc.id), await versions(doc.id)], linking, 'the linking document as it was');
    assert.equal((await row(handbook.id)).body, `# 手冊\n\n假資料：見 [[${'長'.repeat(490)}]]。`);
    assert.equal((await rename(handbook.id, '內部/手冊.md')).status, 200);

    // A name a [[link]] cannot hold, or a new folder with one: refused, nothing written.
    const named = [await row(handbook.id), await versions(handbook.id)];
    for (const path of ['內部/手#冊.md', '內部/手|冊.md', '內部/[草稿] 手冊.md', '內部/手]冊.md', '內部/C#/手冊.md']) {
      const refused = await rename(handbook.id, path);
      assert.equal(refused.status, 400, path);
    }
    assert.deepEqual([await row(handbook.id), await versions(handbook.id)], named);
  } finally {
    if ((await row(handbook.id)).path !== '內部/手冊.md') await rename(handbook.id, '內部/手冊.md');
    await put(doc.id, original.doc);
    await put(handbook.id, original.handbook);
  }
});

void test('2.7 (8) D8: core gets 404 for every organize change on someone\'s personal document, and nothing changes', async () => {
  const mine = kbTree.parse((await call('bob', '/kb/tree?source_id=' + sourceId)).json).items
    .find((item) => item.space === '個人')?.docs[0]?.id;
  assert.ok(mine);
  const row = async () => (await withKbSync(db, tenantId, async (tx) => (await sql<{ path: string; rev: number; space_id: string;
    archived: boolean; trashed: boolean }>`select path, rev, space_id, archived, trashed_at is not null as trashed
    from kb_docs where tenant_id = ${tenantId} and id = ${mine}`.execute(tx)).rows[0]));
  const before = await row();
  const at = '/kb/docs/' + mine;
  const base_rev = before.rev;
  for (const [what, body] of [['archive', { archived: true, base_rev }], ['trash', { base_rev }], ['untrash', { base_rev }],
    ['move', { base_rev, space_id: await kbSpace('內部') }], ['rename', { base_rev, path: '個人/改名.md' }]] as const) {
    const res = await call('alice', at + '/' + what, body);
    assert.equal(res.status, 404, what + ' ' + JSON.stringify(res.json));
  }
  assert.equal((await call('alice', at, undefined, 'DELETE')).status, 404, 'delete');
  assert.deepEqual(await row(), before);
});

void test('2.6: core or a personal owner purges a trashed document for good; audited first, links break, nothing names it', async () => {
  const docs = async (who: Who) => kbTree.parse((await call(who, '/kb/tree?source_id=' + sourceId)).json).items
    .flatMap((item) => item.docs);
  const detail = async (who: Who, id: string) => kbDocDetail.parse((await call(who, '/kb/docs/' + id)).json);
  const purge = (who: Who, id: string) => call(who, '/kb/docs/' + id, undefined, 'DELETE');
  const trash = async (who: Who, id: string) => {
    const done = await call(who, '/kb/docs/' + id + '/trash', { base_rev: (await detail(who, id)).rev ?? 0 });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    return kbDocSaved.parse(done.json).rev;
  };
  // br_kb_purge called straight from the person's own SQL: the database checks it all again.
  const direct = async (who: Who, id: string) => (await withSession(db, session(who), async (tx) => (await sql<{
    ok: boolean }>`select br_kb_purge(${tenantId}, ${id}) as ok`.execute(tx)).rows[0])).ok;
  const exists = async (id: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ n: number }>`
    select count(*)::int as n from kb_docs where tenant_id = ${tenantId} and id = ${id}`.execute(tx)).rows[0].n)) === 1;
  const handbook = (await docs('bob')).find((doc) => doc.path === '內部/手冊.md')?.id;
  const notice = (await docs('dave')).find((doc) => doc.path === '公開/公告.md')?.id;
  const roadmap = (await docs('alice')).find((doc) => doc.path === '專案/路線圖.md')?.id;
  const mine = kbTree.parse((await call('bob', '/kb/tree?source_id=' + sourceId)).json).items
    .find((item) => item.space === '個人')?.docs[0]?.id;
  assert.ok(handbook && notice && roadmap && mine);
  const spaceOf = async (id: string) => (await withKbSync(db, tenantId, async (tx) => (await sql<{ space_id: string }>`
    select space_id from kb_docs where tenant_id = ${tenantId} and id = ${id}`.execute(tx)).rows[0].space_id));
  const [roadmapSpace, mineSpace] = [await spaceOf(roadmap), await spaceOf(mine)];
  const auditedBefore = audited.length;
  const sawBefore = purgeRecordSawDoc.length;

  assert.equal((await purge('dave', handbook)).status, 404);
  assert.equal((await purge('dave', notice)).status, 403);
  assert.equal((await purge('bob', handbook)).status, 403);
  assert.equal((await purge('alice', mine)).status, 404);
  const notTrashed = await purge('alice', roadmap);
  assert.equal(notTrashed.status, 409, JSON.stringify(notTrashed.json));
  assert.match(JSON.stringify(notTrashed.json), /垃圾桶/);
  assert.equal(await direct('alice', roadmap), false, 'br_kb_purge itself refuses a document out of the trash');
  assert.equal(await direct('alice', mine), false, 'D8 in the database too');
  assert.ok(await exists(roadmap) && await exists(mine) && await exists(handbook));

  // In the trash, the manage right is not enough: Bob (inner) may untrash the handbook but not purge it.
  const handbookTrashed = await trash('bob', handbook);
  try {
    assert.equal((await purge('bob', handbook)).status, 403);
    assert.equal((await purge('dave', handbook)).status, 404);
    assert.equal(await direct('bob', handbook), false);
    assert.ok(await exists(handbook));
  } finally {
    assert.equal((await call('bob', '/kb/docs/' + handbook + '/untrash', { base_rev: handbookTrashed })).status, 200);
  }

  const copy = 'kbd_s5k04_purge_' + run;
  await withKbSync(db, tenantId, (tx) => sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body,
      declared_level, data_level, commit)
    select ${copy}, tenant_id, source_id, space_id, '專案/路線圖副本.md', '路線圖副本', body, declared_level, data_level, commit
    from kb_docs where tenant_id = ${tenantId} and id = ${roadmap}`.execute(tx));
  await kb.pushSettings(tenantId, [{ type: 'kb_doc', id: copy }]);
  const save = async (id: string, body: string) => {
    const saved = await call('alice', '/kb/docs/' + id + '/body', { body, base_rev: (await detail('alice', id)).rev ?? 0 },
      'PUT');
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
  };
  await save(copy, '# 路線圖副本\n\n假資料：見 [[公告]]。');
  await save(handbook, (await detail('alice', handbook)).body + '\n\n假資料：見 [[路線圖副本]]。');
  const counts = async () => withKbSync(db, tenantId, async (tx) => (await sql<{ revisions: number; shares: number;
    links_out: number; links_in: number; raw_in: number }>`select
      (select count(*)::int from kb_revisions where tenant_id = ${tenantId} and doc_id = ${copy}) as revisions,
      (select count(*)::int from kb_doc_shares where tenant_id = ${tenantId} and doc_id = ${copy}) as shares,
      (select count(*)::int from kb_links where tenant_id = ${tenantId} and from_doc_id = ${copy}) as links_out,
      (select count(*)::int from kb_links where tenant_id = ${tenantId} and to_doc_id = ${copy}) as links_in,
      (select count(*)::int from kb_links where tenant_id = ${tenantId} and from_doc_id = ${handbook}
        and raw = '路線圖副本') as raw_in`.execute(tx)).rows[0]);
  await trash('alice', copy);
  const before = await counts();
  assert.ok(before.revisions > 0 && before.links_out > 0, JSON.stringify(before));
  assert.ok(before.links_in > 0 && before.raw_in > 0, 'the handbook links to the copy (S5k-03) ' + JSON.stringify(before));
  const purged = await purge('alice', copy);
  assert.equal(purged.status, 200, JSON.stringify(purged.json));
  assert.deepEqual(kbDocPurged.parse(purged.json), { purged: true, revision_count: before.revisions });
  assert.equal(await exists(copy), false);
  assert.deepEqual(await counts(), { revisions: 0, shares: 0, links_out: 0, links_in: 0, raw_in: before.raw_in });
  assert.equal((await call('alice', '/kb/docs/' + copy)).status, 404);
  assert.ok(!kbTrashList.parse((await call('alice', '/kb/trash?source_id=' + sourceId)).json).items
    .some((item) => item.id === copy));
  assert.equal((await purge('alice', copy)).status, 404, 'a second purge finds nothing');
  // OpenFGA no longer lists it for anyone it was shared with.
  for (const who of ['alice', 'bob', 'dave'] as const) {
    assert.ok(!(await sync.authz.listReadableKbDocs(tenantId, people[who].id)).includes(copy), who);
  }

  // The personal owner purges a trashed file of his own space; core never sees it.
  const mineRevisions = (await withKbSync(db, tenantId, async (tx) => (await sql<{ n: number }>`select count(*)::int as n
    from kb_revisions where tenant_id = ${tenantId} and doc_id = ${mine}`.execute(tx)).rows[0].n)) + 1;
  await trash('bob', mine);
  assert.equal((await purge('alice', mine)).status, 404);
  assert.equal(await direct('alice', mine), false);
  assert.deepEqual(kbDocPurged.parse((await purge('bob', mine)).json), { purged: true, revision_count: mineRevisions });
  assert.equal(await exists(mine), false);

  // The record comes first, in the same transaction, while the document is still there; ids and a count only.
  assert.deepEqual(purgeRecordSawDoc.slice(sawBefore), [true, true]);
  assert.deepEqual(audited.slice(auditedBefore).filter((entry) => entry.action === 'kb.doc_purged')
    .map((entry) => [entry.actorId, entry.objectId, entry.metadata]), [
    [people.alice.id, copy, { doc_id: copy, space_id: roadmapSpace, revision_count: before.revisions }],
    [people.bob.id, mine, { doc_id: mine, space_id: mineSpace, revision_count: mineRevisions }],
  ]);
});

void test('document share roles control organization outside the document channel', async (t) => {
  const made = await call('alice', '/channels', { name: 's5k04 ' + run, visibility: 'private', member_ids: [] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const channelId = (made.json as { id: string }).id;
  const put = () => saveSpace((path, body, method) => call('alice', path, body, method), sourceId,
    { folder: '頻道', kind: 'channel', channel_id: channelId, classification: null });
  assert.equal((await put()).status, 200);
  const row = async () => (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string; path: string; rev: number;
    archived: boolean; trashed: boolean; space_id: string }>`select id, path, rev, archived, trashed_at is not null as trashed,
    space_id from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId} and path like '頻道/%'
    order by id limit 1`.execute(tx)).rows.at(0)));
  const first = await row();
  assert.ok(first, 'a document in the channel folder');
  // A version that whoever edits the document may restore: written in this folder, at the document's own level.
  const version = first.rev + 1;
  await withKbSync(db, tenantId, async (tx) => {
    await sql`update kb_docs set declared_level = 'internal' where tenant_id = ${tenantId} and id = ${first.id}`.execute(tx);
    const text = '# 分享測試\n\n假資料：可以還原的版本。';
    await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, commit, authored_at)
      select tenant_id, id, ${version}::int, path, title, ${text}, 'sync', ${'a'.repeat(40)}, now() from kb_docs
      where tenant_id = ${tenantId} and id = ${first.id}`.execute(tx);
    await sql`update kb_docs set rev = ${version}, body = ${text}
      where tenant_id = ${tenantId} and id = ${first.id}`.execute(tx);
    await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id, role)
      values (${tenantId}, ${first.id}, 'user', ${people.bob.id}, 'view'),
        (${tenantId}, ${first.id}, 'user', ${people.alice.id}, 'view')
      on conflict (tenant_id, doc_id, subject, subject_id) do update set role = excluded.role`.execute(tx);
  });
  assert.equal((await put()).status, 200);
  const at = '/kb/docs/' + first.id;
  const act = async (who: Who, what: string, body: object, method = 'POST') => {
    const now = await row();
    assert.ok(now);
    const res = await call(who, at + '/' + what, { base_rev: now.rev, ...body }, method);
    assert.equal(res.status, 200, what + ' ' + JSON.stringify(res.json));
    return res.json;
  };
  /** The document as the test found it: in the channel folder, not archived, not in the trash. */
  const putBack = async () => {
    await withKbSync(db, tenantId, (tx) => sql`update kb_docs set archived = false, trashed_at = null, trashed_by = null,
      path = ${first.path}, space_id = ${first.space_id}, data_level = 'internal'
      where tenant_id = ${tenantId} and id = ${first.id}`.execute(tx));
    await kb.pushSettings(tenantId, [{ type: 'kb_doc', id: first.id }]);
  };

  // Bob sees this folder, may add documents to it, and it takes the document's level.
  const open = await kbSpace('公開');
  const newText = { body: '# 分享測試\n\n假資料：新的內文。' };
  const changes = [
    ['archive', 'archive', { archived: true }, 'POST'],
    ['rename', 'rename', { path: '頻道/分享改名.md' }, 'POST'],
    ['trash', 'trash', {}, 'POST'],
    ['save its text', 'body', newText, 'PUT'],
    ['restore a version', 'restore', { rev: version }, 'POST'],
    ['move it', 'move', { space_id: open, confirm_more_readers: true }, 'POST'],
  ] as const;
  type Change = (typeof changes)[number];
  const opened = async (who: Who) => {
    const read = await call(who, at);
    assert.equal(read.status, 200, JSON.stringify(read.json));
    return kbDocDetail.parse(read.json);
  };
  const seesReadOnly = async () => {
    await putBack();
    assert.equal((await opened('bob')).editable, false);
  };
  /** Bob reads the document, is refused the change, and nothing is written. */
  const readsOnly = async ([, route, body, method]: Change) => {
    const stored = async () => withKbSync(db, tenantId, async (tx) => (await sql`
      select to_jsonb(d) as document, (select jsonb_agg(to_jsonb(r) order by r.rev) from kb_revisions r
        where r.tenant_id = d.tenant_id and r.doc_id = d.id) as revisions
      from kb_docs d where d.tenant_id = ${tenantId} and d.id = ${first.id}`.execute(tx)).rows);
    await putBack();
    const { rev } = await opened('bob');
    assert.equal(typeof rev, 'number');
    const before = await stored();
    assert.equal(before.length, 1);
    const auditCount = audited.length;
    const denied = await call('bob', at + '/' + route, { base_rev: rev, ...body }, method);
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    assert.equal(chatApiError.parse(denied.json).error.code, 'FORBIDDEN');
    assert.deepEqual(await stored(), before);
    assert.equal(audited.length, auditCount);
  };
  await t.test('a view-only recipient sees the document as read-only', seesReadOnly);
  for (const change of changes) {
    await t.test('a view-only recipient can read but cannot ' + change[0], () => readsOnly(change));
  }

  // The same through a group and through another channel, with Bob as a member of both.
  const grouped = await call('alice', '/groups', { name: 's5k04 readers ' + run, member_ids: [people.bob.id] });
  assert.equal(grouped.status, 201, JSON.stringify(grouped.json));
  const groupId = (grouped.json as { id: string }).id;
  const room = await call('alice', '/channels', { name: 's5k04 readers ' + run, visibility: 'private', member_ids: [people.bob.id] });
  assert.equal(room.status, 201, JSON.stringify(room.json));
  const roomId = (room.json as { id: string }).id;
  /** These shares, and no other, reach Bob. */
  const shareWithBob = async (...shares: ['user' | 'group' | 'channel', string, 'view' | 'edit'][]) => {
    await withKbSync(db, tenantId, async (tx) => {
      await sql`delete from kb_doc_shares where tenant_id = ${tenantId} and doc_id = ${first.id}
        and subject_id in (${people.bob.id}, ${groupId}, ${roomId})`.execute(tx);
      for (const [subject, subjectId, role] of shares) {
        await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id, role)
          values (${tenantId}, ${first.id}, ${subject}, ${subjectId}, ${role})`.execute(tx);
      }
    });
    await kb.pushSettings(tenantId, [{ type: 'kb_doc', id: first.id }]);
  };
  await t.test('a view share through a group lets its members read, not organize', async () => {
    await shareWithBob(['group', groupId, 'view']);
    for (const change of changes) await readsOnly(change);
  });
  await t.test('a view share through a group shows its members the document as read-only', async () => {
    await shareWithBob(['group', groupId, 'view']);
    await seesReadOnly();
  });
  await t.test('a view share through a channel lets its members read, not organize', async () => {
    await shareWithBob(['channel', roomId, 'view']);
    for (const change of changes) await readsOnly(change);
  });
  await t.test('a view share through a channel shows its members the document as read-only', async () => {
    await shareWithBob(['channel', roomId, 'view']);
    await seesReadOnly();
  });
  const organizes = async (who: Who) => {
    await putBack();
    assert.equal((await opened(who)).editable, true);
    await act(who, 'archive', { archived: true });
    await act(who, 'archive', { archived: false });
  };
  await t.test('an edit share through a group counts next to a view share to the same person', async () => {
    await shareWithBob(['user', people.bob.id, 'view'], ['group', groupId, 'edit']);
    await organizes('bob');
  });
  await t.test('an edit share through a channel counts next to a view share to the same person', async () => {
    await shareWithBob(['user', people.bob.id, 'view'], ['channel', roomId, 'edit']);
    await organizes('bob');
  });
  await t.test('a document share takes no role but view and edit', async () => {
    await assert.rejects(withKbSync(db, tenantId, (tx) => sql`insert into kb_doc_shares (tenant_id, doc_id, subject,
      subject_id, role) values (${tenantId}, ${first.id}, 'user', ${people.dave.id}, 'owner')`.execute(tx)),
    { code: '23514', constraint: 'kb_doc_shares_role_check' });
  });
  // The same person and the same requests as in the refusals above, so the role is all that refused them.
  await t.test('an edit share lets its recipient save, restore and move the document', async () => {
    await shareWithBob(['user', people.bob.id, 'edit']);
    await putBack();
    for (const [, route, body, method] of changes.slice(3)) {
      assert.equal(kbDocSaved.parse(await act('bob', route, body, method)).changed, true, route);
    }
  });
  await shareWithBob(['user', people.bob.id, 'view']);
  await t.test('an outer channel member without a share organizes the document', async () => {
    const joined = await call('alice', '/channels/' + channelId + '/members', { user_id: people.erin.id });
    assert.equal(joined.status, 201, JSON.stringify(joined.json));
    const others = await withKbSync(db, tenantId, async (tx) => (await sql`select subject, subject_id from kb_doc_shares
      where tenant_id = ${tenantId} and doc_id = ${first.id} and subject_id not in (${people.alice.id}, ${people.bob.id})`
      .execute(tx)).rows);
    assert.deepEqual(others, [], 'no share reaches Erin');
    await organizes('erin');
  });
  await putBack();

  // Alice's channel membership grants its own management rights even with a view share.
  await act('alice', 'archive', { archived: true });
  await act('alice', 'archive', { archived: false });
  await withKbSync(db, tenantId, (tx) => sql`update kb_doc_shares set role = 'edit'
    where tenant_id = ${tenantId} and doc_id = ${first.id} and subject = 'user' and subject_id = ${people.bob.id}`.execute(tx));
  const shared = await call('bob', at);
  assert.equal(shared.status, 200, JSON.stringify(shared.json));
  assert.equal(kbDocDetail.parse(shared.json).editable, true);
  await act('bob', 'archive', { archived: true });
  await act('bob', 'archive', { archived: false });
  await act('bob', 'trash', {});
  assert.ok(JSON.stringify((await call('bob', '/kb/trash?source_id=' + sourceId)).json).includes(first.id));
  assert.equal((await call('bob', at, undefined, 'DELETE')).status, 403, 'an edit share does not grant permanent deletion');
  await act('bob', 'untrash', {});
  await act('bob', 'rename', { path: '頻道/分享改名.md' });
  const end = await row();
  assert.deepEqual([end?.path, end?.archived, end?.trashed, end?.space_id], ['頻道/分享改名.md', false, false, first.space_id]);
  // A document Bob reads does not move into the channel's folder: he is outside the channel, so that folder answers
  // like one that does not exist.
  const notice = (await withKbSync(db, tenantId, async (tx) => (await sql<{ id: string; rev: number }>`select id, rev
    from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId} and path like '公開/%' and trashed_at is null
    and not archived order by id limit 1`.execute(tx)).rows.at(0)));
  assert.ok(notice);
  assert.equal((await call('bob', '/kb/docs/' + notice.id)).status, 200);
  const intoChannel = await call('bob', '/kb/docs/' + notice.id + '/move', { base_rev: notice.rev, space_id: first.space_id });
  assert.equal(intoChannel.status, 404, JSON.stringify(intoChannel.json));
  assert.equal(chatApiError.parse(intoChannel.json).error.code, 'NOT_FOUND');
});

void test('existing document shares keep their edit role after the database upgrade', async () => {
  const older = scratch + '_old';
  await sql.raw('create database ' + older).execute(cluster);
  const old = openDb(inScratch(adminUrl, older));
  try {
    const directory = new URL('../migrations/', import.meta.url);
    const files = (await readdir(directory)).filter((file) => file.endsWith('.sql') && file < '187').sort();
    await old.transaction().execute(async (tx) => {
      await sql`create table brain_ripple_migrations (name text primary key)`.execute(tx);
      for (const file of files) {
        await sql.raw(await readFile(new URL(file, directory), 'utf8')).execute(tx);
        await sql`insert into brain_ripple_migrations (name) values (${file})`.execute(tx);
      }
      const space = 'ksp_' + 'a'.repeat(24);
      await sql`insert into tenants (id, name) values ('tnt_old', 'Share upgrade fixture')`.execute(tx);
      await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
        values ('kbs_old', 'tnt_old', 'Notes', 'example/notes', 'main', 'usr_owner', 60, 'usr_owner')`.execute(tx);
      await sql`insert into kb_spaces (id, tenant_id, source_id, folder, awaiting_setup) values (${space}, 'tnt_old', 'kbs_old', 'Notes', true)`.execute(tx);
      await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
        values ('kbd_old', 'tnt_old', 'kbs_old', ${space}, 'Notes/sample.md', 'Sample', 'Fixture text', 'internal', 'internal',
          ${'a'.repeat(40)})`.execute(tx);
      await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id, via)
        values ('tnt_old', 'kbd_old', 'group', 'grp_readers', 'sync'),
          ('tnt_old', 'kbd_old', 'user', 'usr_mentioned', 'mention'),
          ('tnt_old', 'kbd_old', 'user', 'usr_requester', 'request')`.execute(tx);
    });
    runDbCli('migrate', inScratch(adminUrl, older));
    const { rows } = await sql<{ via: string; role: string }>`select via, role from kb_doc_shares
      where tenant_id = 'tnt_old' and doc_id = 'kbd_old' order by via`.execute(old);
    assert.deepEqual(rows, ['mention', 'request', 'sync'].map((via) => ({ via, role: 'edit' })));
    const inserted = await sql<{ role: string }>`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
      values ('tnt_old', 'kbd_old', 'channel', 'chn_notes') returning role`.execute(old);
    assert.deepEqual(inserted.rows, [{ role: 'edit' }]);
  } finally {
    await old.destroy();
    await sql.raw('drop database if exists ' + older + ' with (force)').execute(cluster);
  }
});

void test('another company reads and changes none of the documents, versions or folders (FORCE RLS)', async () => {
  const other = 'tnt_s5k02x_' + run;
  const outsider: DbSession = { tenantId: other, userId: people.alice.id };
  const tables = [
    { table: 'kb_docs', touch: sql`updated_at = updated_at` },
    { table: 'kb_revisions', touch: sql`created_at = created_at` },
    { table: 'kb_folders', touch: sql`path = path` },
  ];
  for (const { table, touch } of tables) {
    const count = (who: DbSession) => withKb(db, who, async (tx) => (await sql<{ n: number }>`
      select count(*)::int as n from ${sql.table(table)} where tenant_id = ${tenantId}`.execute(tx)).rows[0].n);
    assert.ok(await count(session('alice')) > 0, table + ': Alice sees her own company\'s rows');
    assert.equal(await count(outsider), 0, table + ': a person of another company sees none');
    // Even the sync writer of another company reads and reaches no row here.
    const writerSees = await withKbSync(db, other, async (tx) => (await sql<{ n: number }>`
      select count(*)::int as n from ${sql.table(table)} where tenant_id = ${tenantId}`.execute(tx)).rows[0].n);
    assert.equal(writerSees, 0, table + ': another company\'s sync writer reads none');
    const changed = await withKbSync(db, other, async (tx) => (await sql`update ${sql.table(table)} set ${touch}
      where tenant_id = ${tenantId} returning 1`.execute(tx)).rows.length);
    assert.equal(changed, 0, table + ': another company\'s sync writer changes none');
  }
  // Nor writes a row into this company.
  await assert.rejects(withKbSync(db, other, (tx) => sql`insert into kb_folders (id, tenant_id, source_id, space_id, path)
    values (${'kbf_' + randomUUID().replaceAll('-', '').slice(0, 24)}, ${tenantId}, ${sourceId}, 'kbsp_x', '越界')`.execute(tx)),
  /row-level security/);
  await assert.rejects(withKbSync(db, other, (tx) => sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body,
    origin, authored_at) values (${tenantId}, 'kbd_x', 99, 'x.md', 'x', 'x', 'sync', now())`.execute(tx)), /row-level security/);
});

void test('a guest who owns the personal space a document moved into does not read its 極機密 version from before', async () => {
  const moved = await kbDoc('公開/轉公開.md');
  const personal = await kbSpace('個人');
  await withKbSync(db, tenantId, async (tx) => {
    await sql`update kb_spaces set owner_id = ${people.dave.id} where tenant_id = ${tenantId} and id = ${personal}`.execute(tx);
    await sql`update kb_docs set space_id = ${personal} where tenant_id = ${tenantId} and id = ${moved.id}`.execute(tx);
  });
  await kb.pushSettings(tenantId, [{ type: 'kb_space', id: personal }, { type: 'kb_doc', id: moved.id }]);
  const first = await withKbSync(db, tenantId, async (tx) => (await sql<{ declared_level: string; space_id: string }>`
    select declared_level, space_id from kb_revisions where tenant_id = ${tenantId} and doc_id = ${moved.id} and rev = 1`
    .execute(tx)).rows.at(0));
  assert.ok(first && first.space_id !== personal, 'version 1 was written before the move, in another space');
  for (const asRole of [withKb, withSession]) {
    const revs = await asRole(db, session('dave'), async (tx) => (await sql<{ rev: number }>`select rev from kb_revisions
      where tenant_id = ${tenantId} and doc_id = ${moved.id} order by rev`.execute(tx)).rows.map((row) => row.rev));
    assert.ok(!revs.includes(1), `${asRole === withKb ? 'knowledge' : 'app'} role: Dave does not see version 1`);
  }
  const old = await call('dave', '/kb/docs/' + moved.id + '/revisions/1');
  assert.equal(old.status, 404);
  assert.ok(!JSON.stringify(old.json).includes('極機密的第一版'));
});

void test('a person cleared for every level reads no version of a document they cannot read', async () => {
  const personal = await kbSpace('個人');
  const held = await kbDoc('公開/轉公開.md');
  await withKbSync(db, tenantId, (tx) => sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin,
    commit, authored_at) values (${tenantId}, ${held.id}, 900, '個人/轉公開.md', '轉公開', '假資料：個人空間裡寫的版本。', 'sync',
    ${'a'.repeat(40)}, now())`.execute(tx));
  const written = await withKbSync(db, tenantId, async (tx) => (await sql<{ doc_id: string; rev: number }>`
    select r.doc_id, r.rev from kb_revisions r join kb_docs d on d.tenant_id = r.tenant_id and d.id = r.doc_id
    where r.tenant_id = ${tenantId} and d.space_id = ${personal} and r.space_id = ${personal}`.execute(tx)).rows);
  assert.ok(written.length > 0, 'versions written in the personal space exist');
  const docs = [...new Set(written.map((row) => row.doc_id))];
  for (const asRole of [withKb, withSession]) {
    const seen = await asRole(db, session('alice'), async (tx) => (await sql<{ rev: number }>`select rev from kb_revisions
      where tenant_id = ${tenantId} and doc_id in (${sql.join(docs)})`.execute(tx)).rows);
    assert.equal(seen.length, 0, `${asRole === withKb ? 'knowledge' : 'app'} role: Alice reads no version`);
  }
  for (const doc of docs) assert.equal((await call('alice', '/kb/docs/' + doc + '/revisions/1')).status, 404);
});

void test('a project space: only the project\'s people see its folders and versions, and the level still applies', async () => {
  const space = '內部';
  const set = (setting: object) =>
    saveSpace((path, body, method) => call('alice', path, body, method), sourceId, { ...setting, folder: space });
  const created = await call('alice', '/org-units', { kind: 'project', name: 's5k02 假專案 ' + run, lead_user_id: people.bob.id,
    member_ids: [people.dave.id] });
  assert.equal(created.status, 201);
  const unit = orgUnitDetail.parse(created.json).id;
  const spaceId = await kbSpace(space);
  // Versions by the space they were written in, not by path: option 2 above moved 搬家.md to 公開 and kept its path.
  const sees = async (who: Who) => ({
    folder: (await folders(who)).includes(space),
    versions: await withKb(db, session(who), async (tx) => (await sql<{ n: number }>`select count(*)::int as n
      from kb_revisions where tenant_id = ${tenantId} and space_id = ${spaceId}`.execute(tx)).rows[0].n) > 0,
  });
  const yes = { folder: true, versions: true };
  const no = { folder: false, versions: false };
  assert.equal((await set({ kind: 'unit', unit_id: unit, classification: 'internal' })).status, 200);
  assert.deepEqual(await sees('bob'), yes, 'the lead, at the level');
  assert.deepEqual(await sees('dave'), no, 'in the project, but a guest is below internal');
  assert.deepEqual(await sees('alice'), no, 'core, not in the project');
  // Without the level in the way, membership alone decides the folder.
  assert.equal((await set({ kind: 'unit', unit_id: unit, classification: 'public' })).status, 200);
  assert.equal((await folders('dave')).includes(space), true, 'a member at the level');
  assert.equal((await folders('alice')).includes(space), false, 'core still is not one of its people');
  await assert.rejects(withSystemTenant(db, tenantId, (tx) => sql`insert into org_unit_members (tenant_id, unit_id,
    member_kind, member_id, role, added_by) values (${tenantId}, ${unit}, 'agent', ${people.alice.id}, 'member',
    ${people.bob.id})`.execute(tx)), /not a company agent of this workspace/);
  assert.equal((await folders('alice')).includes(space), false, 'still not one of its people');
});

const bindProject = async (folder: string, lead: Who) => {
  // The notes in these folders go up to confidential, and a project takes no note above its own level.
  const created = await call('alice', '/org-units', { kind: 'project', name: 's5k03b ' + folder + ' ' + run,
    data_level: 'confidential', lead_user_id: people[lead].id, member_ids: [] });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const unit = orgUnitDetail.parse(created.json).id;
  const bound = await saveSpace((path, body, method) => call('alice', path, body, method), sourceId,
    { folder, kind: 'unit', unit_id: unit, classification: 'internal' });
  assert.equal(bound.status, 200, JSON.stringify(bound.json));
  return unit;
};
/** The version numbers the database itself shows this person, asked as both roles. */
const storedFor = async (who: Who, id: string) => {
  const [knowledge, appRole] = await Promise.all([withKb, withSession].map((asRole) => asRole(db, session(who), async (tx) =>
    (await sql<{ rev: number }>`select rev from kb_revisions where tenant_id = ${tenantId} and doc_id = ${id} order by rev`
      .execute(tx)).rows.map((row) => row.rev))));
  assert.deepEqual(knowledge, appRole, 'both roles see the same versions');
  return knowledge;
};
const upTo = (rev: number) => Array.from({ length: rev }, (_, index) => index + 1);
const saveAs = (who: Who, id: string, text: string, baseRev: number) =>
  call(who, '/kb/docs/' + id + '/body', { body: '# 路線圖\n\n假資料：' + text, base_rev: baseRev }, 'PUT');
/** Every way to the document and its versions answers 404, and the database shows no version. */
const shutOut = async (who: Who, id: string, rev: number) => {
  assert.equal((await call(who, '/kb/docs/' + id)).status, 404);
  assert.equal((await call(who, '/kb/docs/' + id + '/revisions')).status, 404);
  for (const old of upTo(rev)) assert.equal((await call(who, '/kb/docs/' + id + '/revisions/' + String(old))).status, 404);
  assert.equal((await saveAs(who, id, '不該存進去', rev)).status, 404);
  assert.equal((await call(who, '/kb/docs/' + id + '/restore', { rev: 1, base_rev: rev })).status, 404);
  assert.deepEqual(await storedFor(who, id), []);
};
let roadmapProject = '';
let projectDoc = '';

void test('someone outside the project reads no version of its document and saves nothing', async () => {
  roadmapProject = await bindProject('專案', 'bob');
  await bindProject('內部', 'alice');
  const { id, rev } = await kbDoc('專案/路線圖.md');
  projectDoc = id;
  assert.deepEqual(kbDocSaved.parse((await saveAs('bob', id, '專案裡寫的', rev)).json), { rev: rev + 1, changed: true });
  assert.deepEqual(await storedFor('bob', id), upTo(rev + 1), 'the lead reads every version');
  await shutOut('alice', id, rev + 1);
  // The database refuses on its own, without the API's check in front: no row to change, no version to add.
  const touched = await withSession(db, session('alice'), async (tx) => (await sql`update kb_docs set title = 'x'
    where id = ${id} returning 1`.execute(tx)).rows.length);
  assert.equal(touched, 0);
  await assert.rejects(withSession(db, session('alice'), (tx) => sql`insert into kb_revisions (tenant_id, doc_id, rev, path,
    title, body, origin, author_id, authored_at) values (${tenantId}, ${id}, 900, '專案/路線圖.md', 'x', 'x', 'edit',
    ${people.alice.id}, now())`.execute(tx)), /row-level security/);
  assert.equal((await kbDoc('專案/路線圖.md')).rev, rev + 1);
});

void test('a member of the project edits its document without a share', async () => {
  const reaching = await withKbSync(db, tenantId, async (tx) => (await sql`select subject, subject_id from kb_doc_shares
    where tenant_id = ${tenantId} and doc_id = ${projectDoc} and (subject <> 'user' or subject_id = ${people.bob.id})`
    .execute(tx)).rows);
  assert.deepEqual(reaching, [], 'no share reaches Bob');
  const read = await call('bob', '/kb/docs/' + projectDoc);
  assert.equal(read.status, 200, JSON.stringify(read.json));
  assert.equal(kbDocDetail.parse(read.json).editable, true);
});

void test('taken out of the project, a person reads none of its versions, not even the one they wrote', async () => {
  const { id, rev } = await kbDoc('專案/路線圖.md');
  const members = '/org-units/' + roadmapProject + '/members';
  assert.equal((await call('bob', members, { member_kind: 'user', member_id: people.alice.id, role: 'member' })).status, 201);
  assert.deepEqual(await storedFor('alice', id), upTo(rev), 'in the project she reads every version');
  assert.deepEqual(kbDocSaved.parse((await saveAs('alice', id, 'Alice 還在專案時寫的', rev)).json), { rev: rev + 1, changed: true });
  const removed = await call('bob', members + '/user/' + people.alice.id, undefined, 'DELETE');
  assert.ok(removed.status === 200 || removed.status === 204, String(removed.status));
  await shutOut('alice', id, rev + 1);
  assert.deepEqual(await storedFor('bob', id), upTo(rev + 1), 'the project still has her version');
});

void test('moved out of the project, its versions from there stay with the project\'s people', async () => {
  const { id, rev } = await kbDoc('專案/路線圖.md');
  const moveTo = async (folder: string) => {
    const space = await kbSpace(folder);
    await withKbSync(db, tenantId, (tx) => sql`update kb_docs set space_id = ${space}
      where tenant_id = ${tenantId} and id = ${id}`.execute(tx));
    await kb.pushSettings(tenantId, [{ type: 'kb_doc', id }]);
  };
  // Into Alice's project: she reads what is written there, and nothing from before. Bob is not in hers.
  await moveTo('內部');
  assert.deepEqual(await storedFor('alice', id), [], 'nothing was written in her project yet');
  assert.deepEqual(kbDocSaved.parse((await saveAs('alice', id, '搬到另一個專案後寫的', rev)).json), { rev: rev + 1, changed: true });
  assert.deepEqual(await storedFor('alice', id), [rev + 1]);
  assert.deepEqual(await listed('alice', id), [rev + 1]);
  for (const old of upTo(rev)) assert.equal((await call('alice', '/kb/docs/' + id + '/revisions/' + String(old))).status, 404);
  assert.equal((await call('alice', '/kb/docs/' + id + '/restore', { rev, base_rev: rev + 1 })).status, 404);
  await shutOut('bob', id, rev + 1);
  // Into the space everyone reads: each still reads only the versions of their own project, and the new one.
  await moveTo('公開');
  assert.deepEqual(kbDocSaved.parse((await saveAs('bob', id, '搬到公開空間後寫的', rev + 1)).json), { rev: rev + 2, changed: true });
  assert.deepEqual(await storedFor('alice', id), [rev + 1, rev + 2]);
  assert.deepEqual(await listed('alice', id), [rev + 2, rev + 1]);
  assert.deepEqual(await storedFor('bob', id), [...upTo(rev), rev + 2]);
  assert.equal((await call('bob', '/kb/docs/' + id + '/revisions/' + String(rev + 1))).status, 404);
});
