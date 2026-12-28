// Three download routes of the API, side by side: a file uploaded for an Agent, a file in a DM and a file in a channel.
// The tests compare the five file headers of each route, expect 404 for a person who may not read the file, and compare
// the audit records of those refusals and of the DM file reads. The last test reads every content policy in the source.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sql } from 'kysely';
import { channelRecord, chatApiError, dmFileUpload, dmRecord } from '@brain-ripple/contracts/chat';
import { attachmentRecord, dmApiPaths } from '@brain-ripple/contracts/dm';
import { withSystemTenant } from '../src/db.ts';
import { AgentDm } from '../src/dm.ts';
import { ApiError } from '../src/http.ts';
import { admin, base, call, db, fixtures, orchestrator, people, tenantId, unique, upload } from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { settled } from './fga-test.ts';

const bytesOf = (text: string) => new TextEncoder().encode(text);
const pdf = bytesOf('%PDF-1.4\n%測試\n');
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

/** A file Carol uploaded for her own Agent, not sent with a message yet. */
async function agentFile(name: string, type: string, bytes: Uint8Array) {
  const { status, json } = await upload('carol', fixtures.carolsOwn.id, name, type, bytes);
  assert.equal(status, 201, JSON.stringify(json));
  const file = attachmentRecord.parse(json);
  assert.equal(file.status, 'ready');
  return { ...file, path: dmApiPaths.attachment(file.id) };
}

/** A file in a DM or a channel (`home` is its API path), not sent yet. */
async function chatFile(who: Who, home: string, name: string, type: string, bytes: Uint8Array) {
  const form = new FormData();
  form.set('file', new File([Buffer.from(bytes)], name, { type }));
  const response = await fetch('http://' + base + '/api' + home + '/files', {
    method: 'POST', headers: { cookie: 'dm_user=' + people[who].id }, body: form,
  });
  const json: unknown = await response.json();
  assert.equal(response.status, 201, JSON.stringify(json));
  const file = dmFileUpload.parse(json);
  if (file.status !== 'ready') assert.fail('not ready: ' + file.rejection);
  return { ...file, path: '/api' + home + '/files/' + file.id };
}

async function openDm(who: Who, other: Who) {
  const { status, json } = await call(who, '/dms', { user_id: people[other].id });
  assert.ok(status === 200 || status === 201, JSON.stringify(json));
  return dmRecord.parse(json);
}

/** A private channel of Alice and Bob. */
async function openChannel() {
  const { status, json } = await call('alice', '/channels',
    { name: unique('files'), visibility: 'private', member_ids: [people.bob.id] });
  assert.equal(status, 201, JSON.stringify(json));
  await settled(admin, tenantId);
  return channelRecord.parse(json);
}

async function sendFile(who: Who, home: string, fileId: string) {
  const { status, json } = await call(who, home + '/messages',
    { ...(home.startsWith('/channels/') && { topic: '附檔' }), body: '附檔', file_ids: [fileId] });
  assert.equal(status, 201, JSON.stringify(json));
}

async function read(who: Who, path: string) {
  const response = await fetch('http://' + base + path, { headers: { cookie: 'dm_user=' + people[who].id } });
  return { status: response.status, headers: response.headers, bytes: new Uint8Array(await response.arrayBuffer()) };
}

/** Reads the file and compares its bytes and all five file headers in full. */
async function expectFile(who: Who, path: string, bytes: Uint8Array, type: string, disposition: string) {
  const got = await read(who, path);
  assert.equal(got.status, 200);
  assert.deepEqual(got.bytes, new Uint8Array(bytes));
  const names = ['content-type', 'content-disposition', 'x-content-type-options', 'content-security-policy', 'cache-control'];
  assert.deepEqual(Object.fromEntries(names.map((name) => [name, got.headers.get(name)])), {
    'content-type': type,
    'content-disposition': disposition,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    'cache-control': 'private, no-store',
  });
}

/** Asks for the file four times at the same moment, then once more: every answer is a 404. */
async function expectNotFound(who: Who, path: string) {
  const answers = [...await Promise.all(Array.from({ length: 4 }, () => read(who, path))), await read(who, path)];
  for (const answer of answers) {
    assert.equal(answer.status, 404);
    assert.equal(chatApiError.parse(JSON.parse(new TextDecoder().decode(answer.bytes))).error.code, 'NOT_FOUND');
    assert.equal(answer.headers.get('content-disposition'), null);
  }
}

/** The audit records whose object is the file, in order, without the one of its upload. */
const recordsOf = (fileId: string) => withSystemTenant(db, tenantId, async (tx) =>
  (await sql<{ action: string; actor_id: string; metadata: unknown }>`select action, actor_id, metadata from audit_records
    where object_id = ${fileId} order by seq`.execute(tx)).rows.filter((row) => !row.action.endsWith('.uploaded')));

void test('a file sent to an Agent downloads with exactly the five file headers', async () => {
  const file = await agentFile('季報 (A).md', 'text/markdown', bytesOf('# 季報'));
  await expectFile('carol', file.path, bytesOf('# 季報'), 'text/markdown',
    `attachment; filename="${file.id}.md"; filename*=UTF-8''%E5%AD%A3%E5%A0%B1%20%28A%29.md`);
});

void test('a DM file downloads with exactly the five file headers', async () => {
  const home = '/dms/' + (await openDm('alice', 'bob')).id;
  const file = await chatFile('alice', home, '報價 (B).pdf', 'application/pdf', pdf);
  await sendFile('alice', home, file.id);
  await expectFile('bob', file.path, pdf, 'application/pdf',
    `attachment; filename="${file.id}.pdf"; filename*=UTF-8''%E5%A0%B1%E5%83%B9%20%28B%29.pdf`);
});

void test('a channel file downloads with exactly the five file headers', async () => {
  const home = '/channels/' + (await openChannel()).id;
  const file = await chatFile('alice', home, '圖 (C).png', 'image/png', png);
  await sendFile('alice', home, file.id);
  await expectFile('bob', file.path, png, 'image/png',
    `attachment; filename="${file.id}.png"; filename*=UTF-8''%E5%9C%96%20%28C%29.png`);
});

void test('a file sent to an Agent is not found by anyone but its uploader, and asking again adds no second record', async () => {
  const file = await agentFile('own.pdf', 'application/pdf', pdf);
  await expectNotFound('erin', file.path);
  assert.deepEqual(await recordsOf(file.id), [
    { action: 'access.denied', actor_id: people.erin.id, metadata: { kind: 'attachment', result: 'not_accessible' } },
  ]);
});

void test('a DM file is not found by the other person before it is sent nor by an outsider after, one record for each', async () => {
  const dm = await openDm('alice', 'bob');
  const home = '/dms/' + dm.id;
  const file = await chatFile('alice', home, 'plan.pdf', 'application/pdf', pdf);
  await expectNotFound('bob', file.path);
  await sendFile('alice', home, file.id);
  await expectNotFound('hank', file.path);
  const metadata = { kind: 'dm_file', result: 'not_accessible', conversation_id: dm.id };
  assert.deepEqual(await recordsOf(file.id), [
    { action: 'access.denied', actor_id: people.bob.id, metadata },
    { action: 'access.denied', actor_id: people.hank.id, metadata },
  ]);
});

void test('a channel file is not found by an outsider, and asking again adds no second record', async () => {
  const channel = await openChannel();
  const home = '/channels/' + channel.id;
  const file = await chatFile('alice', home, 'plan.pdf', 'application/pdf', pdf);
  await sendFile('alice', home, file.id);
  await expectNotFound('hank', file.path);
  assert.deepEqual(await recordsOf(file.id), [{
    action: 'access.denied', actor_id: people.hank.id,
    metadata: { kind: 'channel_file', result: 'not_accessible', conversation_id: channel.id },
  }]);
});

void test('a DM file is found only under its own DM, also by someone who is in both', async () => {
  const dm = await openDm('alice', 'bob');
  const other = await openDm('alice', 'frank');
  const home = '/dms/' + dm.id;
  const file = await chatFile('alice', home, 'plan.pdf', 'application/pdf', pdf);
  await sendFile('alice', home, file.id);
  await expectNotFound('alice', '/api/dms/' + other.id + '/files/' + file.id);
  assert.equal((await read('alice', file.path)).status, 200);
  assert.deepEqual(await recordsOf(file.id), [
    { action: 'access.denied', actor_id: people.alice.id,
      metadata: { kind: 'dm_file', result: 'not_accessible', conversation_id: other.id } },
    { action: 'dm_file.downloaded', actor_id: people.alice.id, metadata: { conversation_id: dm.id, via: 'web' } },
  ]);
});

void test('a DM file download is recorded once, with the person who read it', async () => {
  const dm = await openDm('alice', 'bob');
  const home = '/dms/' + dm.id;
  const file = await chatFile('alice', home, 'plan.pdf', 'application/pdf', pdf);
  await sendFile('alice', home, file.id);
  assert.equal((await read('bob', file.path)).status, 200);
  assert.deepEqual(await recordsOf(file.id), [
    { action: 'dm_file.downloaded', actor_id: people.bob.id, metadata: { conversation_id: dm.id, via: 'web' } },
  ]);
});

void test('the read of a file sent to an Agent asks for its uploader itself, even where the database shows every row', async () => {
  const file = await agentFile('own.pdf', 'application/pdf', pdf);
  // The admin connection is not held to the row policies, so only the uploader condition of the query is left to refuse Erin.
  const reading = new AgentDm(orchestrator, { record: () => Promise.resolve() });
  const as = (who: Who) => admin.transaction().execute((tx) =>
    reading.download(tx, { tenantId, userId: people[who].id }, file.id));
  assert.deepEqual((await as('carol')).bytes, new Uint8Array(pdf));
  await assert.rejects(as('erin'), (error) => error instanceof ApiError && error.code === 'NOT_FOUND');
});

/** The content policies in a source text. Null: the header is named there without one plain string as its whole value, or only reports. */
const policiesIn = (text: string) =>
  [...text.matchAll(/content-security-policy(?:['"`]\s*[:,]\s*(?:'([^'\n]*)'|"([^"\n]*)")(?=\s*[,})\]]))?/gi)]
    .map((match) => match.at(1) ?? match.at(2) ?? null);

/** Nothing loads and no page may frame it. A browser uses the first of two directives with the same name. */
function isComplete(policy: string | null) {
  const directives = new Map<string, string>();
  for (const part of (policy ?? '').split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (!directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), values.join(' '));
  }
  return directives.get('default-src') === "'none'" && directives.get('frame-ancestors') === "'none'";
}

void test('every content policy that the API sets is complete', () => {
  // The check itself: what it must refuse, and the two ways to write a header.
  const complete = `"default-src 'none'; frame-ancestors 'none'"`;
  for (const text of ["{ 'content-security-policy': 'sandbox' }", "headers.set('Content-Security-Policy', policy)",
    `{ 'content-security-policy': "default-src 'none'" }`, `{ 'content-security-policy': "frame-ancestors 'none'" }`,
    `{ 'content-security-policy': "default-src *; default-src 'none'; frame-ancestors 'none'" }`,
    `{ 'content-security-policy': ${complete} + more }`, `{ 'content-security-policy-report-only': ${complete} }`]) {
    assert.deepEqual(policiesIn(text).map(isComplete), [false], text);
  }
  for (const text of [`c.header('Content-Security-Policy', ${complete})`, `{ 'content-security-policy': ${complete},\n}`]) {
    assert.deepEqual(policiesIn(text).map(isComplete), [true], text);
  }

  const found = ['../src/', '../../../packages/contracts/src/'].flatMap((folder) => {
    const root = new URL(folder, import.meta.url);
    return readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .flatMap((name) => policiesIn(readFileSync(new URL(name, root), 'utf8')).map((policy) => ({ name, policy })));
  });
  for (const name of ['attachments.ts', 'desktop-login.ts']) assert.ok(found.some((one) => one.name === name), 'not read: ' + name);
  assert.deepEqual(found.filter(({ policy }) => !isComplete(policy)), [],
    "write each policy as a plain string next to the header name, with default-src 'none' and frame-ancestors 'none'");
});
