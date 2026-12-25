import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { kbFrozenPersonalSpaces, kbPersonalSpaceKeepDays, personalSpaceExportGraceDays } from '@brain-ripple/contracts/kb';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import { withoutExcludedDocs } from '../src/ai-exclude.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { KbService, withKb } from '../src/kb.ts';
import { KbPersonalRetention } from '../src/kb-retention.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { joinAsFixture } from './fixture-member.ts';
import { openSpaces } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to move the freeze clock');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const people = {
  alice: { id: 'usr_kbret_alice_' + run, tier: 'core' },
  bob: { id: 'usr_kbret_bob_' + run, tier: 'inner' },
  carol: { id: 'usr_kbret_carol_' + run, tier: 'inner' },
  dave: { id: 'usr_kbret_dave_' + run, tier: 'inner' },
  erin: { id: 'usr_kbret_erin_' + run, tier: 'inner' },
  fay: { id: 'usr_kbret_fay_' + run, tier: 'inner' },
  gus: { id: 'usr_kbret_gus_' + run, tier: 'core' },
  hal: { id: 'usr_kbret_hal_' + run, tier: 'inner' },
  ivy: { id: 'usr_kbret_ivy_' + run, tier: 'core' },
} as const;
type Who = keyof typeof people;

const sync = new AuthzSync(db, memoryAuthz());
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const userId = /(?:^|;\s*)kbret_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(userId && Object.values(people).some((person) => person.id === userId) ? { tenantId, userId } : null);
}, audit, { rateLimits: relaxed(), authzSync: sync, bridgeTokenPepper: 'kbret-pepper-' + run });

const pushed: string[] = [];
const logged: string[] = [];
const retention = new KbPersonalRetention(db, audit, (_tenant, objects) => {
  pushed.push(...objects.map((object) => object.id));
  return Promise.resolve();
}, (line) => { logged.push(line); });

const sourceId = 'kbs_kbret_' + run;
const hex = () => randomUUID().replaceAll('-', '');
const commit = 'a'.repeat(40);
const spaces = {} as Record<Who, string>;

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.id + '@example.test', emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, person.id, person.tier);
    }
  });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${sourceId}, ${tenantId}, 'FAKE', 'example/fake', 'main', ${people.alice.id}, 60, ${people.alice.id})`.execute(admin);
  for (const who of Object.keys(people) as Who[]) {
    spaces[who] = 'ksp_' + hex().slice(0, 24);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
      values (${spaces[who]}, ${tenantId}, ${sourceId}, ${'personal-' + who + '-' + run}, 'personal', ${people[who].id}, true)`.execute(admin);
  }
  await openSpaces(admin, tenantId, Object.values(spaces));
});

after(async () => {
  await sql`delete from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId}`.execute(admin);
  await sql`delete from kb_sources where tenant_id = ${tenantId} and id = ${sourceId}`.execute(admin);
  await db.destroy();
  await admin.destroy();
});

/** A personal note of `who` (internal level), optionally shared with other people. */
async function note(who: Who, title: string, sharedWith: Who[] = []) {
  const id = 'kbd_kbret_' + hex().slice(0, 16);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
    values (${id}, ${tenantId}, ${sourceId}, ${spaces[who]}, ${'personal-' + who + '-' + run + '/' + id + '.md'}, ${title},
      'FAKE 內容', 'internal', 'internal', ${commit})`.execute(admin);
  for (const other of sharedWith) await share(id, other);
  return id;
}
const share = (docId: string, who: Who) => sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
  values (${tenantId}, ${docId}, 'user', ${people[who].id}) on conflict do nothing`.execute(admin);
const sharesOf = async (docId: string) => Number((await sql<{ n: string }>`select count(*)::text as n from kb_doc_shares
  where tenant_id = ${tenantId} and doc_id = ${docId}`.execute(admin)).rows[0]?.n);

/** The ids among `ids` that `who` reads through row security (the app role's kb_read_app, br_kb_can_read). */
const readable = async (who: Who, ids: string[]) => (await withSession(db, { tenantId, userId: people[who].id }, (tx) =>
  sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId} and id = any(${ids}::text[]) order by id`
    .execute(tx))).rows.map((row) => row.id).sort();
/** The same question as the @ of a document asks it (br_kb_user_can_read, only for the definers of 096). */
const mentionable = async (who: Who, docId: string) => (await admin.transaction().execute(async (tx) => {
  await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
  return sql<{ ok: boolean }>`select br_kb_user_can_read(${tenantId}, ${docId}, ${people[who].id}) as ok`.execute(tx);
})).rows[0]?.ok;
const frozenAt = async (who: Who) => (await sql<{ frozen_at: Date | null }>`select frozen_at from kb_spaces
  where tenant_id = ${tenantId} and id = ${spaces[who]}`.execute(admin)).rows[0]?.frozen_at ?? null;
const frozenDaysAgo = (who: Who, interval: string) => sql`update kb_spaces set frozen_at = now() - ${interval}::interval
  where tenant_id = ${tenantId} and id = ${spaces[who]}`.execute(admin);
const docsIn = async (who: Who) => Number((await sql<{ n: string }>`select count(*)::text as n from kb_docs
  where tenant_id = ${tenantId} and space_id = ${spaces[who]}`.execute(admin)).rows[0]?.n);
const purgeAudits = async (who: Who) => (await sql<{ metadata: unknown; actor_id: string | null }>`select metadata, actor_id
  from audit_records where tenant_id = ${tenantId} and action = 'kb.personal_space_purged'
  and metadata->>'space_id' = ${spaces[who]} order by seq`.execute(admin)).rows;
const ownerOf = async (who: Who) => (await sql<{ owner_id: string | null }>`select owner_id from kb_spaces
  where tenant_id = ${tenantId} and id = ${spaces[who]}`.execute(admin)).rows[0]?.owner_id ?? null;
const dueSpaces = async () => (await withSystemTenant(db, tenantId, (tx) =>
  sql<{ space_id: string }>`select space_id from br_kb_due_personal_spaces()`.execute(tx))).rows.map((row) => row.space_id);

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await app.request(path, {
    method,
    headers: { cookie: 'kbret_user=' + people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, text };
}

let invitations = 0;
/** Invited back (auth.ts accept: the member row and br_apply_invitation in one transaction). */
async function rejoin(who: Who) {
  invitations += 1;
  const invitationId = 'inv_kbret_' + run + '_' + String(invitations);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${invitationId}, ${tenantId}, ${people[who].id + '@example.test'}, 'member', 'accepted', now() + interval '1 day',
        ${people.alice.id}, 'inner')`.execute(tx);
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: people[who].id, role: 'member', createdAt: new Date() }).execute();
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${people[who].id}, true)`.execute(tx);
    await sql`select * from br_apply_invitation(${invitationId})`.execute(tx);
  });
}

void test('the purge comes 14 + 30 = 44 days after leaving, the same in the contract and in the database', async () => {
  const row = (await sql<{ grace: number; keep: number; total: number }>`select
      extract(day from br_kb_personal_space_export_grace())::int as grace,
      extract(day from br_kb_personal_space_keep())::int as keep,
      extract(day from br_kb_personal_space_purge_after())::int as total`.execute(admin)).rows[0];
  assert.deepEqual(row, { grace: personalSpaceExportGraceDays, keep: kbPersonalSpaceKeepDays,
    total: personalSpaceExportGraceDays + kbPersonalSpaceKeepDays });
  assert.equal(personalSpaceExportGraceDays, 14);
  assert.equal(kbPersonalSpaceKeepDays, 30);
});

void test('removal freezes the personal space at once; nobody reads it, even with a share a sync brought back', async () => {
  const shared = await note('bob', 'FAKE 給 Carol 的筆記', ['carol']);
  const own = await note('bob', 'FAKE 自己的筆記');
  const daves = await note('dave', 'FAKE Dave 的筆記', ['carol']);
  assert.deepEqual(await readable('carol', [shared, own, daves]), [shared, daves].sort());
  assert.deepEqual(await readable('alice', [shared, own]), []);
  assert.equal(await mentionable('carol', shared), true);

  assert.equal((await call('alice', '/api/members/' + people.bob.id, undefined, 'DELETE')).status, 204);
  const frozen = await frozenAt('bob');
  assert.ok(frozen && Date.now() - frozen.getTime() < 60_000, 'the removal froze the space');
  assert.equal(await frozenAt('dave'), null, 'other personal spaces stay open');
  assert.equal(await sharesOf(shared), 0, 'the shares went with the removal');
  assert.deepEqual(await readable('carol', [shared, own, daves]), [daves], 'Carol still reads Dave\'s note only');

  // A GitHub sync puts the frontmatter share back: the frozen space still answers nobody.
  await share(shared, 'carol');
  assert.deepEqual(await readable('carol', [shared, daves]), [daves]);
  assert.equal(await mentionable('carol', shared), false, 'an @ of the frozen note finds nothing for her');
  assert.deepEqual(await readable('alice', [shared, own]), []);
  // The reader-facing list (KbService.readableIds) keeps only ids whose rows the reader sees, so a stale OpenFGA
  // tuple for the shared note cannot bring it back.
  assert.deepEqual(await withKb(db, { tenantId, userId: people.carol.id }, (tx) =>
    withoutExcludedDocs(tx, tenantId, [shared, daves], [])), [daves]);

  // The 365-day DM file sweep drops the departure row of someone who is not a member: that opens nothing.
  await sql`delete from member_departures where tenant_id = ${tenantId} and user_id = ${people.bob.id}`.execute(admin);
  assert.ok(await frozenAt('bob'), 'still frozen without a membership');
});

void test('44 days (14 grace + 30) after the freeze the job writes the audit first, then empties the space', async () => {
  // Bob was removed in the test above; his space holds the two notes.
  assert.equal(await docsIn('bob'), 2);
  for (const ago of ['30 days 1 minute', '43 days 23 hours']) {
    await frozenDaysAgo('bob', ago);
    await retention.sweep();
    assert.ok(!(await dueSpaces()).includes(spaces.bob), ago + ': not due');
    assert.equal(await docsIn('bob'), 2, ago + ': nothing deleted');
  }
  assert.deepEqual(await purgeAudits('bob'), []);

  // Without the audit record in the same transaction, the purge refuses.
  await frozenDaysAgo('bob', '44 days 1 minute');
  await assert.rejects(withSystemTenant(db, tenantId, (tx) =>
    sql`select * from br_kb_purge_personal_space(${spaces.bob})`.execute(tx)), { code: '42501' });
  assert.equal(await docsIn('bob'), 2);

  const swept = await retention.sweep();
  assert.ok(swept.docs >= 2 && swept.failed === 0, JSON.stringify(swept));
  assert.equal(await docsIn('bob'), 0, '44 days: the documents are gone');
  assert.ok(await frozenAt('bob'), 'the emptied space stays frozen, so a sync cannot reopen it');
  assert.deepEqual((await purgeAudits('bob')).map((row) => [row.actor_id, row.metadata]),
    [[null, { space_id: spaces.bob, doc_count: 2 }]]);
  assert.ok(pushed.length >= 2, 'the deleted documents go to OpenFGA');
  assert.equal(await docsIn('dave'), 1, 'Dave\'s note stays');
  assert.ok(logged.every((line) => !line.includes(people.bob.id) && !line.includes('FAKE')), 'the log has counts only');

  // A second pass finds nothing and writes nothing.
  await retention.sweep();
  assert.equal((await purgeAudits('bob')).length, 1);
});

void test('coming back before the purge opens the space again, with the old shares still gone', async () => {
  const shared = await note('erin', 'FAKE Erin 給 Carol', ['carol']);
  assert.equal((await call('erin', workspaceApiPaths.leave, {})).status, 204);
  assert.ok(await frozenAt('erin'), 'leaving on their own freezes the same way');
  assert.deepEqual(await readable('carol', [shared]), []);

  await rejoin('erin');
  assert.equal(await frozenAt('erin'), null, 'coming back opens it');
  assert.deepEqual(await readable('erin', [shared]), [shared], 'Erin reads her own note again');
  assert.deepEqual(await readable('carol', [shared]), [], 'the share removed on leaving stays removed');

  // Even a stale freeze on a member's space past the keep time deletes nothing.
  await frozenDaysAgo('erin', '50 days');
  assert.ok(!(await dueSpaces()).includes(spaces.erin));
  await retention.sweep();
  assert.equal(await docsIn('erin'), 1);
  assert.deepEqual(await purgeAudits('erin'), []);
  await sql`update kb_spaces set frozen_at = null where tenant_id = ${tenantId} and id = ${spaces.erin}`.execute(admin);
});

void test('the core tier sees how many frozen documents and the purge day, never titles; others are refused', async () => {
  await note('fay', 'FAKE Fay 的機密標題');
  assert.equal((await call('fay', workspaceApiPaths.leave, {})).status, 204);
  const frozen = await frozenAt('fay');
  assert.ok(frozen);

  const response = await call('alice', '/api/kb/frozen-personal-spaces');
  assert.equal(response.status, 200, response.text);
  assert.ok(!response.text.includes('FAKE') && !response.text.includes('personal-fay'), 'no title or path');
  const list = kbFrozenPersonalSpaces.parse(JSON.parse(response.text));
  const purgeOn = new Date(frozen.getTime() + (personalSpaceExportGraceDays + kbPersonalSpaceKeepDays) * 86_400_000)
    .toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
  assert.deepEqual(list.items.find((item) => item.owner_id === people.fay.id), { owner_id: people.fay.id, doc_count: 1, purge_on: purgeOn });
  assert.equal(list.items.some((item) => item.owner_id === people.dave.id), false, 'members are not listed');

  assert.equal((await call('carol', '/api/kb/frozen-personal-spaces')).status, 403);
  await assert.rejects(withSession(db, { tenantId, userId: people.carol.id }, (tx) =>
    sql`select * from br_kb_frozen_personal_spaces()`.execute(tx)), { code: '42501' });
});

const kb = new KbService(db, sync, () => undefined);
/** `by` saves the folder of `whose`, as the folder settings page does. */
const save = (by: Who, whose: Who, setting: Parameters<KbService['updateSpace']>[3]) => kb.updateSpace(
  { tenantId, userId: people[by].id }, sourceId, 'personal-' + whose + '-' + run, setting, { record: () => Promise.resolve() });
const handOn = (by: Who, whose: Who, to: Who) => save(by, whose,
  { kind: 'personal', channel_id: null, owner_id: people[to].id, classification: null });
/** A departure row while the member row and the tier are still there: the folder is frozen, and its owner may save it. */
const departedButMember = (who: Who) => sql`insert into member_departures (tenant_id, user_id, left_at)
  values (${tenantId}, ${people[who].id}, now())`.execute(admin);

void test('a core member cannot give the frozen folder of someone who left to another person', async () => {
  const left = await note('gus', 'FAKE Gus 的筆記');
  assert.equal((await call('gus', workspaceApiPaths.leave, {})).status, 204);
  assert.ok(await frozenAt('gus'));
  await assert.rejects(handOn('alice', 'gus', 'hal'), { code: 'FORBIDDEN' });
  assert.equal(await ownerOf('gus'), people.gus.id, 'the folder is still theirs');
  assert.ok(await frozenAt('gus'), 'and still frozen');
  assert.deepEqual(await readable('hal', [left]), []);
});

void test('a frozen folder keeps its owner until it is unfrozen, and is then read by the one it is given to', async () => {
  const given = await note('ivy', 'FAKE Ivy 交給 Hal 的筆記');
  await departedButMember('ivy');
  const since = await frozenAt('ivy');
  assert.ok(since);
  await assert.rejects(handOn('ivy', 'ivy', 'hal'), { code: 'FORBIDDEN' });
  await assert.rejects(save('ivy', 'ivy', { kind: 'tenant', channel_id: null, owner_id: null, classification: null }),
    { code: 'FORBIDDEN' }, 'nor opened to the whole company');
  assert.equal(await ownerOf('ivy'), people.ivy.id, 'the folder is still theirs');
  assert.deepEqual(await frozenAt('ivy'), since, 'and frozen since the same moment');
  assert.deepEqual(await readable('hal', [given]), []);
  await sql`delete from member_departures where tenant_id = ${tenantId} and user_id = ${people.ivy.id}`.execute(admin);
  assert.equal(await frozenAt('ivy'), null);
  assert.ok(await handOn('ivy', 'ivy', 'hal'));
  assert.equal(await ownerOf('ivy'), people.hal.id);
  assert.deepEqual(await readable('hal', [given]), [given], 'the new owner reads it');
});
