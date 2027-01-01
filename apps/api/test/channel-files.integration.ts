import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import {
  channelRecord, chatApiError, dmFileRefusalMessage, dmFileUpload, messagePage, messageRecord,
} from '@brain-ripple/contracts/chat';
import { attachmentMaxBytes, attachmentUploadMaxBytes } from '@brain-ripple/contracts/attachments';
import type { AuditInput } from '../src/audit-port.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { AgentAccess } from '../src/agents.ts';
import { Orchestrator } from '../src/orchestration.ts';
import type { RateBucket } from '../src/chat.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { AttachmentRetention } from '../src/attachment-retention.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to read channel files directly');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});

const tenantId = 'tnt_belltech';
const authzSync = new AuthzSync(db, memoryAuthz());
const run = randomUUID().slice(0, 8);
// a and b are in the private channels; c is in the workspace but in none of them.
const people = {
  a: { id: 'usr_cf_a_' + run, name: 'Alice ' + run },
  b: { id: 'usr_cf_b_' + run, name: 'Bob ' + run },
  c: { id: 'usr_cf_c_' + run, name: 'Carol ' + run },
};
type Person = keyof typeof people;

before(async () => {
  // Owner connection: since migration 078 the app role adds a member row only for an accepted invitation.
  await admin.transaction().execute(async (tx) => {
    for (const person of Object.values(people)) {
      await tx.insertInto('user').values({
        id: person.id, name: person.name, email: person.id + '@example.test', emailVerified: true,
        createdAt: new Date(), updatedAt: new Date(),
      }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: person.id, role: person.id === people.c.id ? 'member' : 'admin', createdAt: new Date(),
      }).execute();
    }
  });
  assert.ok(await authzSync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
});

const relaxed = () => Object.fromEntries(['post', 'upload', 'create', 'member', 'read'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const apps = Object.fromEntries(Object.entries(people).map(([key, person]) =>
  [key, createApp(db, () => Promise.resolve({ tenantId, userId: person.id }), audit, { rateLimits: relaxed(), authzSync })])) as Record<Person, ReturnType<typeof createApp>>;

async function call(who: Person, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await apps[who].request('/api' + path, {
    method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  const json: unknown = response.status === 204 ? null : await response.json();
  return { status: response.status, json };
}

async function expectError(promise: Promise<{ status: number; json: unknown }>, status: number, code: string, message?: string) {
  const { status: actual, json } = await promise;
  assert.equal(actual, status, JSON.stringify(json));
  const error = chatApiError.parse(json).error;
  assert.equal(error.code, code);
  if (message) assert.equal(error.message, message);
}

async function createChannel(who: Person, visibility: 'public' | 'private', memberIds: string[] = []) {
  const { status, json } = await call(who, '/channels', { name: 'files-' + run + '-' + randomUUID().slice(0, 6), visibility, member_ids: memberIds });
  assert.equal(status, 201, JSON.stringify(json));
  const channel = channelRecord.parse(json);
  await authzSync.flush(tenantId, [{ type: 'channel', id: channel.id }]);
  return channel;
}

async function upload(who: Person, channelId: string, content: Uint8Array<ArrayBuffer> | string, name: string, type = '') {
  const form = new FormData();
  form.append('file', new File([content], name, { type }));
  const response = await apps[who].request('/api/channels/' + channelId + '/files', { method: 'POST', body: form });
  return { status: response.status, json: await response.json() as unknown };
}

async function ready(who: Person, channelId: string, content: Uint8Array<ArrayBuffer> | string, name: string, type = '') {
  const { status, json } = await upload(who, channelId, content, name, type);
  assert.equal(status, 201, JSON.stringify(json));
  const file = dmFileUpload.parse(json);
  if (file.status !== 'ready') assert.fail('not ready: ' + file.rejection);
  return file;
}

const download = (who: Person, channelId: string, fileId: string) =>
  apps[who].request('/api/channels/' + channelId + '/files/' + fileId);
const send = (who: Person, channelId: string, body: string, fileIds: string[]) =>
  call(who, '/channels/' + channelId + '/messages', { topic: '附檔', body, file_ids: fileIds });
const storedFiles = async (channelId: string) => (await sql<{ id: string; message_id: string | null }>`select id, message_id
  from channel_files where channel_id = ${channelId} order by id`.execute(admin)).rows;
const auditOf = async (objectId: string) =>
  (await sql<{ action: string; actor_id: string; metadata: unknown }>`select action, actor_id, metadata from audit_records
    where tenant_id = ${tenantId} and object_id = ${objectId} order by seq`.execute(admin)).rows;
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

void test('only someone who may post uploads; files are typed by content and refused ones are not stored', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const note = await ready('a', channel.id, '會議紀錄 ' + run, 'notes.md', 'text/markdown');
  const picture = await ready('b', channel.id, png, '圖 1.png', 'image/png');
  assert.deepEqual([note.mime_type, picture.mime_type, picture.size], ['text/markdown', 'image/png', png.length]);

  const refused = async (content: Uint8Array<ArrayBuffer> | string, name: string, type: string, rejection: string) => {
    const { status, json } = await upload('a', channel.id, content, name, type);
    assert.equal(status, 201);
    assert.deepEqual(dmFileUpload.parse(json), {
      status: 'rejected', name, mime_type: type, size: typeof content === 'string' ? Buffer.byteLength(content) : content.length, rejection,
    });
  };
  await refused('<svg xmlns="http://www.w3.org/2000/svg"/>', 'x.svg', 'image/svg+xml', 'type');
  await refused('<html><script>1</script></html>', 'page.txt', 'text/plain', 'type');
  await refused(png, 'fake.pdf', 'application/pdf', 'type');
  await refused('', 'empty.txt', 'text/plain', 'empty');
  await refused(new Uint8Array(attachmentMaxBytes + 1), 'big.txt', 'text/plain', 'too_large');
  await expectError(upload('a', channel.id, 'x', 'a..txt'), 400, 'BAD_REQUEST');
  await expectError(upload('a', channel.id, new Uint8Array(attachmentUploadMaxBytes + 1), 'huge.txt'), 413, 'PAYLOAD_TOO_LARGE');

  // Not in the private channel, a public channel one has not joined, a channel that does not exist: 404, never 403.
  await expectError(upload('c', channel.id, 'intrude', 'c.txt'), 404, 'NOT_FOUND');
  const open = await createChannel('a', 'public');
  await expectError(upload('c', open.id, 'drive-by', 'c.txt'), 404, 'NOT_FOUND');
  await expectError(upload('a', 'chn_missing_' + run, 'x', 'x.txt'), 404, 'NOT_FOUND');

  assert.deepEqual((await storedFiles(channel.id)).map((row) => row.id).sort(), [note.id, picture.id].sort());
  assert.deepEqual(await storedFiles(open.id), []);
});

void test('a message may be files only; a file not yours, from elsewhere, not ready or already sent is one 400', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const other = await createChannel('a', 'private', [people.b.id]);
  const mine = await ready('a', channel.id, 'one', 'one.txt');
  const second = await ready('a', channel.id, png, 'two.png');
  const bobs = await ready('b', channel.id, 'bob', 'bob.txt');
  const elsewhere = await ready('a', other.id, 'else', 'else.txt');

  await expectError(call('a', '/channels/' + channel.id + '/messages', { topic: '附檔', body: '' }), 400, 'BAD_REQUEST');
  for (const ids of [[bobs.id], [elsewhere.id], ['att_missing_' + run], [mine.id, bobs.id]]) {
    await expectError(send('a', channel.id, 'x', ids), 400, 'BAD_REQUEST', dmFileRefusalMessage);
  }

  const created = await send('a', channel.id, '', [mine.id, second.id]);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const message = messageRecord.parse(created.json);
  assert.equal(message.body, '');
  assert.deepEqual(message.files.map((file) => [file.id, file.name, file.mime_type]).sort(),
    [[mine.id, 'one.txt', 'text/plain'], [second.id, 'two.png', 'image/png']].sort());
  // Sent once: again (even with text) is the same 400; a refused send attached nothing.
  await expectError(send('a', channel.id, 'again', [mine.id]), 400, 'BAD_REQUEST', dmFileRefusalMessage);
  assert.deepEqual((await storedFiles(channel.id)).filter((row) => row.message_id === message.id).length, 2);
  assert.equal((await storedFiles(channel.id)).find((row) => row.id === bobs.id)?.message_id, null);

  // The other member reads it with its files and downloads them with the safe headers.
  const listed = messagePage.parse((await call('b', '/channels/' + channel.id + '/messages')).json).items.find((item) => item.id === message.id);
  assert.deepEqual(listed?.files, message.files);
  const got = await download('b', channel.id, second.id);
  assert.equal(got.status, 200);
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), png);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(got.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'; sandbox");
  assert.match(got.headers.get('content-disposition') ?? '', /^attachment; filename="att_[^"]+\.png"; filename\*=UTF-8''two\.png$/);
  // The file id under another channel's path: 404.
  assert.equal((await download('a', other.id, second.id)).status, 404);
});

void test('readers of the channel read sent files; unsent ones only the uploader; removal from the channel ends it', async () => {
  // Public: anyone in the workspace who reads the channel downloads a sent file, but not someone's unsent one.
  const open = await createChannel('a', 'public');
  const sentOpen = await ready('a', open.id, 'public notes', 'public.txt');
  const unsentOpen = await ready('a', open.id, 'draft', 'draft.txt');
  assert.equal((await send('a', open.id, '公開附檔', [sentOpen.id])).status, 201);
  assert.equal((await download('c', open.id, sentOpen.id)).status, 200);
  assert.equal((await download('c', open.id, unsentOpen.id)).status, 404);
  assert.equal((await download('a', open.id, unsentOpen.id)).status, 200);

  // Private: someone outside never reads it; a member who is removed stops reading it at once.
  const channel = await createChannel('a', 'private', [people.b.id]);
  const file = await ready('a', channel.id, 'secret plan', 'plan.txt');
  const message = messageRecord.parse((await send('a', channel.id, '計畫', [file.id])).json);
  assert.equal((await download('b', channel.id, file.id)).status, 200);
  assert.equal((await download('c', channel.id, file.id)).status, 404);
  await expectError(call('c', '/channels/' + channel.id + '/messages'), 404, 'NOT_FOUND');
  await sql`delete from channel_members where channel_id = ${channel.id} and user_id = ${people.b.id}`.execute(admin);
  assert.equal((await download('b', channel.id, file.id)).status, 404);
  // Under RLS the removed member's session sees no row of the channel's files at all.
  const seen = await withSession(db, { tenantId, userId: people.b.id }, (tx) =>
    sql<{ id: string }>`select id from channel_files where id = ${file.id}`.execute(tx));
  assert.deepEqual(seen.rows, []);
  assert.equal(message.files.length, 1);
});

void test('the uploader deletes an unsent file; a sent one goes only with its message; audit has sizes, never names', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const unsent = await ready('a', channel.id, 'scratch ' + run, 'scratch-名單.txt');
  const sent = await ready('a', channel.id, png, 'chart.png');
  const message = messageRecord.parse((await send('a', channel.id, '圖表', [sent.id])).json);
  const path = (id: string) => '/channels/' + channel.id + '/files/' + id;

  await expectError(call('b', path(unsent.id), undefined, 'DELETE'), 404, 'NOT_FOUND');
  await expectError(call('c', path(unsent.id), undefined, 'DELETE'), 404, 'NOT_FOUND');
  await expectError(call('a', path(sent.id), undefined, 'DELETE'), 409, 'CONFLICT');
  assert.equal((await call('a', path(unsent.id), undefined, 'DELETE')).status, 204);
  await expectError(call('a', path(unsent.id), undefined, 'DELETE'), 404, 'NOT_FOUND');

  const records = await withSystemTenant(admin, tenantId, async (tx) => ({
    rows: (await sql<{ action: string; object_id: string; metadata: unknown }>`select action, object_id, metadata
      from audit_records where tenant_id = ${tenantId} and object_id = any(${[unsent.id, sent.id]}::text[]) order by seq`.execute(tx)).rows,
    verified: await verifyAudit(tx, tenantId),
  }));
  assert.deepEqual(records.rows.map((row) => [row.action, row.object_id, row.metadata]), [
    ['channel_file.uploaded', unsent.id, { conversation_id: channel.id, size: unsent.size }],
    ['channel_file.uploaded', sent.id, { conversation_id: channel.id, size: sent.size }],
    ['channel_file.deleted', unsent.id, { conversation_id: channel.id, file_count: 1 }],
  ]);
  assert.ok(!JSON.stringify(records.rows).includes('scratch'));
  assert.equal(records.verified.firstBreak, null);

  await sql`update messages set body = '', deleted_at = now(), deleted_by = 'admin' where id = ${message.id}`.execute(admin);
  assert.deepEqual(await storedFiles(channel.id), []);
  assert.equal((await download('a', channel.id, sent.id)).status, 404);
  const listed = messagePage.parse((await call('b', '/channels/' + channel.id + '/messages')).json).items.find((item) => item.id === message.id);
  assert.deepEqual([listed?.deleted_by, listed?.files], ['admin', []]);

  // Deleting a message, or its channel, deletes its files.
  const again = await ready('a', channel.id, 'again', 'again.txt');
  const other = messageRecord.parse((await send('a', channel.id, '', [again.id])).json);
  const loose = await ready('a', channel.id, 'loose', 'loose.txt');
  await sql`delete from messages where id = ${other.id}`.execute(admin);
  assert.deepEqual((await storedFiles(channel.id)).map((row) => row.id), [loose.id]);
  const gone = await createChannel('a', 'private');
  await ready('a', gone.id, 'bye', 'bye.txt');
  await sql`delete from channel_members where channel_id = ${gone.id}`.execute(admin);
  await sql`delete from channels where id = ${gone.id}`.execute(admin);
  assert.deepEqual(await storedFiles(gone.id), []);
});

void test('a message with both a file and an @ object loses both when it is removed', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const workId = 'wi_' + randomUUID().replaceAll('-', '').slice(0, 20);
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
    values (${workId}, ${tenantId}, '附檔加物件 假資料', '假資料', ${people.a.id}, 'open', ${people.a.id}, 'internal')`.execute(admin);
  const file = await ready('a', channel.id, png, 'both.png');
  const answer = await call('a', '/channels/' + channel.id + '/messages',
    { topic: '附檔', body: '兩種都有', file_ids: [file.id], refs: [{ type: 'work', id: workId }] });
  assert.equal(answer.status, 201, JSON.stringify(answer.json));
  const sent = messageRecord.parse(answer.json);
  assert.deepEqual([sent.files.map((item) => item.id), sent.refs.map((ref) => ref.id)], [[file.id], [workId]]);
  const refRows = async () => (await sql`select 1 from message_object_refs where message_id = ${sent.id}`.execute(admin)).rows.length;
  assert.deepEqual([(await storedFiles(channel.id)).length, await refRows()], [1, 1]);

  // br_remove_message sets exactly this.
  await sql`update messages set body = '', deleted_at = now(), deleted_by = 'admin' where id = ${sent.id}`.execute(admin);
  assert.deepEqual([(await storedFiles(channel.id)).length, await refRows()], [0, 0]);
  const listed = messagePage.parse((await call('b', '/channels/' + channel.id + '/messages')).json).items.find((item) => item.id === sent.id);
  assert.deepEqual([listed?.deleted_by, listed?.body, listed?.files, listed?.refs], ['admin', '', [], []]);
});

void test('the database refuses a file outside the rules even when the API is bypassed', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const insert = (who: Person, owner: string, channelId: string) => withSession(db, { tenantId, userId: people[who].id }, (tx) =>
    sql`insert into channel_files (id, tenant_id, channel_id, owner_id, name, mime_type, size, content)
      values (${'att_db_' + randomUUID()}, ${tenantId}, ${channelId}, ${owner}, 'x.txt', 'text/plain', 1, '\\x41')`.execute(tx));
  await insert('a', people.a.id, channel.id);
  // Someone not in the channel, or uploading in someone else's name: refused by RLS.
  await assert.rejects(insert('c', people.c.id, channel.id));
  await assert.rejects(insert('b', people.a.id, channel.id));
  // Attaching another person's file to my message, or my file to their message: refused.
  const bobs = await ready('b', channel.id, 'bob', 'bob.txt');
  const message = messageRecord.parse((await send('a', channel.id, 'hi', [])).json);
  const attach = (who: Person, fileId: string) => withSession(db, { tenantId, userId: people[who].id }, (tx) =>
    sql`update channel_files set message_id = ${message.id} where id = ${fileId}`.execute(tx));
  assert.equal(Number((await attach('a', bobs.id)).numAffectedRows ?? 0n), 0);
  await assert.rejects(attach('b', bobs.id));
  const empty = /a message needs text or files/;
  const write = (body: string, fileId?: string) => withSession(db, { tenantId, userId: people.a.id }, async (tx) => {
    const id = 'msg_db_' + randomUUID();
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
      values (${id}, ${tenantId}, ${channel.id}, (select coalesce(max(seq), 0) + 1 from messages where tenant_id = ${tenantId}
        and channel_id = ${channel.id}), '空', ${body}, ${people.a.id}, 'user')`.execute(tx);
    if (fileId) await sql`update channel_files set message_id = ${id} where id = ${fileId}`.execute(tx);
  });
  await assert.rejects(write(''), empty);
  await write('', (await ready('a', channel.id, 'file', 'file.txt')).id);
  await assert.rejects(withSession(db, { tenantId, userId: people.a.id }, (tx) =>
    sql`update messages set body = '' where id = ${message.id}`.execute(tx)), empty);
  assert.equal((await withSession(db, { tenantId, userId: people.a.id }, (tx) => sql<{ body: string }>`select body from messages
    where id = ${message.id}`.execute(tx))).rows[0]?.body, 'hi');
});

void test('Agents never receive the files; a quoted message tells them how many there were', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const file = await ready('a', channel.id, 'quarterly numbers ' + run, 'q4.txt');
  const message = messageRecord.parse((await send('a', channel.id, '請看附檔', [file.id])).json);
  const plain = messageRecord.parse((await send('a', channel.id, '沒有附檔', [])).json);
  const orchestrator = new Orchestrator(db, audit, new AgentAccess(authzSync));
  const items = await withSession(db, { tenantId, userId: people.b.id }, (tx) =>
    orchestrator.assembleContext(tx, { tenantId, userId: people.b.id }, { message_ids: [message.id, plain.id], source_ids: [] }));
  const quoted = items.find((item) => item.ref === 'message:' + message.id)?.text ?? '';
  assert.ok(quoted.includes('請看附檔') && quoted.includes('附檔 1 個（沒有交給 Agent）'), quoted);
  assert.ok(!quoted.includes('q4.txt') && !quoted.includes('quarterly numbers'));
  assert.ok(!(items.find((item) => item.ref === 'message:' + plain.id)?.text ?? '').includes('沒有交給 Agent'));
});

void test('SEC a file cannot be attached to a message in another channel, or to a removed message', async () => {
  const room = await createChannel('a', 'private', [people.b.id]);
  const open = await createChannel('a', 'public');
  const loose = await ready('a', open.id, 'from the public channel', 'public.txt');
  const there = messageRecord.parse((await send('a', room.id, 'in the private room', [])).json);
  const attach = (fileId: string, messageId: string) => withSession(db, { tenantId, userId: people.a.id }, (tx) =>
    sql`update channel_files set message_id = ${messageId} where id = ${fileId}`.execute(tx));
  let crossChannel = 'refused';
  try { if (Number((await attach(loose.id, there.id)).numAffectedRows ?? 0n) > 0) crossChannel = 'ATTACHED'; } catch { /* refused */ }
  assert.equal(crossChannel, 'refused', 'a file stays on a message of its own channel');

  const removed = messageRecord.parse((await send('a', room.id, 'soon removed', [])).json);
  await sql`update messages set body = '', deleted_at = now(), deleted_by = 'admin' where id = ${removed.id}`.execute(admin);
  const late = await ready('a', room.id, 'after removal', 'late.txt');
  let tombstone = 'refused';
  try { if (Number((await attach(late.id, removed.id)).numAffectedRows ?? 0n) > 0) tombstone = 'ATTACHED'; } catch { /* refused */ }
  assert.equal(tombstone, 'refused', 'a removed message takes no files');
});

void test('SEC the uploader cannot delete a sent file straight in the database', async () => {
  const room = await createChannel('a', 'private', [people.b.id]);
  const file = await ready('a', room.id, 'kept with the message', 'kept.txt');
  assert.equal((await send('a', room.id, '附上', [file.id])).status, 201);
  const gone = await withSession(db, { tenantId, userId: people.a.id }, (tx) =>
    sql`delete from channel_files where id = ${file.id}`.execute(tx));
  assert.equal(Number(gone.numAffectedRows ?? 0n), 0, 'a sent file goes only with its message');
});

void test('SEC the hourly sweep deletes only unsent files older than 24 hours', async () => {
  const room = await createChannel('a', 'private', [people.b.id]);
  const old = await ready('a', room.id, 'old unsent', 'old.txt');
  const fresh = await ready('a', room.id, 'fresh unsent', 'fresh.txt');
  const sentOld = await ready('a', room.id, 'old but sent', 'sent.txt');
  assert.equal((await send('a', room.id, '附上', [sentOld.id])).status, 201);
  await sql`update channel_files set created_at = now() - interval '25 hours' where id = any(${[old.id, sentOld.id]}::text[])`.execute(admin);
  await withSystemTenant(db, tenantId, (tx) => sql`select br_purge_channel_files() as files`.execute(tx));
  const left = (await storedFiles(room.id)).map((row) => row.id).sort();
  assert.deepEqual(left, [fresh.id, sentOld.id].sort(), 'only the old unsent file goes');
});

void test('the hourly job itself (sweepChannelFiles) removes an old unsent file; 已送出且超過 24 小時的檔留著', async () => {
  const room = await createChannel('a', 'private', [people.b.id]);
  const old = await ready('a', room.id, 'old unsent, job', 'job-old.txt');
  const sentOld = await ready('a', room.id, 'old but sent, job', 'job-sent.txt');
  assert.equal((await send('a', room.id, '附上', [sentOld.id])).status, 201);
  await sql`update channel_files set created_at = now() - interval '25 hours' where id = any(${[old.id, sentOld.id]}::text[])`.execute(admin);
  const lines: string[] = [];
  const result = await new AttachmentRetention(db, audit, { retentionDays: 365, log: (line) => { lines.push(line); } }).sweepChannelFiles();
  assert.equal(result.failed, 0);
  assert.ok(result.unsent >= 1, 'the old unsent file is counted');
  const left = (await storedFiles(room.id)).map((row) => row.id);
  assert.deepEqual(left, [sentOld.id], 'the sent file stays, however old');
  assert.ok(!lines.join('\n').includes('job-'), 'the log carries counts, never file names');
});

void test('a file cannot be attached to a message my Agent posted; my own message takes it', async () => {
  const room = await createChannel('a', 'private', [people.b.id]);
  const file = await ready('a', room.id, 'looks like the Agent sent it', 'mine.txt');
  // An Agent's message has the person it speaks for as its author, so only its kind tells the two apart.
  const post = async (kind: 'user' | 'agent_summary') => {
    const id = 'msg_kind_' + randomUUID();
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
      values (${id}, ${tenantId}, ${room.id}, (select coalesce(max(seq), 0) + 1 from messages where tenant_id = ${tenantId}
        and channel_id = ${room.id}), '附檔', '內容', ${people.a.id}, ${kind})`.execute(admin);
    return id;
  };
  const attach = (messageId: string) => withSession(db, { tenantId, userId: people.a.id }, (tx) =>
    sql`update channel_files set message_id = ${messageId} where id = ${file.id}`.execute(tx));
  await assert.rejects(attach(await post('agent_summary')), /row-level security/);
  assert.equal(Number((await attach(await post('user'))).numAffectedRows ?? 0n), 1);
});

void test('a channel file download is recorded once, with the channel and its level, never the file name', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const file = await ready('a', channel.id, 'recorded ' + run, 'recorded-名單.txt');
  assert.equal((await send('a', channel.id, '附檔', [file.id])).status, 201);
  const response = await download('b', channel.id, file.id);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'recorded ' + run);
  const records = await auditOf(file.id);
  assert.deepEqual(records.filter((row) => row.action !== 'channel_file.uploaded'), [{
    action: 'channel_file.downloaded', actor_id: people.b.id,
    metadata: { conversation_id: channel.id, data_level: channel.data_level, via: 'web' },
  }]);
  assert.ok(!JSON.stringify(records).includes('recorded-'));
});

void test('a channel file one may not read, a missing one and a missing channel answer alike, each recorded as refused', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const file = await ready('a', channel.id, 'not for carol', 'private.txt');
  assert.equal((await send('a', channel.id, '附檔', [file.id])).status, 201);
  const refusal = async (who: Person, channelId: string, fileId: string) => {
    const response = await download(who, channelId, fileId);
    const answer = { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
    const refused = (await auditOf(fileId)).filter((row) => row.action !== 'channel_file.uploaded');
    assert.deepEqual(refused, [{
      action: 'access.denied', actor_id: people[who].id,
      metadata: { kind: 'channel_file', result: 'not_accessible', conversation_id: channelId },
    }]);
    return answer;
  };
  const outsider = await refusal('c', channel.id, file.id);
  assert.equal(outsider.status, 404);
  assert.equal(chatApiError.parse(JSON.parse(outsider.body)).error.code, 'NOT_FOUND');
  assert.deepEqual(await refusal('b', channel.id, 'att_missing_' + run), outsider);
  assert.deepEqual(await refusal('b', 'chn_missing_' + run, 'att_nowhere_' + run), outsider);
});

void test('a channel file whose download cannot be recorded is not given: 500 and no bytes', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const secret = 'unrecorded-' + run;
  const file = await ready('a', channel.id, secret, 'unrecorded.txt');
  const path = '/api/channels/' + channel.id + '/files/' + file.id;
  // The audit store refuses the download record only; everything before it works.
  let refused = 0;
  const brokenAudit = { record: (tx: DbTransaction, input: AuditInput) => {
    if (input.action !== 'channel_file.downloaded') return audit.record(tx, input);
    refused += 1;
    return Promise.reject(new Error('audit store down'));
  } };
  const broken = createApp(db, () => Promise.resolve({ tenantId, userId: people.a.id }), brokenAudit, { rateLimits: relaxed(), authzSync });
  const response = await broken.request(path);
  const body = await response.text();
  assert.equal(response.status, 500, body);
  assert.equal(chatApiError.parse(JSON.parse(body)).error.code, 'INTERNAL');
  assert.ok(!body.includes(secret));
  assert.equal(response.headers.get('content-disposition'), null);
  assert.equal(refused, 1);
  assert.deepEqual((await auditOf(file.id)).map((row) => row.action), ['channel_file.uploaded'], 'a failure is not recorded as a denial');
  // The same file with a working audit store: the failure above was the record, not the file.
  assert.equal(await (await apps.a.request(path)).text(), secret);
});
