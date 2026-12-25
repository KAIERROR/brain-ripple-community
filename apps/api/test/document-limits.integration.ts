// How often a member stores a document, and how the versions count toward the 24 hours of a member and the total of a
// workspace (migrations/184-document-limits.sql). Runs in its own database, because the limits hold for the whole
// database.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { attachmentLimitMessages, storageUsage } from '@brain-ripple/contracts/attachments';
import { channelRecord } from '@brain-ripple/contracts/chat';
import type { KbChange } from '@brain-ripple/contracts/kb';
import { kbDocRenamed, kbDocSaved, kbLimitMessages, kbRevisionOrigin, kbShareToCompanyResult } from '@brain-ripple/contracts/kb';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { errorBody } from '../src/http.ts';
import { KbService } from '../src/kb.ts';
import { openApi } from '../src/openapi.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { openSpaces } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const server = openDb(adminUrl); // only to create and drop the scratch database
const scratch = 'br_doclim_' + randomUUID().replaceAll('-', '').slice(0, 12);
const inScratch = (value: string, database = scratch) => {
  const next = new URL(value);
  next.pathname = '/' + database;
  return next.toString();
};
let db: ReturnType<typeof openDb>;
let admin: ReturnType<typeof openDb>;
let syncDb: ReturnType<typeof openDb>;
let sync: AuthzSync;
let kb: KbService;
let app: ReturnType<typeof createApp>;

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_doclim_a_' + suffix;
const otherTenant = 'tnt_doclim_b_' + suffix;
// Alice and Bob share a workspace; Dave is in another one. Each has a personal space; "company" is everybody's.
type Person = 'alice' | 'bob' | 'dave';
const sessions: Record<Person, { tenantId: string; userId: string }> = {
  alice: { tenantId, userId: 'usr_doclim_alice_' + suffix },
  bob: { tenantId, userId: 'usr_doclim_bob_' + suffix },
  dave: { tenantId: otherTenant, userId: 'usr_doclim_dave_' + suffix },
};
const people = Object.keys(sessions) as Person[];
const hex = () => randomUUID().replaceAll('-', '');
const sources: Record<string, string> = { [tenantId]: 'kbs_doclim_a_' + suffix, [otherTenant]: 'kbs_doclim_b_' + suffix };
const spaces: Record<Person | 'company', string> = { alice: 'ksp_' + hex().slice(0, 24), bob: 'ksp_' + hex().slice(0, 24),
  dave: 'ksp_' + hex().slice(0, 24), company: 'ksp_' + hex().slice(0, 24) };
const bridge = 'brg_doclim_' + suffix;
const plenty = 1_000_000;
let channelId = '';

const buckets: RateBucket[] = ['post', 'upload', 'document', 'create', 'member', 'read', 'agent', 'search'];
const relaxed = () => Object.fromEntries(buckets.map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const appWith = (rateLimits: ReturnType<typeof relaxed>) => createApp(db,
  (request) => Promise.resolve(Object.entries(sessions).find(([name]) => name === request.headers.get('cookie'))?.[1] ?? null),
  audit, { authzSync: sync, rateLimits, bridgeTokenPepper: 'doclim-' + suffix, kb });

const migrate = (database = scratch) => spawnSync(process.execPath,
  ['--experimental-strip-types', 'src/db-cli.ts', 'migrate'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, ATTACHMENT_MEMBER_DAILY_MIB: '', ATTACHMENT_WORKSPACE_MIB: '',
      DATABASE_MIGRATION_URL: inScratch(adminUrl, database) },
    encoding: 'utf8',
  });

type LimitCode = keyof typeof kbLimitMessages;
const limitCodes = ['UPLOAD_LIMIT_MEMBER', 'UPLOAD_LIMIT_WORKSPACE'] as const;
interface Answer { status: number; json: unknown }
/** The whole answer is fixed: it tells which limit, and no amount of anybody's. */
const refusal = (code: LimitCode): Answer => ({ status: 422, json: errorBody(code, kbLimitMessages[code]) });

async function call(who: Person, method: string, path: string, body?: object, target = app): Promise<Answer> {
  const response = await target.request('/api' + path, {
    method, headers: { cookie: who, ...(body && { 'content-type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text === '' ? null : JSON.parse(text) as unknown };
}

const setLimits = (member: number, workspace: number) => sql`update attachment_limits
  set member_daily_bytes = ${member}, workspace_bytes = ${workspace}`.execute(admin);
/** Sets the one limit that answers `code`; the other one is out of the way. */
const setLimit = (code: LimitCode, bytes: number) =>
  code === 'UPLOAD_LIMIT_MEMBER' ? setLimits(bytes, plenty) : setLimits(plenty, bytes);

/** What counts now: the 24 hours of `who`, and their workspace with files and versions measured from the text itself. */
async function usage(who: Person) {
  const { tenantId: tenant, userId } = sessions[who];
  const row = (await sql<{ day: string; workspace: string }>`select
    (select coalesce(sum(bytes), 0) from attachment_uploads where tenant_id = ${tenant} and owner_id = ${userId}
      and uploaded_at > now() - interval '24 hours')::text as day,
    ((select coalesce(sum(size), 0) from channel_files where tenant_id = ${tenant})
      + (select coalesce(sum(octet_length(path) + octet_length(title) + octet_length(body)), 0) from kb_revisions
        where tenant_id = ${tenant}))::text as workspace`.execute(admin)).rows[0];
  return { day: Number(row.day), workspace: Number(row.workspace) };
}

/** Every document, version, folder and source as they are, to show that a refusal changed none of them. */
async function contents() {
  const rows = async (query: ReturnType<typeof sql>) => (await query.execute(admin)).rows;
  return {
    docs: await rows(sql`select id, space_id, path, title, body, rev, archived, trashed_at::text as trashed, data_level,
      commit, origin_doc_id from kb_docs order by id`),
    versions: await rows(sql`select doc_id, rev, path, body, origin from kb_revisions order by doc_id, rev`),
    folders: await rows(sql`select source_id, path from kb_folders order by source_id, path`),
    sources: await rows(sql`select id, canonical, head_commit, last_synced_at::text as synced from kb_sources order by id`),
  };
}

interface Doc { id: string; path: string; title: string; rev: number }
let numbered = 0;
/** A document in the person's own space, with no version yet, so it counts for nothing. */
async function newDoc(who: Person, body = ''): Promise<Doc> {
  numbered += 1;
  const tenant = sessions[who].tenantId;
  const title = 'note-' + String(numbered).padStart(3, '0');
  const doc = { id: 'kbd_' + hex(), path: 'p-' + who + '/' + title + '.md', title, rev: 1 };
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit,
      rev, links_rev)
    values (${doc.id}, ${tenant}, ${sources[tenant]}, ${spaces[who]}, ${doc.path}, ${title}, ${body}, 'internal', 'internal',
      ${'0'.repeat(40)}, 1, 1)`.execute(admin);
  const object = { type: 'kb_doc', id: doc.id } as const;
  await sync.markPendingCommitted(tenant, object);
  assert.equal(await sync.flush(tenant, [object]), true);
  return doc;
}

const versionSize = (path: string, title: string, body: string) => Buffer.byteLength(path + title + body);
/** A new text for the document, so that its next version is exactly `size` bytes. */
function textOf(doc: Doc, size: number) {
  const length = size - versionSize(doc.path, doc.title, '');
  assert.ok(length > 0, 'the path and the title alone are larger');
  return String.fromCharCode(97 + doc.rev % 26).repeat(length);
}

/** Changes a document through the API, and keeps its new version number for the next change. */
async function change(who: Person, doc: Doc, method: string, action: string, body: object, target = app) {
  const answer = await call(who, method, '/kb/docs/' + doc.id + '/' + action, { base_rev: doc.rev, ...body }, target);
  if (answer.status === 200) doc.rev = kbDocSaved.parse(answer.json).rev;
  return answer;
}
const save = (who: Person, doc: Doc, size: number, target = app) =>
  change(who, doc, 'PUT', 'body', { body: textOf(doc, size) }, target);
async function saved(who: Person, doc: Doc, size: number) {
  const answer = await save(who, doc, size);
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
}
/** Deletes a document for good: the trash first (one more version), then the delete. */
async function purge(who: Person, doc: Doc) {
  assert.equal((await change(who, doc, 'POST', 'trash', {})).status, 200);
  const answer = await call(who, 'DELETE', '/kb/docs/' + doc.id);
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
}

const share = (who: Person, doc: Doc) =>
  call(who, 'POST', '/kb/docs/' + doc.id + '/share-to-company', { space_id: spaces.company, data_level: 'internal' });
const sharedSize = (doc: Doc, body: string) => versionSize('company/' + doc.title + '.md', doc.title, body);

/** Uploads a text file of `size` bytes to the channel. */
async function upload(who: Person, size: number): Promise<Answer> {
  const form = new FormData();
  form.set('file', new File(['x'.repeat(size)], 'note.txt', { type: 'text/plain' }));
  const encoded = new Response(form);
  const body = await encoded.arrayBuffer();
  const response = await app.request('/api/channels/' + channelId + '/files', {
    method: 'POST', body, headers: { cookie: who, 'content-type': encoded.headers.get('content-type') ?? '',
      'content-length': String(body.byteLength) },
  });
  return { status: response.status, json: await response.json() as unknown };
}
const insertFile = (tx: DbTransaction, who: Person, size: number) => sql`insert into channel_files (id, tenant_id, channel_id,
    owner_id, name, mime_type, size, content)
  values (${'att_' + randomUUID()}, ${tenantId}, ${channelId}, ${sessions[who].userId}, 'note.txt', 'text/plain', ${size},
    ${Buffer.alloc(size, 'x')})`.execute(tx);

/** Stores a version with the API's database role, without the API. */
async function insertVersion(tx: DbTransaction, who: Person, doc: Doc, size: number) {
  const { tenantId: tenant, userId } = sessions[who];
  const body = textOf(doc, size);
  await sql`update kb_docs set body = ${body}, rev = ${doc.rev + 1}, updated_at = now()
    where tenant_id = ${tenant} and id = ${doc.id}`.execute(tx);
  await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
    values (${tenant}, ${doc.id}, ${doc.rev + 1}, ${doc.path}, ${doc.title}, ${body}, 'edit', ${userId}, now())`.execute(tx);
}

/** A source that GitHub still holds. Alice syncs it. */
async function newSource() {
  const id = 'kbs_doclim_' + hex().slice(0, 20);
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${id}, ${tenantId}, 'GitHub', ${'example/' + id}, 'main', ${sessions.alice.userId}, 60, ${sessions.alice.userId})`
    .execute(admin);
  return id;
}
const syncedSize = (path: string, body: string) =>
  versionSize(path, path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, ''), body);
const upsert = (path: string, body: string): KbChange => ({ op: 'upsert', path, content: body });

/** Alice presses sync (or import) and her Bridge sends the changes. Answers the step that publishes them. */
async function startSync(sourceId: string, head: string, changes: KbChange[], trigger: 'manual' | 'import' = 'manual') {
  assert.equal(await kb.triggerSync(sessions.alice, sourceId, trigger, (tx, outcome) => audit.record(tx, {
    tenantId, actorId: sessions.alice.userId, action: trigger === 'import' ? 'kb.import_requested' : 'kb.sync_triggered',
    objectId: sourceId, metadata: { outcome },
  })), 'waiting_bridge');
  await sql`update kb_sync_runs set status = 'queued' where source_id = ${sourceId} and status = 'waiting_bridge'`.execute(admin);
  const job = await kb.claim(sessions.alice, bridge);
  assert.ok(job);
  const runId = job.run_id;
  assert.equal(await kb.applyChanges(sessions.alice, bridge, runId, head, changes), changes.length);
  return async () => {
    assert.equal(await kb.complete(sessions.alice, bridge, runId, 'succeeded', head, null), true);
    return (await sql<{ run: string; why: string | null; source: string; shown: string | null; waiting: number }>`
      select r.status as run, r.error_kind as why, s.status as source, s.last_error as shown,
        (select count(*)::int from kb_sync_batches b where b.run_id = r.id) as waiting
      from kb_sync_runs r join kb_sources s on s.tenant_id = r.tenant_id and s.id = r.source_id
      where r.id = ${runId}`.execute(admin)).rows[0];
  };
}
const runSync = async (...input: Parameters<typeof startSync>) => (await startSync(...input))();
const succeeded = { run: 'succeeded', why: null, source: 'idle', shown: null, waiting: 0 };
const noRoom = { run: 'failed', why: 'workspace_full', source: 'failed', shown: 'workspace_full', waiting: 0 };

/**
 * Runs `first` as `who` and keeps its transaction open, starts `second`, and commits the first once the second waits for
 * a lock or has ended. Answers whether the second waited, and what it came to.
 */
async function overlapping<T>(who: Person, first: (tx: DbTransaction) => Promise<unknown>, second: () => Promise<T>) {
  let release!: () => void;
  let written!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const open = new Promise<void>((resolve) => { written = resolve; });
  const holding = withSession(db, sessions[who], async (tx) => {
    await first(tx);
    written();
    await released;
  });
  await Promise.race([open, holding]);
  const state = { ended: false, waited: false };
  const outcome = second().finally(() => { state.ended = true; });
  outcome.catch(() => undefined); // awaited below, after the first has committed
  try {
    const started = Date.now();
    while (!state.ended && !state.waited && Date.now() - started < 10_000) {
      const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`.execute(admin)).rows.at(0);
      state.waited = Number(waiting?.n) > 0;
      if (!state.waited) await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    release();
  }
  await holding;
  return { waited: state.waited, value: await outcome };
}

before(async () => {
  await sql.raw('create database ' + scratch).execute(server);
  const migrated = migrate();
  assert.equal(migrated.status, 0, migrated.stderr);
  db = openDb(inScratch(url));
  admin = openDb(inScratch(adminUrl));
  syncDb = openDb(inScratch(syncUrl), undefined, { max: 2, name: 'test sync pool' });
  sync = new AuthzSync(db, memoryAuthz(), undefined, { syncDb });
  kb = new KbService(db, sync, () => undefined);
  app = appWith(relaxed());
  await admin.transaction().execute(async (tx) => {
    for (const id of [tenantId, otherTenant]) {
      await sql`insert into tenants (id, name) values (${id}, ${id})`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${id}, ${id}, ${id}, now())`.execute(tx);
    }
    for (const who of people) {
      const { tenantId: tenant, userId } = sessions[who];
      const first = who !== 'bob';
      await tx.insertInto('user').values({ id: userId, name: userId, email: userId + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenant, userId, role: first ? 'admin' : 'member',
        createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${first ? 'core' : 'inner'}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenant} and user_id = ${userId}`.execute(tx);
    }
    // One source per workspace that lives here, where people edit.
    for (const [tenant, owner] of [[tenantId, 'alice'], [otherTenant, 'dave']] as const) {
      await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by, canonical,
          imported_at, imported_commit)
        values (${sources[tenant]}, ${tenant}, 'Imported', 'example/documents', 'main', ${sessions[owner].userId}, 60,
          ${sessions[owner].userId}, 'postgres', now(), ${'0'.repeat(40)})`.execute(tx);
    }
    for (const who of people) {
      const { tenantId: tenant, userId } = sessions[who];
      await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
        values (${spaces[who]}, ${tenant}, ${sources[tenant]}, ${'p-' + who}, 'personal', ${userId}, true)`.execute(tx);
    }
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
      values (${spaces.company}, ${tenantId}, ${sources[tenantId]}, 'company', 'tenant', 'internal', true)`.execute(tx);
    await openSpaces(tx, tenantId, [spaces.alice, spaces.bob, spaces.company]);
    await openSpaces(tx, otherTenant, [spaces.dave]);
  });
  for (const id of [tenantId, otherTenant]) {
    const own = id === otherTenant ? [spaces.dave] : [spaces.alice, spaces.bob, spaces.company];
    const objects = [{ type: 'tenant' as const, id }, ...own.map((space) => ({ type: 'kb_space' as const, id: space }))];
    for (const object of objects) await sync.markPendingCommitted(id, object);
    assert.equal(await sync.flush(id, objects), true);
  }
  const channel = await call('alice', 'POST', '/channels', { name: 'doclim', member_ids: [sessions.bob.userId] });
  assert.equal(channel.status, 201, JSON.stringify(channel.json));
  channelId = channelRecord.parse(channel.json).id;
});

async function clearAll() {
  await sql`delete from kb_docs`.execute(admin); // with their versions
  await sql`delete from kb_folders`.execute(admin);
  await sql`delete from channel_files`.execute(admin);
  await sql`delete from attachment_uploads`.execute(admin);
}

beforeEach(async () => {
  await clearAll();
  // So the first version of a workspace is covered too, when it has no row to lock yet.
  await sql`delete from attachment_upload_locks`.execute(admin);
  await setLimits(plenty, plenty);
});

after(async () => {
  await Promise.all([db.destroy(), admin.destroy(), syncDb.destroy()]);
  await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(server);
  await server.destroy();
});

void test('a member saves up to the daily limit, is refused after it, and saves again a day later', async () => {
  await setLimits(300, plenty);
  const doc = await newDoc('alice');
  for (let count = 0; count < 3; count += 1) await saved('alice', doc, 100);
  const intact = await contents();
  assert.deepEqual(await save('alice', doc, 40), refusal('UPLOAD_LIMIT_MEMBER'));
  assert.deepEqual(await contents(), intact);
  assert.deepEqual(await usage('alice'), { day: 300, workspace: 300 });
  // Everybody has their own day.
  await saved('bob', await newDoc('bob'), 300);
  const setAge = (hours: number) => sql`update attachment_uploads
    set uploaded_at = now() - ${hours}::integer * interval '1 hour'`.execute(admin);
  await setAge(23);
  assert.deepEqual(await save('alice', doc, 40), refusal('UPLOAD_LIMIT_MEMBER'));
  await setAge(24);
  await saved('alice', doc, 300);
  assert.deepEqual(await save('alice', doc, 40), refusal('UPLOAD_LIMIT_MEMBER'));
});

void test('document versions and uploaded files fill one workspace total together', async () => {
  await setLimits(plenty, 200);
  const doc = await newDoc('alice');
  assert.equal((await upload('bob', 60)).status, 201);
  await saved('alice', doc, 100);
  assert.deepEqual(await save('alice', doc, 41), refusal('UPLOAD_LIMIT_WORKSPACE'));
  assert.deepEqual(await upload('bob', 41), { status: 422,
    json: errorBody('UPLOAD_LIMIT_WORKSPACE', attachmentLimitMessages.UPLOAD_LIMIT_WORKSPACE) });
  await saved('alice', doc, 40);
  assert.deepEqual(await upload('bob', 1), { status: 422,
    json: errorBody('UPLOAD_LIMIT_WORKSPACE', attachmentLimitMessages.UPLOAD_LIMIT_WORKSPACE) });
  assert.deepEqual(await usage('alice'), { day: 140, workspace: 200 });
  // Another workspace has its own room.
  await saved('dave', await newDoc('dave'), 200);
});

void test('document versions and uploaded files share one daily amount of a member', async () => {
  await setLimits(100, plenty);
  const doc = await newDoc('alice');
  assert.equal((await upload('alice', 60)).status, 201);
  assert.deepEqual(await save('alice', doc, 41), refusal('UPLOAD_LIMIT_MEMBER'));
  await saved('alice', doc, 40);
  assert.deepEqual(await upload('alice', 1), { status: 422,
    json: errorBody('UPLOAD_LIMIT_MEMBER', attachmentLimitMessages.UPLOAD_LIMIT_MEMBER) });
});

// Every other change that stores a version: what comes before it, the request, and the size of the version.
// `limits`: the ones that refuse it, when not both.
const otherChanges: { name: string; first?: string; action: string; body: object; size: number;
  limits?: readonly LimitCode[] }[] = [
  { name: 'restore', action: 'restore', body: { rev: 2 }, size: 100 },
  { name: 'archive', action: 'archive', body: { archived: true }, size: 120 },
  { name: 'leave the archive', first: 'archive', action: 'archive', body: { archived: false }, size: 120 },
  { name: 'trash', action: 'trash', body: {}, size: 120, limits: ['UPLOAD_LIMIT_MEMBER'] },
  { name: 'leave the trash', first: 'trash', action: 'untrash', body: {}, size: 120 },
  { name: 'move', action: 'move', body: { space_id: spaces.alice, path: 'p-alice/moved-01.md' }, size: 120 },
  { name: 'rename', action: 'rename', body: { path: 'p-alice/named-01.md' }, size: 120 },
];
for (const { name, first, action, body, size, limits } of otherChanges) {
  void test('every change that stores a version counts in full and is undone without room: ' + name, async () => {
    for (const code of limits ?? limitCodes) {
      await clearAll();
      await setLimits(plenty, plenty);
      const doc = await newDoc('alice');
      await saved('alice', doc, 100);
      await saved('alice', doc, 120);
      if (first) {
        const prepared = await change('alice', doc, 'POST', first, first === 'archive' ? { archived: true } : {});
        assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
      }
      const fits = (await usage('alice')).day + size;
      const intact = await contents();
      await setLimit(code, fits - 1);
      assert.deepEqual(await change('alice', doc, 'POST', action, body), refusal(code));
      assert.deepEqual(await contents(), intact);
      await setLimit(code, fits);
      const answer = await change('alice', doc, 'POST', action, body);
      assert.equal(answer.status, 200, JSON.stringify(answer.json));
      assert.deepEqual(await usage('alice'), { day: fits, workspace: fits });
    }
  });
}

/** Gives a document that another one links to a new name with `store`: the versions of both count, or neither is stored. */
async function countsWhatItRewrites(store: (target: Doc, path: string) => Promise<Answer>) {
  for (const code of limitCodes) {
    await clearAll();
    await setLimits(plenty, plenty);
    const text = 'The document with the old name.';
    const target = await newDoc('alice', text);
    const linking = await newDoc('alice');
    const linked = await change('alice', linking, 'PUT', 'body', { body: 'See [[' + target.title + ']] for more.' });
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    const named = (name: string) => store(target, 'p-alice/' + name + '.md');
    const start = (await usage('alice')).day;
    const first = await named('name-001');
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(kbDocRenamed.parse(first.json).updated, [linking.id]);
    // Both documents count. The names are equally long, so the next one takes as much as this one.
    const used = await usage('alice');
    const each = versionSize('p-alice/name-001.md', 'name-001', text)
      + versionSize(linking.path, linking.title, 'See [[name-001]] for more.');
    assert.deepEqual(used, { day: start + each, workspace: start + each });
    const intact = await contents();
    await setLimit(code, used.day + each - 1);
    assert.deepEqual(await named('name-002'), refusal(code));
    assert.deepEqual(await contents(), intact);
    await setLimit(code, used.day + each);
    assert.equal((await named('name-002')).status, 200);
    assert.deepEqual(await usage('alice'), { day: used.day + each, workspace: used.day + each });
  }
}

void test('a rename counts every document it rewrites, and without room for all of them changes none', () =>
  countsWhatItRewrites((target, path) => change('alice', target, 'POST', 'rename', { path })));

void test('a move under a new file name counts every document it rewrites, and without room for all of them changes none', () =>
  countsWhatItRewrites((target, path) => change('alice', target, 'POST', 'move', { space_id: spaces.alice, path })));

void test('the API description gives a move the refusals of the limits, and the documents that follow a new name', () => {
  type Answers = Partial<Record<string, { content?: { 'application/json': { schema: unknown } } }>>;
  const paths = openApi().paths as Partial<Record<string, { post?: { responses: Answers } }>>;
  const answers = (action: string) => paths['/api/kb/docs/{id}/' + action]?.post?.responses ?? {};
  for (const status of ['422', '429']) {
    assert.ok(answers('move')[status], status);
    assert.deepEqual(answers('move')[status], answers('rename')[status], status);
  }
  const moved = JSON.stringify(answers('move')['200']?.content?.['application/json'].schema);
  assert.match(moved, /"updated":/);
  assert.match(moved, /"not_updated":/);
});

const sharedCopies = [
  ['UPLOAD_LIMIT_MEMBER', 'a copy shared with the company counts for the day of the person who shares it'],
  ['UPLOAD_LIMIT_WORKSPACE', 'a copy shared with the company counts for the total of the workspace'],
] as const;
for (const [code, name] of sharedCopies) {
  void test(name, async () => {
    const text = 'Shared with the company.';
    const doc = await newDoc('alice', text);
    const size = sharedSize(doc, text);
    const intact = await contents();
    await setLimit(code, size - 1);
    assert.deepEqual(await share('alice', doc), refusal(code));
    assert.deepEqual(await contents(), intact);
    await setLimit(code, size);
    const first = await share('alice', doc);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.deepEqual(await usage('alice'), { day: size, workspace: size });

    // Sharing the changed original again adds a version to the copy.
    await setLimits(plenty, plenty);
    await saved('alice', doc, 100);
    const fits = size + 100 + sharedSize(doc, 'b'.repeat(100 - versionSize(doc.path, doc.title, '')));
    const shared = await contents();
    await setLimit(code, fits - 1);
    assert.deepEqual(await share('alice', doc), refusal(code));
    assert.deepEqual(await contents(), shared);
    await setLimit(code, fits);
    const second = await share('alice', doc);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.deepEqual(await usage('alice'), { day: fits, workspace: fits });
    assert.deepEqual(await usage('bob'), { day: 0, workspace: fits });
  });
}

void test('deleting a document or a company copy gives its room back to the workspace and never to the day', async () => {
  const own = await newDoc('alice');
  await saved('alice', own, 200);
  await purge('alice', own);
  const text = 'Shared with the company.';
  const doc = await newDoc('alice', text);
  const answer = await share('alice', doc);
  assert.equal(answer.status, 201, JSON.stringify(answer.json));
  const copy = kbShareToCompanyResult.parse(answer.json);
  await purge('alice', { ...doc, id: copy.copy_id, rev: copy.rev });
  const day = 400 + 2 * sharedSize(doc, text);
  assert.deepEqual(await usage('alice'), { day, workspace: 0 });
  await setLimits(day, 100);
  assert.deepEqual(await save('alice', doc, 40), refusal('UPLOAD_LIMIT_MEMBER'));
  await saved('bob', await newDoc('bob'), 100);
});

void test('in a full workspace a document still goes to the trash, and deleting it for good makes room again', async () => {
  const [large, small] = [await newDoc('alice'), await newDoc('alice')];
  await saved('alice', large, 100);
  await saved('alice', small, 50);
  await setLimits(plenty, 150);
  const trashed = await change('alice', large, 'POST', 'trash', {});
  assert.deepEqual(trashed, { status: 200, json: { rev: 3, changed: true } });
  // The version counts like any other, so the workspace is over its total now and still takes nothing else.
  assert.deepEqual(await usage('alice'), { day: 250, workspace: 250 });
  assert.deepEqual(await save('alice', small, 40), refusal('UPLOAD_LIMIT_WORKSPACE'));
  const gone = await call('alice', 'DELETE', '/kb/docs/' + large.id);
  assert.equal(gone.status, 200, JSON.stringify(gone.json));
  assert.deepEqual(await usage('alice'), { day: 250, workspace: 50 });
  await saved('alice', small, 100);
  assert.deepEqual(await usage('alice'), { day: 350, workspace: 150 });
});

void test('in a full workspace a document does not leave the trash, and no other change is let through like the trash', async () => {
  const [kept, stored, trashed] = [await newDoc('alice'), await newDoc('alice'), await newDoc('alice')];
  for (const doc of [kept, stored, trashed]) await saved('alice', doc, 100);
  assert.equal((await change('alice', stored, 'POST', 'archive', { archived: true })).status, 200);
  assert.equal((await change('alice', trashed, 'POST', 'trash', {})).status, 200);
  await setLimits(plenty, (await usage('alice')).workspace);
  const intact = await contents();
  const others: [string, Doc, string, object][] = [
    ['leave the trash', trashed, 'untrash', {}],
    ['archive', kept, 'archive', { archived: true }],
    ['leave the archive', stored, 'archive', { archived: false }],
    ['rename', kept, 'rename', { path: 'p-alice/named-02.md' }],
    ['move', kept, 'move', { space_id: spaces.alice, path: 'p-alice/moved-02.md' }],
  ];
  for (const [name, doc, action, body] of others) {
    assert.deepEqual(await change('alice', doc, 'POST', action, body), refusal('UPLOAD_LIMIT_WORKSPACE'), name);
  }
  assert.deepEqual(await contents(), intact);
});

void test('the trash does not pass the daily limit of the person, in a full workspace or not', async () => {
  const doc = await newDoc('alice');
  await saved('alice', doc, 100);
  const intact = await contents();
  for (const workspace of [plenty, 100]) {
    await setLimits(199, workspace);
    assert.deepEqual(await change('alice', doc, 'POST', 'trash', {}), refusal('UPLOAD_LIMIT_MEMBER'));
  }
  assert.deepEqual(await contents(), intact);
  assert.deepEqual(await usage('alice'), { day: 100, workspace: 100 });
});

void test('in a full workspace the database takes a trash version only of a document as it is, and only outside the trash', async () => {
  const body = 'The text as it is.';
  const doc = await newDoc('alice', body);
  const version = (rev: number, changed: { path?: string; title?: string; body?: string } = {}) => {
    const { path, title, body: text } = { path: doc.path, title: doc.title, body, ...changed };
    return sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
      values (${tenantId}, ${doc.id}, ${rev}, ${path}, ${title}, ${text}, 'trash', ${sessions.alice.userId}, now())`;
  };
  await setLimits(plenty, 1);
  const intact = await contents();
  // With the API's database role, without the API.
  for (const changed of [{ body: 'Another text.' }, { title: 'another' }, { path: 'p-alice/another.md' }]) {
    await assert.rejects(withSession(db, sessions.alice, (tx) => version(2, changed).execute(tx)), { code: 'BR002' },
      'another ' + Object.keys(changed).join());
  }
  assert.deepEqual(await contents(), intact);
  await withSession(db, sessions.alice, (tx) => version(2).execute(tx));
  // The API's role may not write this one at all, so the owner does.
  await sql`update kb_docs set trashed_at = now(), trashed_by = ${sessions.alice.userId} where id = ${doc.id}`.execute(admin);
  await assert.rejects(withSession(db, sessions.alice, (tx) => version(3).execute(tx)), { code: '42501' });
  await assert.rejects(version(3).execute(admin), { code: 'BR002' });
});

void test('of two saves at the same time that fit only one by one, the second is refused', async () => {
  // One person, two documents.
  const [one, two] = [await newDoc('alice'), await newDoc('alice')];
  await setLimits(150, plenty);
  assert.deepEqual(await overlapping('alice', (tx) => insertVersion(tx, 'alice', one, 100), () => save('alice', two, 100)),
    { waited: true, value: refusal('UPLOAD_LIMIT_MEMBER') });
  assert.deepEqual(await usage('alice'), { day: 100, workspace: 100 });
  // Two people of one workspace.
  const theirs = await newDoc('bob');
  await setLimits(plenty, 250);
  assert.deepEqual(await overlapping('alice', (tx) => insertVersion(tx, 'alice', two, 100), () => save('bob', theirs, 100)),
    { waited: true, value: refusal('UPLOAD_LIMIT_WORKSPACE') });
  assert.deepEqual(await usage('bob'), { day: 0, workspace: 200 });
});

void test('of two people who share at the same time with room for one copy, the second is refused', async () => {
  const text = 'Shared with the company.';
  const [first, second] = [await newDoc('alice', text), await newDoc('bob', text)];
  const size = sharedSize(first, text);
  await setLimits(plenty, 2 * size - 1);
  assert.deepEqual(await overlapping('alice', (tx) => sql`select * from br_kb_share_to_company(${tenantId}, ${first.id},
    ${spaces.company}, 'internal', null::int, false)`.execute(tx), () => share('bob', second)),
  { waited: true, value: refusal('UPLOAD_LIMIT_WORKSPACE') });
  assert.deepEqual(await usage('bob'), { day: 0, workspace: size });
  const copies = await sql<{ origin_doc_id: string }>`select origin_doc_id from kb_docs
    where origin_doc_id is not null`.execute(admin);
  assert.deepEqual(copies.rows, [{ origin_doc_id: first.id }]);
});

void test('a sync counts for the workspace only, and without room for all of it changes nothing', async () => {
  // One byte for a day: whatever counted for Alice, who presses sync, would be refused.
  await setLimits(1, plenty);
  const source = await newSource();
  const [old, gone, next, added] = ['o'.repeat(100), 'g'.repeat(50), 'n'.repeat(200), 'a'.repeat(30)];
  assert.deepEqual(await runSync(source, 'a'.repeat(40), [upsert('docs/kept.md', old), upsert('docs/gone.md', gone)]), succeeded);
  assert.deepEqual(await usage('alice'),
    { day: 0, workspace: syncedSize('docs/kept.md', old) + syncedSize('docs/gone.md', gone) });

  // A changed, a new and a deleted document: what goes makes room for what comes, and one byte is missing.
  const update: KbChange[] = [upsert('docs/kept.md', next), upsert('more/new.md', added), { op: 'delete', path: 'docs/gone.md' }];
  const fits = syncedSize('docs/kept.md', old) + syncedSize('docs/kept.md', next) + syncedSize('more/new.md', added);
  const intact = await contents();
  await setLimits(1, fits - 1);
  const refused = await runSync(source, 'b'.repeat(40), update);
  assert.deepEqual(await contents(), intact);
  assert.deepEqual(refused, noRoom);

  await setLimits(1, fits);
  assert.deepEqual(await runSync(source, 'b'.repeat(40), update), succeeded);
  assert.deepEqual(await usage('alice'), { day: 0, workspace: fits });

  // With less room than is in use, a sync that only deletes still goes through.
  await setLimits(1, 1);
  assert.deepEqual(await runSync(source, 'c'.repeat(40), [{ op: 'delete', path: 'docs/kept.md' }]), succeeded);
  assert.deepEqual(await usage('alice'), { day: 0, workspace: syncedSize('more/new.md', added) });
});

void test('an import without room stays with GitHub, and counts for the workspace only once it fits', async () => {
  const source = await newSource();
  const files = [upsert('docs/one.md', 'One.'), upsert('docs/two.md', 'Two.')];
  const fits = syncedSize('docs/one.md', 'One.') + syncedSize('docs/two.md', 'Two.');
  const intact = await contents();
  await setLimits(1, fits - 1);
  const refused = await runSync(source, 'a'.repeat(40), files, 'import');
  assert.deepEqual(await contents(), intact);
  assert.deepEqual(refused, noRoom);
  await setLimits(1, fits);
  assert.deepEqual(await runSync(source, 'a'.repeat(40), files, 'import'), succeeded);
  assert.deepEqual(await usage('alice'), { day: 0, workspace: fits });
});

void test('a sync waits for an upload that takes the room first, and is refused', async () => {
  const source = await newSource();
  const size = syncedSize('docs/one.md', 'One.');
  await setLimits(plenty, 100 + size - 1);
  const publish = await startSync(source, 'a'.repeat(40), [upsert('docs/one.md', 'One.')]);
  assert.deepEqual(await overlapping('bob', (tx) => insertFile(tx, 'bob', 100), publish), { waited: true, value: noRoom });
  assert.deepEqual(await usage('alice'), { day: 0, workspace: 100 });
});

void test('storing documents has its own rate limit, one for every kind of change', async () => {
  const body = { base_rev: 1 };
  const requests: [string, string, object][] = [
    ['PUT', 'body', { ...body, body: 'x' }], ['POST', 'restore', { ...body, rev: 1 }],
    ['POST', 'archive', { ...body, archived: true }], ['POST', 'trash', body], ['POST', 'untrash', body],
    ['POST', 'move', { ...body, space_id: spaces.alice }], ['POST', 'rename', { ...body, path: 'p-alice/x.md' }],
    ['POST', 'share-to-company', { space_id: spaces.company, data_level: 'internal' }],
  ];
  const limited = appWith({ ...relaxed(), document: slidingWindowLimiter(requests.length, 60_000) });
  const ask = ([method, action, input]: typeof requests[number]) =>
    call('alice', method, '/kb/docs/kbd_none/' + action, input, limited);
  // A request counts whatever it comes to.
  for (const request of requests) assert.equal((await ask(request)).status, 404, request[1]);
  const tooOften = { status: 429, json: errorBody('RATE_LIMITED', '文件改得太頻繁，這次沒有存，請稍後再試。') };
  for (const request of requests) assert.deepEqual(await ask(request), tooOften, request[1]);
  const doc = await newDoc('alice');
  const intact = await contents();
  assert.deepEqual(await save('alice', doc, 100, limited), tooOften);
  assert.deepEqual(await contents(), intact);
  // Reading goes on, and so does everybody else.
  assert.equal((await call('alice', 'GET', '/kb/docs/' + doc.id, undefined, limited)).status, 200);
  assert.equal((await save('bob', await newDoc('bob'), 100, limited)).status, 200);
});

void test('the database counts a version by itself, and the API role cannot say how large it is', async () => {
  const doc = await newDoc('alice');
  const store = (size: number) => withSession(db, sessions.alice, (tx) => insertVersion(tx, 'alice', doc, size));
  for (const [code, dbCode] of [['UPLOAD_LIMIT_MEMBER', 'BR001'], ['UPLOAD_LIMIT_WORKSPACE', 'BR002']] as const) {
    await setLimit(code, 99);
    await assert.rejects(store(100), { code: dbCode });
  }
  assert.deepEqual(await usage('alice'), { day: 0, workspace: 0 });
  await assert.rejects(withSession(db, sessions.alice, (tx) => sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title,
      body, origin, author_id, authored_at, size)
    values (${tenantId}, ${doc.id}, 2, ${doc.path}, ${doc.title}, 'x', 'edit', ${sessions.alice.userId}, now(), 1)`.execute(tx)),
  { code: '428C9' });
});

void test('a database that already holds documents keeps them all and counts every kind of version of the last 24 hours', async () => {
  const older = scratch + '_old';
  await sql.raw('create database ' + older).execute(server);
  const old = openDb(inScratch(adminUrl, older));
  try {
    const directory = new URL('../migrations/', import.meta.url);
    const files = (await readdir(directory)).filter((file) => file.endsWith('.sql') && file < '184').sort();
    await old.transaction().execute(async (tx) => {
      await sql`create table brain_ripple_migrations (name text primary key)`.execute(tx);
      for (const file of files) {
        await sql.raw(await readFile(new URL(file, directory), 'utf8')).execute(tx);
        await sql`insert into brain_ripple_migrations (name) values (${file})`.execute(tx);
      }
    });
    // Every kind of version there is, each by its own person, with a size of its own, an hour old and 25 hours old.
    const versions = kbRevisionOrigin.options.flatMap((origin, index) => [1, 25].map((hours) => ({
      origin, hours, rev: 2 * index + (hours === 1 ? 2 : 1), body: '內文'.repeat(index + 1) + (hours === 1 ? '' : '舊'),
      author: origin === 'sync' || origin === 'import' ? null : 'usr_' + origin,
    })));
    const sizeOf = ({ body }: { body: string }) => versionSize('文件/a.md', 'a', body);
    // Every kind of file, as an upload left it: the file, and its size in the day of its owner.
    const uploads = [['attachments', 11], ['dm_files', 12], ['channel_files', 13]] as const;
    await old.transaction().execute(async (tx) => {
      await sql`insert into tenants (id, name) values ('tnt_old', 'old')`.execute(tx);
      // Only the versions and the files matter here, not the documents, the conversations and the people around them.
      await sql`set local session_replication_role = replica`.execute(tx);
      for (const version of versions) {
        await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at, commit,
            declared_level, space_id, created_at)
          values ('tnt_old', 'kbd_old', ${version.rev}, '文件/a.md', 'a', ${version.body}, ${version.origin}, ${version.author},
            now(), ${version.author === null ? '0'.repeat(40) : null}, 'internal', 'ksp_old',
            now() - ${version.hours}::integer * interval '1 hour')`.execute(tx);
      }
      const rest = {
        attachments: [sql`agent_id, data_level`, sql`'agt_old', 'internal'`],
        dm_files: [sql`dm_id`, sql`'dm_old'`],
        channel_files: [sql`channel_id`, sql`'chn_old'`],
      } as const;
      for (const [table, size] of uploads) {
        const [columns, values] = rest[table];
        await sql`insert into ${sql.table(table)} (id, tenant_id, owner_id, name, mime_type, size, content, ${columns})
          values (${'att_' + table}, 'tnt_old', ${'usr_' + table}, 'note.txt', 'text/plain', ${size}, ${Buffer.alloc(size, 'x')},
            ${values})`.execute(tx);
        await sql`insert into attachment_uploads (tenant_id, owner_id, bytes)
          values ('tnt_old', ${'usr_' + table}, ${size})`.execute(tx);
      }
    });
    const migrated = migrate(older);
    assert.equal(migrated.status, 0, migrated.stderr);
    const kept = await sql<{ rev: number; size: number }>`select rev, size from kb_revisions order by rev`.execute(old);
    assert.deepEqual(kept.rows, versions.map((version) => ({ rev: version.rev, size: sizeOf(version) }))
      .sort((one, two) => one.rev - two.rev));
    // Once each: what a person wrote in the last 24 hours, and the files that counted before.
    const counted = await sql<{ owner_id: string; bytes: string }>`select owner_id, bytes::text as bytes
      from attachment_uploads`.execute(old);
    const line = (owner: string, bytes: number | string) => owner + ' ' + String(bytes);
    assert.deepEqual(counted.rows.map((row) => line(row.owner_id, row.bytes)).sort(), [
      ...versions.flatMap((version) => version.author !== null && version.hours === 1 ? [line(version.author, sizeOf(version))] : []),
      ...uploads.map(([table, size]) => line('usr_' + table, size)),
    ].sort());
    // Every version and every file is in the total of the workspace, whoever wrote it and however old it is.
    const total = versions.reduce((sum, version) => sum + sizeOf(version), 0) + uploads.reduce((sum, [, size]) => sum + size, 0);
    await sql`update attachment_limits set workspace_bytes = ${total}`.execute(old);
    const answer = await sql<{ full: string | null; over: string | null }>`select
      br_attachment_refusal('tnt_old', 'usr_nobody', 0) as full, br_attachment_refusal('tnt_old', 'usr_nobody', 1) as over`.execute(old);
    assert.deepEqual(answer.rows, [{ full: null, over: 'workspace' }]);
  } finally {
    await old.destroy();
    await sql.raw('drop database if exists ' + older + ' with (force)').execute(server);
  }
});

// ---- One person's own total for the versions they made (208), and who uses the room ----

/** The person's total for versions; null puts back the default. Every test here sets it and puts it back. */
const setVersionLimit = (bytes: number | null) => (bytes === null
  ? sql`update attachment_limits set member_document_bytes = default`
  : sql`update attachment_limits set member_document_bytes = ${bytes}`).execute(admin);
async function withVersionLimit(bytes: number, check: () => Promise<void>) {
  await setVersionLimit(bytes);
  try {
    await check();
  } finally {
    await setVersionLimit(null);
  }
}
/** Every version `who` made, kept for good, measured from the text itself. */
const madeBy = async (who: Person) => Number((await sql<{ bytes: string }>`select
    coalesce(sum(octet_length(path) + octet_length(title) + octet_length(body)), 0)::text as bytes
  from kb_revisions where tenant_id = ${sessions[who].tenantId} and author_id = ${sessions[who].userId}`.execute(admin))
  .rows[0]?.bytes);
/** A document in the company space, which Alice and Bob both edit; nobody owns it. */
async function companyDoc(): Promise<Doc> {
  numbered += 1;
  const title = 'shared-' + String(numbered).padStart(3, '0');
  const doc = { id: 'kbd_' + hex(), path: 'company/' + title + '.md', title, rev: 1 };
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit,
      rev, links_rev)
    values (${doc.id}, ${tenantId}, ${sources[tenantId]}, ${spaces.company}, ${doc.path}, ${title}, '', 'internal', 'internal',
      ${'0'.repeat(40)}, 1, 1)`.execute(admin);
  const object = { type: 'kb_doc', id: doc.id } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  return doc;
}

void test('the versions a person made have a total of their own: over it nothing is stored, and only deleting for good frees it', () =>
  withVersionLimit(300, async () => {
    const doc = await newDoc('alice');
    for (let count = 0; count < 3; count += 1) await saved('alice', doc, 100);
    const intact = await contents();
    assert.deepEqual(await save('alice', doc, 40), refusal('DOCUMENT_LIMIT_MEMBER'));
    assert.deepEqual(await contents(), intact);
    // Not the day and not the workspace: both still have room.
    assert.deepEqual(await usage('alice'), { day: 300, workspace: 300 });
    assert.equal(await madeBy('alice'), 300);
    // It is her own total: Bob still saves.
    await saved('bob', await newDoc('bob'), 100);
    // Deleting the document for good takes its versions with it, and she saves again.
    await purge('alice', doc);
    assert.equal(await madeBy('alice'), 0);
    await saved('alice', await newDoc('alice'), 100);
  }));

void test('over the total of versions a document still goes to the trash, and only the trash passes', () =>
  withVersionLimit(200, async () => {
    const [trashed, kept] = [await newDoc('alice'), await newDoc('alice')];
    await saved('alice', trashed, 100);
    await saved('alice', kept, 100);
    assert.deepEqual(await change('alice', trashed, 'POST', 'trash', {}), { status: 200, json: { rev: 3, changed: true } });
    // The trash version counts like any other, so she is over her total now.
    assert.equal(await madeBy('alice'), 300);
    assert.deepEqual(await change('alice', kept, 'POST', 'archive', { archived: true }), refusal('DOCUMENT_LIMIT_MEMBER'));
    assert.deepEqual(await change('alice', trashed, 'POST', 'untrash', {}), refusal('DOCUMENT_LIMIT_MEMBER'));
    assert.deepEqual(await save('alice', kept, 40), refusal('DOCUMENT_LIMIT_MEMBER'));
  }));

void test('a version counts for the person who made it, not for whoever made the document', () =>
  withVersionLimit(150, async () => {
    const doc = await companyDoc();
    await setVersionLimit(1_000_000);
    await saved('alice', doc, 200);
    await setVersionLimit(150);
    // Alice is over her total; Bob, editing the same document, has his own.
    assert.deepEqual(await save('alice', doc, 40), refusal('DOCUMENT_LIMIT_MEMBER'));
    await saved('bob', doc, 100);
    await saved('bob', doc, 50);
    assert.deepEqual({ alice: await madeBy('alice'), bob: await madeBy('bob') }, { alice: 200, bob: 150 });
    assert.deepEqual(await save('bob', doc, 40), refusal('DOCUMENT_LIMIT_MEMBER'));
  }));

void test('the database refuses a version over the person\'s total by itself, with its own code', () =>
  withVersionLimit(99, async () => {
    const doc = await newDoc('alice');
    await assert.rejects(withSession(db, sessions.alice, (tx) => insertVersion(tx, 'alice', doc, 100)), { code: 'BR003' });
    assert.equal(await madeBy('alice'), 0);
  }));

void test('the core tier sees who uses the room, as files and as versions, and only in its own workspace', async () => {
  await saved('alice', await newDoc('alice'), 300);
  const shared = await companyDoc();
  await saved('bob', shared, 100);
  await admin.transaction().execute((tx) => insertFile(tx, 'bob', 50));
  await saved('dave', await newDoc('dave'), 70);
  const read = async (who: Person) => {
    const answer = await call(who, 'GET', '/workspace/storage-usage');
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    return storageUsage.parse(answer.json);
  };
  const row = (who: Person, files: number, versions: number) =>
    ({ user_id: sessions[who].userId, name: sessions[who].userId, file_bytes: files, version_bytes: versions });
  // The largest first; numbers only, no file or document names.
  assert.deepEqual(await read('alice'), { workspace_bytes: plenty, used_bytes: 450,
    items: [row('alice', 0, 300), row('bob', 50, 100)] });
  assert.deepEqual(await read('dave'), { workspace_bytes: plenty, used_bytes: 70, items: [row('dave', 0, 70)] });
});

void test('outside the core tier who uses the room is refused, by the route and by the database', async () => {
  await saved('alice', await newDoc('alice'), 300);
  const refused = await call('bob', 'GET', '/workspace/storage-usage');
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(JSON.stringify(refused.json).includes(sessions.alice.userId), false);
  await assert.rejects(withSession(db, sessions.bob, (tx) => sql`select * from br_storage_usage()`.execute(tx)),
    { code: '42501', message: /core tier required/ });
  assert.equal((await call('nobody' as Person, 'GET', '/workspace/storage-usage')).status, 401);
});
