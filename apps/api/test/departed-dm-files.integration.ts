import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import {
  dmFileDepartedKeepDays, dmFileKeepDays, dmFileUpload, dmFilesExpiredLabel, dmMessagePage, dmMessageRecord, dmRecord,
} from '@brain-ripple/contracts/chat';
import type { DmMessage } from '@brain-ripple/contracts/chat';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import { createApp } from '../src/app.ts';
import { AttachmentRetention } from '../src/attachment-retention.ts';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to move the departure clock');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const people = {
  alice: { id: 'usr_dep_alice_' + run, role: 'admin', tier: 'core' },
  bob: { id: 'usr_dep_bob_' + run, role: 'member', tier: 'inner' },
  carol: { id: 'usr_dep_carol_' + run, role: 'member', tier: 'inner' },
  dave: { id: 'usr_dep_dave_' + run, role: 'member', tier: 'inner' },
  erin: { id: 'usr_dep_erin_' + run, role: 'member', tier: 'inner' },
  fay: { id: 'usr_dep_fay_' + run, role: 'member', tier: 'inner' },
  gus: { id: 'usr_dep_gus_' + run, role: 'member', tier: 'inner' },
  hal: { id: 'usr_dep_hal_' + run, role: 'member', tier: 'inner' },
  ivy: { id: 'usr_dep_ivy_' + run, role: 'member', tier: 'inner' },
} as const;
type Who = keyof typeof people;

const sync = new AuthzSync(db, memoryAuthz());
const relaxed = () => Object.fromEntries(['post', 'upload', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const userId = /(?:^|;\s*)dep_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(userId && Object.values(people).some((person) => person.id === userId) ? { tenantId, userId } : null);
}, audit, { rateLimits: relaxed(), authzSync: sync, bridgeTokenPepper: 'departed-pepper-' + run });
const logged: string[] = [];
const retention = new AttachmentRetention(db, audit, { retentionDays: 365, log: (line) => { logged.push(line); } });

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.id + '@example.test', emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, person.id, person.tier);
    }
  });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await app.request(path, {
    method,
    headers: { cookie: 'dep_user=' + people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}

async function upload(who: Who, dmId: string, label: string) {
  const form = new FormData();
  form.append('file', new File(['note ' + label + ' ' + run], label + '.txt', { type: 'text/plain' }));
  const response = await app.request('/api/dms/' + dmId + '/files', {
    method: 'POST', body: form, headers: { cookie: 'dep_user=' + people[who].id },
  });
  assert.equal(response.status, 201);
  const file = dmFileUpload.parse(await response.json());
  if (file.status !== 'ready') assert.fail('not ready');
  return file.id;
}

async function send(who: Who, dmId: string, body: string, fileIds: string[]) {
  const { status, json, text } = await call(who, '/api/dms/' + dmId + '/messages', { body, file_ids: fileIds });
  assert.equal(status, 201, text);
  return dmMessageRecord.parse(json);
}

async function thread(who: Who, dmId: string): Promise<Map<string, DmMessage>> {
  const { status, json, text } = await call(who, '/api/dms/' + dmId + '/messages');
  assert.equal(status, 200, text);
  return new Map(dmMessagePage.parse(json).items.map((message) => [message.id, message]));
}

const download = async (who: Who, dmId: string, fileId: string) =>
  (await app.request('/api/dms/' + dmId + '/files/' + fileId, { headers: { cookie: 'dep_user=' + people[who].id } })).status;

const departure = async (who: Who) => (await sql<{ age: string }>`select extract(epoch from now() - left_at)::text as age
  from member_departures where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(admin)).rows.at(0)?.age;
const leftDaysAgo = (who: Who, days: number) => sql`update member_departures set left_at = now() - make_interval(days => ${days})
  where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(admin);
const filesOf = async (who: Who) => Number((await sql<{ n: string }>`select count(*)::text as n from dm_files
  where tenant_id = ${tenantId} and owner_id = ${people[who].id}`.execute(admin)).rows[0]?.n);
const departedAudits = async () => (await sql<{ metadata: unknown; object_id: string | null }>`select metadata, object_id
  from audit_records where tenant_id = ${tenantId} and action = 'attachment.purged' and actor_id is null
  and metadata->>'reason' = 'member_left' order by seq`.execute(admin)).rows;

/** A DM with bob holding, from `who`: text with two files, a files-only message, an unsent file; and bob's own file. */
async function dmWithFiles(who: Who) {
  const dm = dmRecord.parse((await call('bob', '/api/dms', { user_id: people[who].id })).json);
  const withText = await send(who, dm.id, '會議紀錄在附檔', [await upload(who, dm.id, 'a'), await upload(who, dm.id, 'b')]);
  const filesOnly = await send(who, dm.id, '', [await upload(who, dm.id, 'c')]);
  await upload(who, dm.id, 'd');
  const bobs = await send('bob', dm.id, '收到', [await upload('bob', dm.id, 'bob')]);
  return { dm, withText, filesOnly, bobs };
}

void test('the keep time is the notice\'s 1 year in the contract and in the database', async () => {
  const days = (await sql<{ days: number }>`select extract(day from br_departed_dm_file_keep())::int as days`.execute(admin)).rows[0]?.days;
  assert.equal(days, dmFileDepartedKeepDays);
  assert.equal(dmFileDepartedKeepDays, 365);
  assert.equal(dmFilesExpiredLabel, '附檔已過保存期限');
});

void test('removed by a core member: files stay at 364 days, go at 365, and bob sees how many expired', async () => {
  const { dm, withText, filesOnly, bobs } = await dmWithFiles('carol');
  const auditsBefore = (await departedAudits()).length;
  assert.equal((await call('alice', '/api/members/' + people.carol.id, undefined, 'DELETE')).status, 204);
  const age = await departure('carol');
  assert.ok(age !== undefined && Number(age) < 60, 'removal records when carol left');

  // The DM is read-only now; bob still reads carol's files.
  assert.equal(await download('bob', dm.id, withText.files[0]?.id ?? ''), 200);
  await leftDaysAgo('carol', 364);
  await retention.sweepDeparted();
  await withSystemTenant(db, tenantId, (tx) => sql`select * from br_purge_departed_dm_files()`.execute(tx));
  assert.equal(await filesOf('carol'), 4, '364 days: nothing deleted');
  assert.equal(await download('bob', dm.id, withText.files[0]?.id ?? ''), 200);
  assert.ok(await departure('carol'), 'the clock keeps running');

  await leftDaysAgo('carol', 365);
  const swept = await retention.sweepDeparted();
  assert.ok(swept.files >= 4 && swept.people >= 1, JSON.stringify(swept));
  assert.equal(await filesOf('carol'), 0, '365 days: sent and unsent files deleted');
  assert.equal(await departure('carol'), undefined, 'the departure row goes with the files');
  for (const file of [...withText.files, ...filesOnly.files]) assert.equal(await download('bob', dm.id, file.id), 404);

  const seen = await thread('bob', dm.id);
  assert.deepEqual(pick(seen.get(withText.id)), { body: '會議紀錄在附檔', files: 0, files_expired: 2 });
  assert.deepEqual(pick(seen.get(filesOnly.id)), { body: '', files: 0, files_expired: 1 });
  assert.deepEqual(pick(seen.get(bobs.id)), { body: '收到', files: 1, files_expired: 0 }, 'bob\'s own file stays');
  assert.equal(await filesOf('bob') > 0, true);

  // The audit records the workspace and how many, never who or which.
  const audits = (await departedAudits()).slice(auditsBefore);
  assert.ok(audits.length >= 1);
  for (const record of audits) assert.equal(record.object_id, null);
  assert.deepEqual(audits.map((record) => record.metadata), [{ reason: 'member_left', files: 4, kept_sent: 0 }]);
  assert.ok(logged.every((line) => !line.includes(people.carol.id)), 'the log has counts only');

  // A second pass finds nothing more.
  await retention.sweepDeparted();
  assert.equal(pick((await thread('bob', dm.id)).get(withText.id)).files_expired, 2);
});

function pick(message: DmMessage | undefined) {
  assert.ok(message);
  return { body: message.body, files: message.files.length, files_expired: message.files_expired };
}

void test('leaving on their own records the time the same way', async () => {
  const { dm, withText } = await dmWithFiles('dave');
  const left = await call('dave', workspaceApiPaths.leave, {});
  assert.equal(left.status, 204, left.text);
  const age = await departure('dave');
  assert.ok(age !== undefined && Number(age) < 60);
  await leftDaysAgo('dave', 365);
  await retention.sweepDeparted();
  assert.equal(await filesOf('dave'), 0);
  assert.equal(pick((await thread('bob', dm.id)).get(withText.id)).files_expired, 2);
});

let invitations = 0;
/** Invited back (auth.ts accept: the member row and br_apply_invitation in one transaction). */
async function rejoin(who: Who) {
  invitations += 1;
  const invitationId = 'inv_dep_' + run + '_' + String(invitations);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${invitationId}, ${tenantId}, ${people[who].id + '@example.test'}, 'member', 'accepted', now() + interval '1 day',
        ${people.alice.id}, 'inner')`.execute(tx);
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: people[who].id, role: 'member', createdAt: new Date() }).execute();
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${people[who].id}, true)`.execute(tx);
    await sql`select * from br_apply_invitation(${invitationId})`.execute(tx);
  });
}

void test('someone who comes back stops the clock, and a member is never swept', async () => {
  const { dm, withText } = await dmWithFiles('erin');
  assert.equal((await call('erin', workspaceApiPaths.leave, {})).status, 204);
  assert.ok(await departure('erin'));

  await rejoin('erin');
  assert.equal(await departure('erin'), undefined, 'coming back drops the departure');
  await retention.sweepDeparted();
  assert.equal(await filesOf('erin'), 4);

  // Even a stale departure row of someone who is a member again deletes nothing.
  await sql`insert into member_departures (tenant_id, user_id, left_at) values (${tenantId}, ${people.erin.id}, now() - interval '400 days')`
    .execute(admin);
  await retention.sweepDeparted();
  assert.equal(await filesOf('erin'), 4);
  assert.equal(pick((await thread('bob', dm.id)).get(withText.id)).files_expired, 0);
  await sql`delete from member_departures where tenant_id = ${tenantId} and user_id = ${people.erin.id}`.execute(admin);
});

void test('the app role cannot read departures or set files_expired, on insert or update', async () => {
  const dm = dmRecord.parse((await call('bob', '/api/dms', { user_id: people.alice.id })).json);
  const mine = await send('bob', dm.id, '自己的訊息', []);
  const asBob = <T>(work: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: people.bob.id }, work);
  await assert.rejects(asBob((tx) => sql`select * from member_departures`.execute(tx)), { code: '42501' });
  await assert.rejects(asBob((tx) => sql`insert into member_departures (tenant_id, user_id, left_at)
    values (${tenantId}, ${people.bob.id}, now())`.execute(tx)), { code: '42501' });
  await assert.rejects(asBob((tx) => sql`update member_departures set left_at = now()`.execute(tx)), { code: '42501' });
  await assert.rejects(asBob((tx) => sql`delete from member_departures`.execute(tx)), { code: '42501' });
  const forced = (await sql<{ force: boolean; enabled: boolean }>`select relforcerowsecurity as force, relrowsecurity as enabled
    from pg_class where oid = 'member_departures'::regclass`.execute(admin)).rows[0];
  assert.deepEqual(forced, { force: false, enabled: true });
  await assert.rejects(asBob((tx) => sql`update dm_messages set files_expired = 1 where id = ${mine.id}`.execute(tx)), { code: '42501' });
  // Inserting a message that claims expired files: refused by the trigger (the table grant allows the insert).
  await assert.rejects(asBob(async (tx) => {
    const seq = (await sql<{ seq: string }>`select coalesce(max(seq), 0) + 1 as seq from dm_messages where dm_id = ${dm.id}`
      .execute(tx)).rows[0]?.seq;
    await sql`insert into dm_messages (id, tenant_id, dm_id, seq, body, author_id, files_expired)
      values (${'dmm_forged_' + run}, ${tenantId}, ${dm.id}, ${seq}, 'forged', ${people.bob.id}, 3)`.execute(tx);
  }), { code: '42501' });
  assert.equal(pick((await thread('bob', dm.id)).get(mine.id)).files_expired, 0);
  await sql`grant update (files_expired) on dm_messages to brain_ripple_app`.execute(admin);
  try {
    await assert.rejects(asBob((tx) => sql`update dm_messages set files_expired = 1 where id = ${mine.id}`.execute(tx)),
      { code: '42501', message: /retention sweep only/ });
  } finally {
    await sql`revoke update (files_expired) on dm_messages from brain_ripple_app`.execute(admin);
  }
  // The definer sweep functions take no keep time from the caller.
  await assert.rejects(asBob((tx) => sql`select br_purge_departed_dm_files(1)`.execute(tx)));
});


void test('a deleted message with files left on it does not roll back the sweep, and a tombstone shows 0 expired', async () => {
  const { dm, withText, filesOnly } = await dmWithFiles('fay');
  // A tombstone that still has a file (must not happen, but must not stop everyone's sweep either).
  await sql`update dm_messages set body = '', deleted_at = now(), deleted_by = 'admin' where tenant_id = ${tenantId}
    and id = ${filesOnly.id}`.execute(admin);
  const auditsBefore = (await departedAudits()).length;
  assert.equal((await call('fay', workspaceApiPaths.leave, {})).status, 204);
  await leftDaysAgo('fay', 365);
  await retention.sweepDeparted();
  assert.equal(await filesOf('fay'), 0, 'the file on the tombstone is deleted too');
  const seen = await thread('bob', dm.id);
  assert.deepEqual(pick(seen.get(withText.id)), { body: '會議紀錄在附檔', files: 0, files_expired: 2 });
  assert.deepEqual(pick(seen.get(filesOnly.id)), { body: '', files: 0, files_expired: 0 });
  assert.equal((await departedAudits()).length, auditsBefore + 1);

  await sql`update dm_messages set body = '', deleted_at = now(), deleted_by = 'admin' where tenant_id = ${tenantId}
    and id = ${withText.id}`.execute(admin);
  const stored = (await sql<{ files_expired: number }>`select files_expired from dm_messages where id = ${withText.id}`
    .execute(admin)).rows[0];
  assert.equal(stored.files_expired, 2, 'the column keeps the count');
  const tombstone = (await thread('bob', dm.id)).get(withText.id);
  assert.deepEqual(pick(tombstone), { body: '', files: 0, files_expired: 0 });
  assert.equal(tombstone?.deleted_by, 'admin');
});

void test('leaving again restarts the clock from the second departure', async () => {
  await dmWithFiles('gus');
  assert.equal((await call('gus', workspaceApiPaths.leave, {})).status, 204);
  await leftDaysAgo('gus', 400);
  await rejoin('gus');
  assert.equal(await departure('gus'), undefined);
  // A stale row left behind (e.g. written while they were a member) is overwritten by the next departure.
  await sql`insert into member_departures (tenant_id, user_id, left_at) values (${tenantId}, ${people.gus.id}, now() - interval '400 days')`
    .execute(admin);
  assert.equal((await call('gus', workspaceApiPaths.leave, {})).status, 204);
  const age = await departure('gus');
  assert.ok(age !== undefined && Number(age) < 60, 'counted from the second departure');
  await retention.sweepDeparted();
  assert.equal(await filesOf('gus'), 4, 'not deleted: the second departure is today');
});

void test('審查 (4): someone who left with no DM files is swept without an audit record', async () => {
  const auditsBefore = (await departedAudits()).length;
  await sql`insert into member_departures (tenant_id, user_id, left_at) values (${tenantId}, ${'usr_dep_nofiles_' + run}, now() - interval '366 days')`
    .execute(admin);
  const swept = await retention.sweepDeparted();
  assert.ok(swept.people >= 1);
  assert.equal((await sql`select 1 from member_departures where user_id = ${'usr_dep_nofiles_' + run}`.execute(admin)).rows.length, 0,
    'the row goes');
  assert.equal((await departedAudits()).length, auditsBefore, 'no files, no audit record');
});


const auditsOf = async (reason: string) => (await sql<{ metadata: unknown; object_id: string | null }>`select metadata,
  object_id from audit_records where tenant_id = ${tenantId} and action = 'attachment.purged' and actor_id is null
  and metadata->>'reason' = ${reason} order by seq`.execute(admin)).rows;
const fileExists = async (id: string) => (await sql`select 1 from dm_files where tenant_id = ${tenantId} and id = ${id}`
  .execute(admin)).rows.length === 1;

void test('the keep time of a sent DM file is 1 year in the contract and in the database', async () => {
  const days = (await sql<{ days: number }>`select extract(day from br_dm_file_keep())::int as days`.execute(admin)).rows[0]?.days;
  assert.equal(days, dmFileKeepDays);
  assert.equal(dmFileKeepDays, 365);
});

void test('an unsent DM file stays 23:59 and goes at 24 hours', async () => {
  const dm = dmRecord.parse((await call('bob', '/api/dms', { user_id: people.alice.id })).json);
  const [almost, due] = [await upload('bob', dm.id, 'almost'), await upload('bob', dm.id, 'due')];
  // The audit counts the whole workspace: clear what other suites left due first, so this run counts only `due`.
  await retention.sweepDmFiles();
  const before = (await auditsOf('unsent_expired')).length;
  await sql`update dm_files set created_at = now() - interval '23 hours 59 minutes' where id = ${almost}`.execute(admin);
  await sql`update dm_files set created_at = now() - interval '24 hours' where id = ${due}`.execute(admin);
  const swept = await retention.sweepDmFiles();
  assert.ok(swept.unsent >= 1, JSON.stringify(swept));
  assert.equal(await fileExists(almost), true, '23:59: kept');
  assert.equal(await fileExists(due), false, '24 hours: deleted');
  const audits = (await auditsOf('unsent_expired')).slice(before);
  assert.deepEqual(audits, [{ metadata: { reason: 'unsent_expired', files: 1 }, object_id: null }]);
});

void test('a sent DM file stays 364 days after sending and goes at 365; both people see how many expired', async () => {
  const dm = dmRecord.parse((await call('bob', '/api/dms', { user_id: people.alice.id })).json);
  const bobs = await send('bob', dm.id, '去年的報價', [await upload('bob', dm.id, 'q1'), await upload('bob', dm.id, 'q2')]);
  const alices = await send('alice', dm.id, '', [await upload('alice', dm.id, 'reply')]);
  const recent = await send('alice', dm.id, '今天的', [await upload('alice', dm.id, 'today')]);
  const sentDaysAgo = (id: string, days: number) => sql`update dm_messages set created_at = now() - make_interval(days => ${days})
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  const before = (await auditsOf('retention')).length;

  for (const id of [bobs.id, alices.id]) await sentDaysAgo(id, 364);
  await retention.sweepDmFiles();
  // As above: nothing is due, so the sweep skips this workspace; call the purge itself too.
  await withSystemTenant(db, tenantId, (tx) => sql`select * from br_purge_dm_files()`.execute(tx));
  assert.deepEqual(pick((await thread('alice', dm.id)).get(bobs.id)), { body: '去年的報價', files: 2, files_expired: 0 });

  for (const id of [bobs.id, alices.id]) await sentDaysAgo(id, 365);
  const swept = await retention.sweepDmFiles();
  assert.ok(swept.retention >= 3, JSON.stringify(swept));
  for (const who of ['alice', 'bob'] as const) {
    const seen = await thread(who, dm.id);
    assert.deepEqual(pick(seen.get(bobs.id)), { body: '去年的報價', files: 0, files_expired: 2 });
    assert.deepEqual(pick(seen.get(alices.id)), { body: '', files: 0, files_expired: 1 });
    assert.deepEqual(pick(seen.get(recent.id)), { body: '今天的', files: 1, files_expired: 0 }, 'a recent message keeps its file');
  }
  for (const file of [...bobs.files, ...alices.files]) assert.equal(await download('alice', dm.id, file.id), 404);
  assert.deepEqual((await auditsOf('retention')).slice(before), [{ metadata: { reason: 'retention', files: 3 }, object_id: null }]);

  // Nothing more on a second pass; the counter does not grow.
  await retention.sweepDmFiles();
  assert.equal(pick((await thread('bob', dm.id)).get(bobs.id)).files_expired, 2);
});

void test('a deleted message with a file left on it does not roll back the regular sweep', async () => {
  const dm = dmRecord.parse((await call('bob', '/api/dms', { user_id: people.alice.id })).json);
  const kept = await send('bob', dm.id, '墓碑', [await upload('bob', dm.id, 'left-on-tombstone')]);
  const normal = await send('bob', dm.id, '一般', [await upload('bob', dm.id, 'normal')]);
  // Sent a year ago, then deleted (a deleted message cannot change any more, so in this order).
  await sql`update dm_messages set created_at = now() - interval '365 days' where tenant_id = ${tenantId}
    and id in (${kept.id}, ${normal.id})`.execute(admin);
  await sql`update dm_messages set body = '', deleted_at = now(), deleted_by = 'admin' where tenant_id = ${tenantId}
    and id = ${kept.id}`.execute(admin);
  await retention.sweepDmFiles();
  for (const file of [...kept.files, ...normal.files]) assert.equal(await fileExists(file.id), false);
  const seen = await thread('bob', dm.id);
  assert.deepEqual(pick(seen.get(normal.id)), { body: '一般', files: 0, files_expired: 1 });
  assert.deepEqual(pick(seen.get(kept.id)), { body: '', files: 0, files_expired: 0 });
});

void test('the app role cannot run the counter, and the sweep takes no keep time from the caller', async () => {
  const asBob = <T>(work: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: people.bob.id }, work);
  await assert.rejects(asBob((tx) => sql`select br_count_expired_dm_files(array['dmm_x'])`.execute(tx)), { code: '42501' });
  await assert.rejects(asBob((tx) => sql`select * from br_purge_dm_files(1)`.execute(tx)));
});


void test('an owner that cannot bypass row security makes the sweep fail loudly and keep the departure', async () => {
  await dmWithFiles('hal');
  assert.equal((await call('hal', workspaceApiPaths.leave, {})).status, 204);
  await leftDaysAgo('hal', 365);
  // Like a production migration role without BYPASSRLS: it owns the tables (through membership) but is not superuser.
  const role = 'br_nobypass_' + run.replace(/-/g, '_');
  await sql`${sql.raw('create role ' + role + ' nologin nosuperuser nobypassrls in role brain_ripple')}`.execute(admin);
  try {
    await sql`${sql.raw('alter function br_purge_departed_dm_files() owner to ' + role)}`.execute(admin);
    const before = logged.length;
    const swept = await retention.sweepDeparted();
    assert.ok(swept.failed >= 1, JSON.stringify(swept));
    assert.ok(logged.slice(before).some((line) => line.includes('departed DM file sweep failed') && line.includes('(42501)')),
      'the error is in the log');
    assert.ok(logged.slice(before).every((line) => !line.includes('cannot bypass row security')), 'no raw message');
    // The scheduled run ends as failed, so pg-boss shows it.
    const handlers = new Map<string, () => Promise<unknown>>();
    await retention.start({
      work: (queue, handler) => { handlers.set(queue, handler); return Promise.resolve(); },
      schedule: () => Promise.resolve(),
    });
    await assert.rejects(handlers.get('departed-dm-files')?.() ?? Promise.resolve(), /failed in \d+ workspace/);
    assert.ok(logged.slice(before).every((line) => !line.includes(people.hal.id)), 'no person in the log');
    assert.ok(await departure('hal'), 'the departure stays for the next run');
    assert.equal(await filesOf('hal'), 4);
  } finally {
    await sql`alter function br_purge_departed_dm_files() owner to brain_ripple`.execute(admin);
    await sql`${sql.raw('drop role ' + role)}`.execute(admin);
  }
  // With the right owner again, the next run deletes them.
  await retention.sweepDeparted();
  assert.equal(await filesOf('hal'), 0);
  assert.equal(await departure('hal'), undefined);
});

void test('the regular sweep also fails loudly under an owner that cannot bypass row security', async () => {
  const dm = dmRecord.parse((await call('bob', '/api/dms', { user_id: people.alice.id })).json);
  const due = await upload('bob', dm.id, 'owner-check');
  await sql`update dm_files set created_at = now() - interval '25 hours' where id = ${due}`.execute(admin);
  const role = 'br_nobypass_dm_' + run.replace(/-/g, '_');
  await sql`${sql.raw('create role ' + role + ' nologin nosuperuser nobypassrls in role brain_ripple')}`.execute(admin);
  try {
    await sql`${sql.raw('alter function br_purge_dm_files() owner to ' + role)}`.execute(admin);
    const before = logged.length;
    const swept = await retention.sweepDmFiles();
    assert.ok(swept.failed >= 1, JSON.stringify(swept));
    assert.ok(logged.slice(before).some((line) => line.includes('DM file sweep failed') && line.includes('(42501)')));
    assert.equal(await fileExists(due), true);
    // The hourly run ends as failed, so pg-boss shows it.
    const handlers = new Map<string, () => Promise<unknown>>();
    await retention.start({
      work: (queue, handler) => { handlers.set(queue, handler); return Promise.resolve(); },
      schedule: () => Promise.resolve(),
    });
    await assert.rejects(handlers.get('attachment-sweep')?.() ?? Promise.resolve(), /DM file sweep failed in \d+ workspace/);
  } finally {
    await sql`alter function br_purge_dm_files() owner to brain_ripple`.execute(admin);
    await sql`${sql.raw('drop role ' + role)}`.execute(admin);
  }
  await retention.sweepDmFiles();
  assert.equal(await fileExists(due), false);
});

void test('增量審查: a workspace whose transaction rolls back (audit write fails) reports nothing deleted and counts as failed', async () => {
  await dmWithFiles('ivy');
  assert.equal((await call('ivy', workspaceApiPaths.leave, {})).status, 204);
  await leftDaysAgo('ivy', 365);
  const lines: string[] = [];
  const failingAudit = { record: () => Promise.reject(new Error('audit store down for ' + people.ivy.id)) };
  const broken = new AttachmentRetention(db, failingAudit, { retentionDays: 365, log: (line) => { lines.push(line); } });
  const swept = await broken.sweepDeparted();
  assert.deepEqual({ files: swept.files, people: swept.people, failed: swept.failed }, { files: 0, people: 0, failed: 1 });
  assert.equal(await filesOf('ivy'), 4, 'rolled back: every file is still there');
  assert.ok(await departure('ivy'), 'and the departure stays for the next run');
  assert.ok(lines.every((line) => !line.includes('deleted') && !line.includes(people.ivy.id)), lines.join(' | '));
  // The next run with a working audit deletes them.
  await retention.sweepDeparted();
  assert.equal(await filesOf('ivy'), 0);
});

void test('a workspace whose regular DM file sweep rolls back reports nothing deleted and counts as failed', async () => {
  const dm = dmRecord.parse((await call('bob', '/api/dms', { user_id: people.alice.id })).json);
  const sent = await send('bob', dm.id, '回滾測試', [await upload('bob', dm.id, 'rollback')]);
  await sql`update dm_messages set created_at = now() - interval '365 days' where tenant_id = ${tenantId} and id = ${sent.id}`
    .execute(admin);
  const lines: string[] = [];
  const failingAudit = { record: () => Promise.reject(new Error('audit store down')) };
  const broken = new AttachmentRetention(db, failingAudit, { retentionDays: 365, log: (line) => { lines.push(line); } });
  const swept = await broken.sweepDmFiles();
  assert.deepEqual({ unsent: swept.unsent, retention: swept.retention, failed: swept.failed }, { unsent: 0, retention: 0, failed: 1 });
  for (const file of sent.files) assert.equal(await fileExists(file.id), true, 'rolled back: the file is still there');
  assert.equal(pick((await thread('bob', dm.id)).get(sent.id)).files_expired, 0);
  assert.ok(lines.every((line) => !line.includes('swept') && !line.includes('audit store down')), lines.join(' | '));
  await retention.sweepDmFiles();
  assert.equal(pick((await thread('bob', dm.id)).get(sent.id)).files_expired, 1);
});

void test('when the Agent attachment sweep throws, the hourly job still sweeps DM files and ends as failed', async () => {
  const dm = dmRecord.parse((await call('bob', '/api/dms', { user_id: people.alice.id })).json);
  const due = await upload('bob', dm.id, 'independent');
  await sql`update dm_files set created_at = now() - interval '25 hours' where id = ${due}`.execute(admin);
  const lines: string[] = [];
  class AgentSweepDown extends AttachmentRetention {
    override sweep(): Promise<never> {
      return Promise.reject(Object.assign(new Error('agent attachments down'), { code: '57014' }));
    }
  }
  const job = new AgentSweepDown(db, audit, { retentionDays: 365, log: (line) => { lines.push(line); } });
  const handlers = new Map<string, () => Promise<unknown>>();
  await job.start({
    work: (queue, handler) => { handlers.set(queue, handler); return Promise.resolve(); },
    schedule: () => Promise.resolve(),
  });
  await assert.rejects(handlers.get('attachment-sweep')?.() ?? Promise.resolve(), /Agent attachment sweep failed \(57014\)/);
  assert.equal(await fileExists(due), false, 'the DM file sweep ran anyway');
  assert.ok(lines.some((line) => line.includes('Agent attachment sweep failed (57014)')), lines.join(' | '));
  assert.ok(lines.every((line) => !line.includes('agent attachments down')), 'codes only, never the message');
});
