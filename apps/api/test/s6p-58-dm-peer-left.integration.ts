import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { dmFileUpload, dmList, dmMessagePage, dmMessageRecord, dmPeerLeftMessage, dmRecord } from '@brain-ripple/contracts/chat';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const db = openDb(url);

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const people = {
  alice: { id: 'usr_pl_alice_' + run, role: 'admin', tier: 'core' },
  bob: { id: 'usr_pl_bob_' + run, role: 'member', tier: 'inner' },
  carol: { id: 'usr_pl_carol_' + run, role: 'member', tier: 'inner' },
  dave: { id: 'usr_pl_dave_' + run, role: 'member', tier: 'inner' },
  eve: { id: 'usr_pl_eve_' + run, role: 'member', tier: 'inner' },
} as const;
type Who = keyof typeof people;

const sync = new AuthzSync(db, memoryAuthz());
const relaxed = () => Object.fromEntries(['post', 'upload', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const userId = /(?:^|;\s*)pl_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(userId && Object.values(people).some((person) => person.id === userId) ? { tenantId, userId } : null);
}, audit, { rateLimits: relaxed(), authzSync: sync, bridgeTokenPepper: 'peer-left-pepper-' + run });

const addMember = (who: Who) => withSystemTenant(db, tenantId, async (tx) => {
  const person = people[who];
  await joinAsFixture(tx, tenantId, person.id, person.tier);
});

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.id + '@example.test', emailVerified: true }).execute();
    }
  });
  for (const who of Object.keys(people) as Who[]) await addMember(who);
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
});

after(async () => {
  await db.destroy();
});

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await app.request(path, {
    method,
    headers: { cookie: 'pl_user=' + people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}

async function upload(who: Who, dmId: string) {
  const form = new FormData();
  form.append('file', new File(['note ' + run], 'note.txt', { type: 'text/plain' }));
  const response = await app.request('/api/dms/' + dmId + '/files', {
    method: 'POST', body: form, headers: { cookie: 'pl_user=' + people[who].id },
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}

async function openDm(who: Who, other: Who) {
  const { status, json, text } = await call(who, '/api/dms', { user_id: people[other].id });
  assert.ok(status === 200 || status === 201, text);
  return dmRecord.parse(json);
}

async function send(who: Who, dmId: string, body: string, fileIds: string[] = []) {
  const { status, json, text } = await call(who, '/api/dms/' + dmId + '/messages', { body, file_ids: fileIds });
  assert.equal(status, 201, text);
  return dmMessageRecord.parse(json);
}

async function peerLeftIn(who: Who, dmId: string) {
  const { status, json, text } = await call(who, '/api/dms');
  assert.equal(status, 200, text);
  return dmList.parse(json).items.find((dm) => dm.id === dmId)?.peer_left;
}

const refusedAsLeft = (answer: { status: number; json: unknown; text: string }) => {
  assert.equal(answer.status, 409, answer.text);
  assert.deepEqual((answer.json as { error: { code: string; message: string } }).error,
    { code: 'DM_PEER_LEFT', message: dmPeerLeftMessage, retryable: false });
};

const as = <T>(who: Who, work: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: people[who].id }, work);
const rowSecurity = /row-level security/;

/** The app role writes straight into the DM tables, without the API (row security only). */
const probe = {
  post: (who: Who, dmId: string, body: string) => as(who, (tx) => sql`insert into dm_messages (id, tenant_id, dm_id, seq, body, author_id)
    values (${'dmm_probe_' + randomUUID()}, ${tenantId}, ${dmId}, ${1_000_000 + Math.floor(Math.random() * 1_000_000)}, ${body},
      ${people[who].id})`.execute(tx)),
  edit: (who: Who, messageId: string, body: string) => as(who, async (tx) => Number((await sql`update dm_messages
    set body = ${body}, edited_at = now() where tenant_id = ${tenantId} and id = ${messageId}`.execute(tx)).numAffectedRows ?? 0n)),
  tombstone: (who: Who, messageId: string) => as(who, async (tx) => Number((await sql`update dm_messages
    set body = '', deleted_at = now(), deleted_by = 'author' where tenant_id = ${tenantId} and id = ${messageId}`.execute(tx)).numAffectedRows ?? 0n)),
  upload: (who: Who, dmId: string) => as(who, (tx) => sql`insert into dm_files (id, tenant_id, dm_id, owner_id, name, mime_type, size, content)
    values (${'att_probe_' + randomUUID().slice(0, 8)}, ${tenantId}, ${dmId}, ${people[who].id}, 'probe.txt', 'text/plain', 5,
      ${Buffer.from('probe')})`.execute(tx)),
  attach: (who: Who, fileId: string, messageId: string) => as(who, async (tx) => Number((await sql`update dm_files
    set message_id = ${messageId} where tenant_id = ${tenantId} and id = ${fileId}`.execute(tx)).numAffectedRows ?? 0n)),
  present: (who: Who, dmId: string) => as(who, async (tx) =>
    (await sql<{ present: boolean }>`select br_dm_peer_present(${tenantId}, ${dmId}) as present`.execute(tx)).rows[0]?.present),
};

void test('after an admin removes the other person, the API refuses send, upload and edit (409 DM_PEER_LEFT); reading and deleting stay', async () => {
  const dm = await openDm('bob', 'carol');
  assert.equal(dm.peer_left, false);
  const mine = await send('bob', dm.id, '週五前給你 ' + run);
  const other = await send('bob', dm.id, '第二則 ' + run);
  const unsent = dmFileUpload.parse((await upload('bob', dm.id)).json);
  if (unsent.status !== 'ready') assert.fail('not ready');
  const fileUpload = dmFileUpload.parse((await upload('bob', dm.id)).json);
  if (fileUpload.status !== 'ready') assert.fail('not ready');
  const withFile = await send('bob', dm.id, '附檔 ' + run, [fileUpload.id]);

  assert.equal((await call('alice', '/api/members/' + people.carol.id, undefined, 'DELETE')).status, 204);

  assert.equal(await peerLeftIn('bob', dm.id), true);
  assert.equal((await openDm('bob', 'alice')).peer_left, false);
  refusedAsLeft(await call('bob', '/api/dms/' + dm.id + '/messages', { body: '還在嗎', file_ids: [] }));
  refusedAsLeft(await upload('bob', dm.id));
  refusedAsLeft(await call('bob', '/api/dm-messages/' + mine.id, { body: '改一下' }, 'PATCH'));
  // Attaching an earlier upload goes through send, refused above; nothing was attached or written.
  refusedAsLeft(await call('bob', '/api/dms/' + dm.id + '/messages', { body: '', file_ids: [unsent.id] }));

  // Still readable, unchanged.
  const page = await call('bob', '/api/dms/' + dm.id + '/messages');
  assert.equal(page.status, 200, page.text);
  const lines = dmMessagePage.parse(page.json).items;
  assert.deepEqual(lines.map((line) => line.body), ['週五前給你 ' + run, '第二則 ' + run, '附檔 ' + run]);
  assert.ok(lines.every((line) => line.edited_at === null));

  // Deleting one's own message (with its file) and an unsent file stays allowed.
  const deleted = await call('bob', '/api/dm-messages/' + withFile.id, undefined, 'DELETE');
  assert.equal(deleted.status, 200, deleted.text);
  assert.equal(dmMessageRecord.parse(deleted.json).deleted_by, 'author');
  assert.equal((await call('bob', '/api/dms/' + dm.id + '/files/' + fileUpload.id)).status, 404);
  assert.equal((await call('bob', '/api/dms/' + dm.id + '/files/' + unsent.id, undefined, 'DELETE')).status, 204);
  assert.equal((await call('bob', '/api/dm-messages/' + other.id, undefined, 'DELETE')).status, 200);
});

void test('someone who leaves on their own makes the DM read-only too; coming back opens it again', async () => {
  const dm = await openDm('alice', 'dave');
  await send('alice', dm.id, '交接文件在這 ' + run);
  assert.equal((await call('dave', workspaceApiPaths.leave, {})).status, 204);
  assert.equal(await peerLeftIn('alice', dm.id), true);
  refusedAsLeft(await call('alice', '/api/dms/' + dm.id + '/messages', { body: '謝謝', file_ids: [] }));

  // Computed on each read, not stored: a member row again (rejoined) and the DM takes messages.
  await addMember('dave');
  assert.equal(await peerLeftIn('alice', dm.id), false);
  await send('alice', dm.id, '歡迎回來 ' + run);
});

void test('row security: without the API, the app role cannot post, upload, attach or edit in a DM whose other person left; a tombstone still goes', async () => {
  // carol was removed in the first test; bring her back for the "before" half of this probe.
  await addMember('carol');
  const dm = await openDm('eve', 'carol');
  assert.equal(await probe.present('eve', dm.id), true);
  await probe.post('eve', dm.id, '探測：對方在時可以寫 ' + run);
  const mine = await send('eve', dm.id, '要改的 ' + run);
  const spare = await send('eve', dm.id, '要刪的 ' + run);
  assert.equal(await probe.edit('eve', mine.id, '對方在時可以改 ' + run), 1);
  const ready = dmFileUpload.parse((await upload('eve', dm.id)).json);
  if (ready.status !== 'ready') assert.fail('not ready');

  assert.equal((await call('alice', '/api/members/' + people.carol.id, undefined, 'DELETE')).status, 204);
  assert.equal(await probe.present('eve', dm.id), false);

  await assert.rejects(probe.post('eve', dm.id, '探測：對方離開後 ' + run), rowSecurity);
  await assert.rejects(probe.edit('eve', mine.id, '對方離開後改 ' + run), rowSecurity);
  await assert.rejects(probe.upload('eve', dm.id), rowSecurity);
  await assert.rejects(probe.attach('eve', ready.id, mine.id), rowSecurity);
  assert.equal(await probe.tombstone('eve', spare.id), 1);

  const page = dmMessagePage.parse((await call('eve', '/api/dms/' + dm.id + '/messages')).json).items;
  assert.equal(page.find((line) => line.id === mine.id)?.body, '對方在時可以改 ' + run);
  assert.ok(!page.some((line) => line.body.startsWith('探測：對方離開後')));
  assert.equal(page.find((line) => line.id === spare.id)?.deleted_by, 'author');
});

void test('br_dm_peer_present answers only for the caller\'s own DM (false for anyone else or another company, revealing nothing)', async () => {
  const dm = await openDm('alice', 'bob');
  assert.equal(await probe.present('alice', dm.id), true);
  assert.equal(await probe.present('eve', dm.id), false);
  await assert.rejects(probe.post('eve', dm.id, '別人的私訊 ' + run), rowSecurity);
  const elsewhere = await withSession(db, { tenantId: 'tnt_other_' + run, userId: people.alice.id }, async (tx) =>
    (await sql<{ present: boolean }>`select br_dm_peer_present(${tenantId}, ${dm.id}) as present`.execute(tx)).rows[0]?.present);
  assert.equal(elsewhere, false);
  const named = await as('alice', async (tx) =>
    (await sql<{ present: boolean }>`select br_dm_peer_present(${'tnt_other_' + run}, ${dm.id}) as present`.execute(tx)).rows[0]?.present);
  assert.equal(named, false);
});
