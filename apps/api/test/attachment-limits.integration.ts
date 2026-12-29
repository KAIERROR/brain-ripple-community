// How much a member uploads in 24 hours and how much a workspace keeps (src/attachment-limits.ts,
// migrations/163-attachment-limits.sql). Runs in its own database, because the limits hold for the whole database.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { attachmentLimitMessages, storageUsage } from '@brain-ripple/contracts/attachments';
import { channelRecord, dmFileUpload, dmMessageRecord, dmRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { attachmentRecord, dmApiPaths } from '@brain-ripple/contracts/dm';
import { createApp } from '../src/app.ts';
import { assertAttachmentLimits } from '../src/attachment-limits.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { errorBody } from '../src/http.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const server = openDb(adminUrl); // only to create and drop the scratch database
const scratch = 'br_uplim_' + randomUUID().replaceAll('-', '').slice(0, 12);
const inScratch = (value: string, database = scratch) => {
  const next = new URL(value);
  next.pathname = '/' + database;
  return next.toString();
};
let db: ReturnType<typeof openDb>;
let admin: ReturnType<typeof openDb>;
let syncDb: ReturnType<typeof openDb>;
let sync: AuthzSync;
let app: ReturnType<typeof createApp>;

const mib = 1024 * 1024;
const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_uplim_a_' + suffix;
const otherTenant = 'tnt_uplim_b_' + suffix;
// Alice and Bob share a workspace; Dave and Erin are in another one.
type Person = 'alice' | 'bob' | 'dave' | 'erin';
const sessions: Record<Person, { tenantId: string; userId: string }> = {
  alice: { tenantId, userId: 'usr_uplim_alice_' + suffix },
  bob: { tenantId, userId: 'usr_uplim_bob_' + suffix },
  dave: { tenantId: otherTenant, userId: 'usr_uplim_dave_' + suffix },
  erin: { tenantId: otherTenant, userId: 'usr_uplim_erin_' + suffix },
};
const people = Object.keys(sessions) as Person[];
const kinds = ['task', 'dm', 'channel'] as const;
type Kind = typeof kinds[number];
const tables = { task: 'attachments', dm: 'dm_files', channel: 'channel_files' } as const;
const triggers = { task: 'attachments_limit', dm: 'dm_files_limit', channel: 'channel_files_limit' } as const;
const agents = {} as Record<Person, string>;
const dms = {} as Record<Person, string>;
const channels = {} as Record<Person, string>;

const buckets: RateBucket[] = ['post', 'upload', 'document', 'create', 'member', 'read', 'agent', 'search'];
const relaxed = () => Object.fromEntries(buckets.map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const appWith = (rateLimits: ReturnType<typeof relaxed>) => createApp(db,
  (request) => Promise.resolve(Object.entries(sessions).find(([name]) => name === request.headers.get('cookie'))?.[1] ?? null),
  audit, { authzSync: sync, rateLimits, bridgeTokenPepper: 'uplim-' + suffix });

const migrate = (env: Record<string, string> = {}, database = scratch) => spawnSync(process.execPath,
  ['--experimental-strip-types', 'src/db-cli.ts', 'migrate'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, ATTACHMENT_MEMBER_DAILY_MIB: '', ATTACHMENT_WORKSPACE_MIB: '', ...env,
      DATABASE_MIGRATION_URL: inScratch(adminUrl, database) },
    encoding: 'utf8',
  });

async function call(who: Person, path: string, body?: object, method = 'POST', status = 201) {
  const response = await app.request('/api' + path, {
    method, headers: { cookie: who, ...(body && { 'content-type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, status, text);
  return text === '' ? null : JSON.parse(text) as unknown;
}

const uploadPath = (who: Person, kind: Kind) => kind === 'task' ? '/agents/' + agents[who] + '/attachments'
  : kind === 'dm' ? '/dms/' + dms[who] + '/files' : '/channels/' + channels[who] + '/files';

/** Uploads a text file of `size` bytes through the API. */
async function upload(who: Person, kind: Kind, size: number, target = app) {
  const form = new FormData();
  form.set('file', new File(['x'.repeat(size)], 'note.txt', { type: 'text/plain' }));
  const encoded = new Response(form);
  const body = await encoded.arrayBuffer();
  const response = await target.request('/api' + uploadPath(who, kind), {
    method: 'POST', body, headers: { cookie: who, 'content-type': encoded.headers.get('content-type') ?? '',
      'content-length': String(body.byteLength) },
  });
  return { status: response.status, json: await response.json() as unknown };
}

async function stored(who: Person, kind: Kind, size: number) {
  const { status, json } = await upload(who, kind, size);
  assert.equal(status, 201, JSON.stringify(json));
  const file = (kind === 'task' ? attachmentRecord : dmFileUpload).parse(json);
  if (file.status !== 'ready') assert.fail(JSON.stringify(json));
  return file.id;
}

/** The whole answer is fixed: it tells which limit, and no amount of anybody's. */
async function refused(who: Person, kind: Kind, size: number, code: keyof typeof attachmentLimitMessages) {
  const { status, json } = await upload(who, kind, size);
  assert.equal(status, 422, JSON.stringify(json));
  assert.deepEqual(json, errorBody(code, attachmentLimitMessages[code]));
}

/** Stores a file with the API's database role, without the API. */
async function insert(tx: DbTransaction, who: Person, kind: Kind, size: number) {
  const { tenantId: tenant, userId } = sessions[who];
  const id = 'att_' + randomUUID();
  const content = Buffer.alloc(size, 'x');
  if (kind === 'task') {
    await sql`insert into attachments (id, tenant_id, owner_id, agent_id, name, mime_type, size, data_level, content)
      values (${id}, ${tenant}, ${userId}, ${agents[who]}, 'note.txt', 'text/plain', ${size}, 'internal', ${content})`.execute(tx);
  } else if (kind === 'dm') {
    await sql`insert into dm_files (id, tenant_id, dm_id, owner_id, name, mime_type, size, content)
      values (${id}, ${tenant}, ${dms[who]}, ${userId}, 'note.txt', 'text/plain', ${size}, ${content})`.execute(tx);
  } else {
    await sql`insert into channel_files (id, tenant_id, channel_id, owner_id, name, mime_type, size, content)
      values (${id}, ${tenant}, ${channels[who]}, ${userId}, 'note.txt', 'text/plain', ${size}, ${content})`.execute(tx);
  }
  return id;
}
const insertAs = (who: Person, kind: Kind, size: number) => withSession(db, sessions[who], (tx) => insert(tx, who, kind, size));

const setLimits = (member: number, workspace: number) => sql`update attachment_limits
  set member_daily_bytes = ${member}, workspace_bytes = ${workspace}`.execute(admin);

async function keptBytes(tenant = tenantId) {
  const row = (await sql<{ bytes: string }>`select coalesce(sum(size), 0)::text as bytes from (
    select size from attachments where tenant_id = ${tenant}
    union all select size from dm_files where tenant_id = ${tenant}
    union all select size from channel_files where tenant_id = ${tenant}) files`.execute(admin)).rows.at(0);
  return Number(row?.bytes);
}

/** Every file, and every upload that counts, happened `hours` ago. */
async function setAge(hours: number) {
  const then = sql`now() - ${hours}::integer * interval '1 hour'`;
  for (const kind of kinds) await sql`update ${sql.table(tables[kind])} set created_at = ${then}`.execute(admin);
  await sql`update attachment_uploads set uploaded_at = ${then}`.execute(admin);
}

async function clearFiles() {
  for (const kind of kinds) await sql`delete from ${sql.table(tables[kind])}`.execute(admin);
}
async function clearAll() {
  await clearFiles();
  await sql`delete from attachment_uploads`.execute(admin);
}

/**
 * Runs `first` as `who` and keeps its transaction open, starts `second`, and commits the first once the second waits for
 * a lock or has ended. Answers whether the second waited, and what it came to.
 */
async function overlapping<T>(who: Person, first: (tx: DbTransaction) => Promise<unknown>, second: () => Promise<T>) {
  let release!: () => void;
  let inserted!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const open = new Promise<void>((resolve) => { inserted = resolve; });
  const holding = withSession(db, sessions[who], async (tx) => {
    await first(tx);
    inserted();
    await released;
  });
  await Promise.race([open, holding]);
  const state = { ended: false, waited: false };
  const outcome = second().then((value) => ({ value, code: null }), (error: unknown) => ({ value: null, code: (error as { code?: string }).code }))
    .finally(() => { state.ended = true; });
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
  return { waited: state.waited, ...await outcome };
}

before(async () => {
  await sql.raw('create database ' + scratch).execute(server);
  const migrated = migrate();
  assert.equal(migrated.status, 0, migrated.stderr);
  db = openDb(inScratch(url));
  admin = openDb(inScratch(adminUrl));
  syncDb = openDb(inScratch(syncUrl), undefined, { max: 2, name: 'test sync pool' });
  sync = new AuthzSync(db, memoryAuthz(), undefined, { syncDb });
  app = appWith(relaxed());
  await admin.transaction().execute(async (tx) => {
    for (const id of [tenantId, otherTenant]) {
      await sql`insert into tenants (id, name) values (${id}, ${id})`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${id}, ${id}, ${id}, now())`.execute(tx);
    }
    for (const who of people) {
      const { tenantId: tenant, userId } = sessions[who];
      const first = who === 'alice' || who === 'dave';
      await tx.insertInto('user').values({ id: userId, name: userId, email: userId + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenant, userId, role: first ? 'admin' : 'member',
        createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${first ? 'core' : 'inner'}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenant} and user_id = ${userId}`.execute(tx);
    }
  });
  for (const who of people) {
    const { tenantId: tenant, userId } = sessions[who];
    await withSession(db, sessions[who], (tx) => sql`select br_create_staff(${tenant}, ${userId})`.execute(tx));
  }
  for (const id of [tenantId, otherTenant]) {
    const tenant = { type: 'tenant', id } as const;
    await sync.markPendingCommitted(id, tenant);
    assert.equal(await sync.flush(id, [tenant]), true);
  }
  for (const who of people) {
    agents[who] = agentDetail.parse(await call(who, '/agents', {
      kind: 'personal', name: '助理 ' + who, system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
      scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '測試用', skills: [], examples: [] },
    })).id;
  }
  for (const [first, second] of [['alice', 'bob'], ['dave', 'erin']] as const) {
    const other = sessions[second].userId;
    dms[first] = dms[second] = dmRecord.parse(await call(first, '/dms', { user_id: other })).id;
    channels[first] = channels[second] = channelRecord.parse(
      await call(first, '/channels', { name: 'uplim-' + first, member_ids: [other] })).id;
  }
});

beforeEach(async () => {
  await clearAll();
  // So the first upload of a workspace is covered too, when it has no row to lock yet.
  await sql`delete from attachment_upload_locks`.execute(admin);
  await setLimits(1000, 1000);
});

after(async () => {
  await Promise.all([db.destroy(), admin.destroy(), syncDb.destroy()]);
  await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(server);
  await server.destroy();
});

void test('a member uploads exactly the daily limit, and not one byte more', async () => {
  await setLimits(100, 1000);
  await refused('alice', 'channel', 101, 'UPLOAD_LIMIT_MEMBER');
  await stored('alice', 'channel', 100);
  await refused('alice', 'channel', 1, 'UPLOAD_LIMIT_MEMBER');
  // Everybody has their own.
  await stored('bob', 'channel', 100);
  await stored('dave', 'channel', 100);
  assert.equal(await keptBytes(), 200);
});

void test('a workspace keeps exactly its limit, and not one byte more', async () => {
  await setLimits(1000, 100);
  await refused('alice', 'channel', 101, 'UPLOAD_LIMIT_WORKSPACE');
  await stored('alice', 'channel', 60);
  await refused('bob', 'channel', 41, 'UPLOAD_LIMIT_WORKSPACE');
  await stored('bob', 'channel', 40);
  for (const who of ['alice', 'bob'] as const) await refused(who, 'channel', 1, 'UPLOAD_LIMIT_WORKSPACE');
  // Another workspace has its own room.
  await stored('dave', 'channel', 100);
  await refused('erin', 'channel', 1, 'UPLOAD_LIMIT_WORKSPACE');
  assert.deepEqual([await keptBytes(), await keptBytes(otherTenant)], [100, 100]);
});

/** 80 of the 90 bytes in two kinds of file: the third kind gets the last 10 and no more. */
async function countsTogether(code: keyof typeof attachmentLimitMessages, dbCode: string) {
  for (const last of kinds) {
    await clearAll();
    for (const kind of kinds) if (kind !== last) await stored('alice', kind, 40);
    await refused('alice', last, 11, code);
    await assert.rejects(insertAs('alice', last, 11), { code: dbCode }, last);
    await stored('alice', last, 10);
    assert.equal(await keptBytes(), 90);
  }
}

void test('files on tasks, in direct messages and in channels count together for a member', async () => {
  await setLimits(90, 1000);
  await countsTogether('UPLOAD_LIMIT_MEMBER', 'BR001');
});

void test('files on tasks, in direct messages and in channels count together for a workspace', async () => {
  await setLimits(1000, 90);
  await countsTogether('UPLOAD_LIMIT_WORKSPACE', 'BR002');
});

void test('the API checks the limits itself, before it stores a file', async () => {
  for (const kind of kinds) {
    await sql`alter table ${sql.table(tables[kind])} disable trigger ${sql.ref(triggers[kind])}`.execute(admin);
  }
  try {
    for (const kind of kinds) {
      await setLimits(100, 1000);
      await refused('alice', kind, 101, 'UPLOAD_LIMIT_MEMBER');
      await setLimits(1000, 100);
      await refused('alice', kind, 101, 'UPLOAD_LIMIT_WORKSPACE');
    }
    assert.equal(await keptBytes(), 0);
  } finally {
    for (const kind of kinds) {
      await sql`alter table ${sql.table(tables[kind])} enable trigger ${sql.ref(triggers[kind])}`.execute(admin);
    }
  }
});

void test('the database refuses a file over a limit that the API role inserts directly', async () => {
  for (const kind of kinds) {
    await setLimits(100, 1000);
    await assert.rejects(insertAs('alice', kind, 101), { code: 'BR001' }, kind);
    await setLimits(1000, 100);
    await assert.rejects(insertAs('alice', kind, 101), { code: 'BR002' }, kind);
  }
  // Several files in one transaction count too.
  await assert.rejects(withSession(db, sessions.alice, async (tx) => {
    await insert(tx, 'alice', 'dm', 60);
    await insert(tx, 'alice', 'task', 41);
  }), { code: 'BR002' });
  assert.equal(await keptBytes(), 0);
  await insertAs('alice', 'channel', 100);
  assert.equal(await keptBytes(), 100);
});

void test('the API role cannot change the limits or the counted uploads, nor read the usage', async () => {
  const asAlice = (query: ReturnType<typeof sql>) => withSession(db, sessions.alice, (tx) => query.execute(tx));
  for (const query of [
    sql`select * from attachment_limits`, sql`update attachment_limits set workspace_bytes = 1`,
    sql`select * from attachment_upload_locks`, sql`delete from attachment_upload_locks`,
    sql`select br_attachment_refusal(${tenantId}, ${sessions.bob.userId}, 1)`,
    sql`select * from attachment_uploads`, sql`delete from attachment_uploads`,
  ]) await assert.rejects(asAlice(query), { code: '42501' });
  // Asking for room needs a signed-in person and a size.
  await assert.rejects(withSystemTenant(db, tenantId, (tx) => sql`select br_attachment_room(1)`.execute(tx)), { code: '42501' });
  await assert.rejects(asAlice(sql`select br_attachment_room(0)`), { code: '22023' });
});

void test('of two uploads at the same time that fit only one by one, the second is refused', async () => {
  // One member, two kinds of file.
  await setLimits(100, 1000);
  const member = await overlapping('alice', (tx) => insert(tx, 'alice', 'dm', 60), () => insertAs('alice', 'channel', 60));
  assert.deepEqual(member, { waited: true, value: null, code: 'BR001' });
  assert.equal(await keptBytes(), 60);
  // Two members of one workspace.
  await setLimits(1000, 120);
  const workspace = await overlapping('alice', (tx) => insert(tx, 'alice', 'task', 30), () => insertAs('bob', 'dm', 31));
  assert.deepEqual(workspace, { waited: true, value: null, code: 'BR002' });
  assert.equal(await keptBytes(), 90);
});

void test('the API answers with the same refusal when another upload takes the room first', async () => {
  await setLimits(100, 1000);
  const { waited, value } = await overlapping('alice', (tx) => insert(tx, 'alice', 'dm', 60), () => upload('alice', 'channel', 60));
  assert.equal(waited, true);
  assert.deepEqual(value, { status: 422, json: errorBody('UPLOAD_LIMIT_MEMBER', attachmentLimitMessages.UPLOAD_LIMIT_MEMBER) });
  assert.equal(await keptBytes(), 60);
});

void test('the API answers with the same refusal when a colleague takes the last room of the workspace first', async () => {
  await setLimits(1000, 100);
  const { waited, value } = await overlapping('alice', (tx) => insert(tx, 'alice', 'dm', 60), () => upload('bob', 'channel', 60));
  assert.equal(waited, true);
  assert.deepEqual(value, { status: 422, json: errorBody('UPLOAD_LIMIT_WORKSPACE', attachmentLimitMessages.UPLOAD_LIMIT_WORKSPACE) });
  assert.equal(await keptBytes(), 60);
});

void test('an upload does not hold up another workspace, and a withdrawn one leaves its room', async () => {
  await setLimits(1000, 100);
  const other = await overlapping('alice', (tx) => insert(tx, 'alice', 'dm', 100), () => insertAs('dave', 'dm', 100));
  assert.deepEqual([other.waited, other.code], [false, null]);
  await clearFiles();
  await assert.rejects(withSession(db, sessions.alice, async (tx) => {
    await insert(tx, 'alice', 'dm', 100);
    throw new Error('withdrawn');
  }), /withdrawn/);
  await stored('bob', 'channel', 100);
});

void test('many uploads at once fill the room and never pass it', async () => {
  await setLimits(1000, 100);
  const answers = await Promise.all((['alice', 'bob'] as const).flatMap((who) => kinds.map((kind) => upload(who, kind, 40))));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 201, 422, 422, 422, 422]);
  assert.equal(await keptBytes(), 80);
});

void test('a deleted file gives its room back to the workspace', async () => {
  await setLimits(1000, 100);
  const full = (kind: Kind) => refused('alice', kind, 1, 'UPLOAD_LIMIT_WORKSPACE');
  // Files not sent yet, deleted by their owner.
  for (const kind of kinds) {
    const id = await stored('alice', kind, 100);
    await full(kind);
    await call('alice', kind === 'task' ? '/attachments/' + id : uploadPath('alice', kind) + '/' + id, undefined, 'DELETE', 204);
  }
  // A sent file, with its direct message.
  const inDm = await stored('alice', 'dm', 100);
  const note = dmMessageRecord.parse(await call('alice', '/dms/' + dms.alice + '/messages', { body: '檔案', file_ids: [inDm] }));
  await full('channel');
  await call('alice', '/dm-messages/' + note.id, undefined, 'DELETE', 200);
  // A sent file, with its channel message (Alice is the only core member, so it goes at once).
  const inChannel = await stored('alice', 'channel', 100);
  const message = messageRecord.parse(await call('alice', '/channels/' + channels.alice + '/messages',
    { topic: '附檔', body: '檔案', file_ids: [inChannel] }));
  await full('dm');
  await call('alice', '/messages/' + message.id + '/removal', { reason: 'credential' });
  assert.equal(await keptBytes(), 0);
  await stored('alice', 'task', 100);
});

void test('a file that an admin removes from a task gives its room back to the workspace, not to its member', async () => {
  await setLimits(100, 100);
  const file = await stored('bob', 'task', 100);
  await call('bob', dmApiPaths.messages(agents.bob).replace('/api', ''), { body: '看附檔', attachment_ids: [file] });
  await refused('alice', 'channel', 1, 'UPLOAD_LIMIT_WORKSPACE');
  await call('alice', dmApiPaths.removeAttachment(file).replace('/api', ''), { reason: 'personal_data' }, 'POST', 200);
  assert.equal(await keptBytes(), 0);
  await refused('bob', 'channel', 1, 'UPLOAD_LIMIT_MEMBER');
  await stored('alice', 'channel', 100);
});

void test('a deleted file still counts for its member until 24 hours after the upload', async () => {
  await setLimits(100, 1000);
  for (const kind of kinds) {
    await clearAll();
    const id = await stored('alice', kind, 100);
    await call('alice', kind === 'task' ? '/attachments/' + id : uploadPath('alice', kind) + '/' + id, undefined, 'DELETE', 204);
    assert.equal(await keptBytes(), 0);
    for (const next of kinds) {
      await refused('alice', next, 1, 'UPLOAD_LIMIT_MEMBER');
      await assert.rejects(insertAs('alice', next, 1), { code: 'BR001' }, next);
    }
    await stored('bob', kind, 100);
  }
  await setAge(23);
  await refused('alice', 'channel', 1, 'UPLOAD_LIMIT_MEMBER');
  await setAge(24);
  await stored('alice', 'channel', 100);
  await refused('alice', 'channel', 1, 'UPLOAD_LIMIT_MEMBER');
});

void test('files that a member cannot see count for the workspace', async () => {
  await setLimits(1000, 100);
  await stored('alice', 'dm', 50);
  await stored('alice', 'task', 50);
  const seen = await withSession(db, sessions.bob, (tx) => sql<{ n: string }>`select (select count(*) from dm_files)
    + (select count(*) from attachments) as n`.execute(tx));
  assert.equal(Number(seen.rows.at(0)?.n), 0);
  for (const kind of kinds) {
    await refused('bob', kind, 1, 'UPLOAD_LIMIT_WORKSPACE');
    await assert.rejects(insertAs('bob', kind, 1), { code: 'BR002' }, kind);
  }
});

void test('the workspace counts an old file until a sweep deletes it, and old uploads are not kept', async () => {
  await setLimits(100, 150);
  await stored('alice', 'channel', 100);
  await setAge(26);
  await refused('alice', 'channel', 51, 'UPLOAD_LIMIT_WORKSPACE');
  await stored('alice', 'channel', 50);
  await refused('bob', 'dm', 1, 'UPLOAD_LIMIT_WORKSPACE');
  const counted = await sql<{ bytes: string }>`select bytes::text as bytes from attachment_uploads
    where tenant_id = ${tenantId}`.execute(admin);
  assert.deepEqual(counted.rows, [{ bytes: '50' }]);
  const swept = await withSystemTenant(db, tenantId, (tx) =>
    sql<{ files: string }>`select br_purge_channel_files()::text as files`.execute(tx));
  assert.equal(swept.rows.at(0)?.files, '1');
  await stored('bob', 'dm', 100);
  assert.equal(await keptBytes(), 150);
});

// ---- What the core tier sees of it (migrations/231-storage-usage-shared-files.sql) ----

/** The whole answer as it is sent, to compare it to the letter. */
async function usageText(who: Person) {
  const response = await app.request('/api/workspace/storage-usage', { headers: { cookie: who } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return text;
}
const usageOf = async (who: Person) => storageUsage.parse(JSON.parse(await usageText(who)));
const usageRow = (who: Person, files: number) =>
  ({ user_id: sessions[who].userId, name: sessions[who].userId, file_bytes: files, version_bytes: 0 });

/** Files in a direct message: with a person, or for an agent. */
type InDirectMessage = Exclude<Kind, 'channel'>;

async function sameWhileFilesComeAndGo(kind: InDirectMessage) {
  await stored('alice', 'channel', 30);
  await stored('bob', 'channel', 40);
  const first = await usageText('alice');
  const kept = await keptBytes();
  const same = async (step: string, inDirectMessages: number) => {
    assert.equal(await keptBytes(), kept + inDirectMessages, step);
    assert.equal(await usageText('alice'), first, step);
  };
  for (const who of ['alice', 'bob'] as const) {
    const unsent = await stored(who, kind, 50);
    await same(who + ' uploads a file', 50);
    await call(who, kind === 'task' ? '/attachments/' + unsent : uploadPath(who, kind) + '/' + unsent, undefined, 'DELETE', 204);
    await same(who + ' deletes it before it is sent', 0);
    const file = await stored(who, kind, 60);
    if (kind === 'task') {
      await call(who, dmApiPaths.messages(agents[who]).replace('/api', ''), { body: '看附檔', attachment_ids: [file] });
      await same(who + ' sends a file', 60);
      await call('alice', dmApiPaths.removeAttachment(file).replace('/api', ''), { reason: 'personal_data' }, 'POST', 200);
      await same('an admin removes the file of ' + who, 0);
    } else {
      const note = dmMessageRecord.parse(await call(who, '/dms/' + dms[who] + '/messages', { body: '檔案', file_ids: [file] }));
      await same(who + ' sends a file', 60);
      await call(who, '/dm-messages/' + note.id, undefined, 'DELETE', 200);
      await same(who + ' deletes the message', 0);
    }
  }
}

void test('who uses the room reads the same to the letter while files in direct messages come and go',
  () => sameWhileFilesComeAndGo('dm'));

void test('who uses the room reads the same to the letter while files for an agent come and go',
  () => sameWhileFilesComeAndGo('task'));

async function noRowForOnly(kind: InDirectMessage) {
  await stored('bob', kind, 50);
  assert.deepEqual(await usageOf('alice'), { workspace_bytes: 1000, used_bytes: 0, items: [] });
  await stored('alice', 'channel', 20);
  assert.deepEqual(await usageOf('alice'), { workspace_bytes: 1000, used_bytes: 20, items: [usageRow('alice', 20)] });
  // With a file in a channel there is a row, for that file alone.
  await stored('bob', 'channel', 10);
  assert.deepEqual(await usageOf('alice'), { workspace_bytes: 1000, used_bytes: 30,
    items: [usageRow('alice', 20), usageRow('bob', 10)] });
}

void test('a person who uploaded only in direct messages has no row in who uses the room, not even one of zero',
  () => noRowForOnly('dm'));

void test('a person who uploaded only files for an agent has no row in who uses the room, not even one of zero',
  () => noRowForOnly('task'));

void test('files in channels are in who uses the room, each in its own workspace', async () => {
  await stored('alice', 'channel', 30);
  await stored('alice', 'channel', 20);
  await stored('bob', 'channel', 15);
  await stored('dave', 'channel', 70);
  await stored('erin', 'channel', 5);
  // None of these is in a channel.
  await stored('bob', 'task', 25);
  await stored('erin', 'dm', 100);
  assert.deepEqual(await usageOf('alice'), { workspace_bytes: 1000, used_bytes: 65,
    items: [usageRow('alice', 50), usageRow('bob', 15)] });
  assert.deepEqual(await usageOf('dave'), { workspace_bytes: 1000, used_bytes: 75,
    items: [usageRow('dave', 70), usageRow('erin', 5)] });
});

async function stillFills(kind: InDirectMessage) {
  await setLimits(1000, 100);
  await stored('bob', kind, 60);
  await refused('alice', 'channel', 41, 'UPLOAD_LIMIT_WORKSPACE');
  await assert.rejects(insertAs('alice', 'channel', 41), { code: 'BR002' });
  await stored('alice', 'channel', 40);
  await refused('alice', kind, 1, 'UPLOAD_LIMIT_WORKSPACE');
  assert.deepEqual(await usageOf('alice'), { workspace_bytes: 100, used_bytes: 40, items: [usageRow('alice', 40)] });
  // They count for the person who uploaded them too.
  await setLimits(60, 1000);
  await refused('bob', 'channel', 1, 'UPLOAD_LIMIT_MEMBER');
  await assert.rejects(insertAs('bob', 'channel', 1), { code: 'BR001' });
}

void test('files in direct messages fill the workspace, also while who uses the room leaves them out', () => stillFills('dm'));

void test('files for an agent fill the workspace, also while who uses the room leaves them out', () => stillFills('task'));

void test('uploads have their own rate limit, one for the three kinds and apart from messages', async () => {
  const limited = appWith({ ...relaxed(), upload: slidingWindowLimiter(3, 60_000) });
  for (const kind of kinds) assert.equal((await upload('alice', kind, 1, limited)).status, 201, kind);
  for (const kind of kinds) {
    const { status, json } = await upload('alice', kind, 1, limited);
    assert.equal(status, 429, kind);
    assert.deepEqual(json, errorBody('RATE_LIMITED'));
  }
  assert.equal((await upload('bob', 'dm', 1, limited)).status, 201);
  const message = await limited.request('/api/channels/' + channels.alice + '/messages', {
    method: 'POST', headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify({ topic: '一般', body: '仍可發言' }),
  });
  assert.equal(message.status, 201, await message.text());
});

void test('migrate applies the configured limits, keeps files already over them, and refuses an invalid setting', async () => {
  const limits = async () => (await sql<{ member: string; workspace: string }>`select member_daily_bytes::text as member,
    workspace_bytes::text as workspace from br_attachment_limit_settings()`.execute(db)).rows;
  assert.equal(migrate().status, 0);
  assert.deepEqual(await limits(), [{ member: String(500 * mib), workspace: String(10_240 * mib) }]);
  await stored('alice', 'channel', mib);
  await stored('alice', 'channel', mib);

  const lowered = migrate({ ATTACHMENT_MEMBER_DAILY_MIB: '1', ATTACHMENT_WORKSPACE_MIB: '3' });
  assert.equal(lowered.status, 0, lowered.stderr);
  assert.deepEqual(await limits(), [{ member: String(mib), workspace: String(3 * mib) }]);
  assert.equal(await keptBytes(), 2 * mib);
  await refused('alice', 'dm', 1, 'UPLOAD_LIMIT_MEMBER');
  await stored('bob', 'dm', mib);
  await refused('bob', 'dm', 1, 'UPLOAD_LIMIT_MEMBER');

  // The server starts only with the settings the database applies.
  await assertAttachmentLimits(db, { memberDailyBytes: mib, workspaceBytes: 3 * mib });
  await assert.rejects(assertAttachmentLimits(db, { memberDailyBytes: 2 * mib, workspaceBytes: 3 * mib }), /Run db:migrate/);

  for (const value of ['0', '-1', '1.5', 'many']) {
    const invalid = migrate({ ATTACHMENT_WORKSPACE_MIB: value });
    assert.notEqual(invalid.status, 0, value);
    assert.match(invalid.stderr, /ATTACHMENT_WORKSPACE_MIB must be a whole number of MiB/);
  }
  assert.deepEqual(await limits(), [{ member: String(mib), workspace: String(3 * mib) }]);
});

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => { resolve(typeof address === 'object' && address ? address.port : 0); });
    });
  });
}

/** Starts src/server.ts on the scratch database: whether it answers, or how it ended. It is stopped before this returns. */
const startServer = async (env: Record<string, string>) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { PATH: process.env.PATH, DATABASE_URL: inScratch(url), DATABASE_SYNC_URL: inScratch(syncUrl), API_PORT: String(port),
      WEB_PORT: '5199', BETTER_AUTH_SECRET: randomUUID() + randomUUID(), ALLOWED_EMAILS: '', SCHEDULER: 'off',
      OPENFGA_API_URL: '', AUTHZ_MODE: 'none', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const state: { code?: number | null } = {};
  const ended = new Promise<void>((resolve) => { child.once('close', (code) => { state.code = code; resolve(); }); });
  let healthy = false;
  const started = Date.now();
  while (!healthy && state.code === undefined && Date.now() - started < 30_000) {
    healthy = await fetch('http://127.0.0.1:' + String(port) + '/health').then((response) => response.ok, () => false);
    if (!healthy) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const { code } = state;
  if (code === undefined) {
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
    await ended;
    clearTimeout(force);
  }
  return { healthy, code, stderr };
};

void test('the server starts only with the limits that the database applies', async () => {
  const applied = { ATTACHMENT_MEMBER_DAILY_MIB: '1', ATTACHMENT_WORKSPACE_MIB: '3' };
  const migrated = migrate(applied);
  assert.equal(migrated.status, 0, migrated.stderr);
  const same = await startServer(applied);
  assert.equal(same.healthy, true, same.stderr);
  for (const different of [{ ATTACHMENT_MEMBER_DAILY_MIB: '2' }, { ATTACHMENT_WORKSPACE_MIB: '4' }]) {
    const { healthy, code, stderr } = await startServer({ ...applied, ...different });
    assert.deepEqual([healthy, code], [false, 1], stderr);
    assert.match(stderr, /Run db:migrate with the same settings/);
  }
});

void test('a database that already holds more than the limits migrates, keeps its files and counts the last 24 hours', async () => {
  const older = scratch + '_old';
  await sql.raw('create database ' + older).execute(server);
  const old = openDb(inScratch(adminUrl, older));
  try {
    const directory = new URL('../migrations/', import.meta.url);
    const files = (await readdir(directory)).filter((file) => file.endsWith('.sql') && file < '163').sort();
    await old.transaction().execute(async (tx) => {
      await sql`create table brain_ripple_migrations (name text primary key)`.execute(tx);
      for (const file of files) {
        await sql.raw(await readFile(new URL(file, directory), 'utf8')).execute(tx);
        await sql`insert into brain_ripple_migrations (name) values (${file})`.execute(tx);
      }
    });
    await old.transaction().execute(async (tx) => {
      await sql`insert into tenants (id, name) values ('tnt_old', 'old')`.execute(tx);
      // Only the files matter here, not the places and the people around them.
      await sql`set local session_replication_role = replica`.execute(tx);
      for (const kind of kinds) {
        const place = sql.ref(kind === 'task' ? 'agent_id' : kind + '_id');
        // Only a file on a task has a data level of its own.
        const [level, internal] = kind === 'task' ? [sql`, data_level`, sql`, 'internal'`] as const : [sql``, sql``] as const;
        for (const [age, hours] of [['recent', 1], ['earlier', 48]] as const) {
          await sql`insert into ${sql.table(tables[kind])} (id, tenant_id, ${place}, owner_id, name, mime_type, size, content,
              created_at${level})
            values (${'att_' + kind + '_' + age}, 'tnt_old', 'old', ${'usr_' + kind + '_' + age}, 'note.txt', 'text/plain', ${mib},
              ${Buffer.alloc(mib, 'x')}, now() - ${hours}::integer * interval '1 hour'${internal})`.execute(tx);
        }
      }
    });
    const migrated = migrate({ ATTACHMENT_MEMBER_DAILY_MIB: '1', ATTACHMENT_WORKSPACE_MIB: '2' }, older);
    assert.equal(migrated.status, 0, migrated.stderr);
    for (const kind of kinds) {
      const kept = await sql<{ id: string }>`select id from ${sql.table(tables[kind])} order by id`.execute(old);
      assert.deepEqual(kept.rows.map((row) => row.id), ['att_' + kind + '_earlier', 'att_' + kind + '_recent']);
      const answer = await sql<{ recent: string; earlier: string }>`select
        br_attachment_refusal('tnt_old', ${'usr_' + kind + '_recent'}, 1) as recent,
        br_attachment_refusal('tnt_old', ${'usr_' + kind + '_earlier'}, 1) as earlier`.execute(old);
      assert.deepEqual(answer.rows, [{ recent: 'member', earlier: 'workspace' }], kind);
    }
    const counted = await sql<{ owner: string; bytes: string }>`select owner_id as owner, bytes::text as bytes from attachment_uploads
      order by owner_id`.execute(old);
    assert.deepEqual(counted.rows, [...kinds].sort().map((kind) => ({ owner: 'usr_' + kind + '_recent', bytes: String(mib) })));
  } finally {
    await old.destroy();
    await sql.raw('drop database if exists ' + older + ' with (force)').execute(server);
  }
});
