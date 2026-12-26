import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { openDb, withSession } from '../src/db.ts';
import { channelReadersMs } from '../src/orchestration.ts';
import { openSpaces } from './kb-space-fixture.ts';

// br_kb_channel_readable (migration 206): of the given documents, the ones the database lets every member of a channel
// read. The API keeps only what it and the permission service both allow for an answer in a channel. The permission
// service is not asked here: every change of this company counts as confirmed (see confirmAll).
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

const run = randomUUID().slice(0, 8);
const hex = () => randomUUID().replaceAll('-', '');
const tenantId = 'tnt_kbcr_' + run;
const commit = 'a'.repeat(40);

/** A company member of `tier` (fake account). */
async function person(tier: Tier) {
  const id = 'usr_kbcr_' + hex().slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await tx.insertInto('user').values({ id, name: '測試' + id.slice(-6), email: id + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
    await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
  });
  return id;
}

/** `count` fake company members of `tier` at once. */
async function crowd(count: number, tier: Tier) {
  const ids = Array.from({ length: count }, () => 'usr_kbcr_' + hex().slice(0, 16));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into "user" (id, name, email, "emailVerified")
      select id, '測試' || right(id, 6), id || '@example.test', true from unnest(${ids}::text[]) as x(id)`.execute(tx);
    await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
      select gen_random_uuid()::text, ${tenantId}, id, 'member', now() from unnest(${ids}::text[]) as x(id)`.execute(tx);
    await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = any(${ids}::text[])`.execute(tx);
  });
  return ids;
}

async function channel(visibility: 'public' | 'private', members: readonly string[]) {
  const id = 'chn_kbcr_' + hex().slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level)
      values (${id}, ${tenantId}, ${'頻道' + id.slice(-6)}, ${visibility}, ${members[0] ?? null}, 'internal')`.execute(tx);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      select ${tenantId}, ${id}, user_id, 'member' from unnest(${[...members]}::text[]) as x(user_id)`.execute(tx);
  });
  return id;
}

/** Where a folder belongs: the whole company, a channel, a project or one person. */
type Place = { kind: 'tenant' } | { kind: 'channel'; channel: string } | { kind: 'unit'; unit: string }
  | { kind: 'personal'; owner: string };

/** A folder of `place` that is set up (or still waiting, if `waiting`), with `count` documents of `level`. */
async function docs(sourceId: string, level: DataLevel, count = 1, place: Place = { kind: 'tenant' }, waiting = false) {
  const space = 'ksp_' + hex().slice(0, 24);
  const folder = '資料夾' + hex().slice(0, 10);
  const prefix = 'kbd_kbcr_' + hex().slice(0, 12) + '_';
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, channel_id, unit_id, owner_id, awaiting_setup)
    values (${space}, ${tenantId}, ${sourceId}, ${folder}, ${place.kind}, ${place.kind === 'channel' ? place.channel : null},
      ${place.kind === 'unit' ? place.unit : null}, ${place.kind === 'personal' ? place.owner : null}, true)`.execute(admin);
  if (!waiting) await openSpaces(admin, tenantId, [space]);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, archived,
        commit, rev, links_rev)
      select ${prefix} || n, ${tenantId}, ${sourceId}, ${space}, ${folder + '/'} || n || '.md', '頁' || n, '內容' || n,
        ${level}, ${level}, false, ${commit}, 1, 1
      from generate_series(1, ${count}::int) as g(n)`.execute(tx);
    await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
      select tenant_id, id, 1, path, title, body, 'sync', now(), commit from kb_docs
      where tenant_id = ${tenantId} and space_id = ${space}`.execute(tx);
  });
  await confirmAll();
  return Array.from({ length: count }, (_, index) => prefix + String(index + 1));
}

/** One document of `level` in a new folder of `place`. */
const one = async (level: DataLevel, place: Place = { kind: 'tenant' }, waiting = false) =>
  (await docs(sourceId, level, 1, place, waiting))[0];

/** Every permission change of this company counts as confirmed, so only the database's own rule decides. */
const confirmAll = () => sql`update authz_sync set synced_version = version
  where tenant_id = ${tenantId} and synced_version <> version`.execute(admin);

/** What the database lets every member of `channelId` read of `ids`, asked as `caller`. */
const readable = (caller: string, channelId: string, ids: readonly string[], tenant = tenantId) =>
  withSession(db, { tenantId: tenant, userId: caller }, async (tx) =>
    (await sql<{ id: string }>`select br_kb_channel_readable(${channelId}, ${[...ids]}::text[]) as id`.execute(tx)).rows
      .map((row) => row.id).sort());

let boss = '', ann = '', ben = '', cal = '', sourceId = '';
let open: string[] = [], internal: string[] = [], confidential: string[] = [];
before(async () => {
  await sql`insert into tenants (id, name) values (${tenantId}, 'Channel readers fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt")
    values (${tenantId}, 'Channel readers fixture', ${tenantId}, now())`.execute(admin);
  boss = await person('core');
  [ann, ben, cal] = [await person('inner'), await person('inner'), await person('outer')];
  sourceId = 'kbs_kbcr_' + hex().slice(0, 16);
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
      canonical, imported_at, imported_commit)
    values (${sourceId}, ${tenantId}, 'FAKE', ${'example/' + sourceId.slice(-16)}, 'main', ${boss}, 60, ${boss}, 'postgres',
      now(), ${commit})`.execute(admin);
  [open, internal, confidential] = [await docs(sourceId, 'public'), await docs(sourceId, 'internal'), await docs(sourceId, 'confidential')];
});
after(async () => {
  await db.destroy();
  await admin.destroy();
});

void test('a channel keeps the documents that every member reads, the caller among them', async () => {
  const all = [...open, ...internal, ...confidential].sort();
  const pair = await channel('private', [ann, ben]);
  assert.deepEqual(await readable(ann, pair, all), all, 'control: two members who read all three');
  const three = await channel('private', [ann, ben, cal]);
  assert.deepEqual(await readable(ann, three, all), [...open, ...internal].sort(), 'a member of a lower tier reads two of them');
  assert.deepEqual(await readable(cal, three, all), [...open, ...internal].sort(), 'the same, asked by that member');
  assert.deepEqual(await readable(ann, pair, [...confidential, ...confidential]), confidential, 'each document once');
  assert.deepEqual(await readable(ann, pair, ['kbd_kbcr_missing_' + run]), [], 'a document that is not there');
});

void test('a caller who is not a member of the channel, or asks for another company, gets no document', async () => {
  const all = [...open, ...internal].sort();
  for (const visibility of ['private', 'public'] as const) {
    const room = await channel(visibility, [ann, ben]);
    assert.deepEqual(await readable(ann, room, all), all, 'control: a member of the ' + visibility + ' channel');
    // Also in a public channel, which the whole company reads: the answer is checked for its members only.
    assert.deepEqual(await readable(cal, room, all), [], 'someone outside the ' + visibility + ' channel');
    assert.deepEqual(await readable(ann, room, all, 'tnt_kbcr_other_' + run), [], 'the same member, asking for another company');
  }
  assert.deepEqual(await readable(ann, 'chn_kbcr_missing_' + run, all), [], 'a channel that is not there');
});

/** In a transaction of the admin connection that acts as `caller` of `tenant`, the way the definers that use the rule run. */
const asCaller = <T>(caller: string, tenant: string, work: (tx: typeof admin) => Promise<T>) =>
  admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenant}, true), set_config('app.user_id', ${caller}, true)`.execute(tx);
    return work(tx);
  });

// br_kb_users_can_read (migration 211) holds the rule of who reads a document; br_kb_user_can_read asks it for one pair and
// br_kb_channel_readable for a whole channel. So comparing those two alone proves nothing about the rule: both would follow
// a broken one. The answer they are held to is br_kb_can_read, which a person asks for themself and which is a copy of
// the rule kept in migration 198, less the documents in the bin (that copy shows its owner what they threw away).
void test('one person and many give the same answers about the same documents, and both follow the rule a person has for themself', async () => {
  const [gus, dan, eve, lea] = [await person('guest'), await person('inner'), await person('outer'), await person('inner')];
  const room = await channel('private', [ann, eve, lea]);
  const side = await channel('private', [dan, eve]);
  // Gus is a guest here and core in a second company: only the tier of the company that is asked about counts.
  const second = 'tnt_kbcr_second_' + run;
  await sql`insert into tenants (id, name) values (${second}, 'Second company fixture')`.execute(admin);
  await sql`insert into member_tiers (tenant_id, user_id, tier) values (${second}, ${gus}, 'core')`.execute(admin);
  const group = 'grp_kbcr_' + hex().slice(0, 16);
  const unit = 'ou_kbcr_' + hex().slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into groups (id, tenant_id, name, created_by) values (${group}, ${tenantId}, ${'群組' + group.slice(-6)}, ${boss})`
      .execute(tx);
    await sql`insert into group_members (tenant_id, group_id, user_id) values (${tenantId}, ${group}, ${gus}), (${tenantId}, ${group}, ${cal})`
      .execute(tx);
    await sql`insert into org_units (id, tenant_id, kind, name, data_level, created_by)
      values (${unit}, ${tenantId}, 'project', ${'專案' + unit.slice(-6)}, 'confidential', ${boss})`.execute(tx);
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${tenantId}, ${unit}, 'user', ${dan}, 'member', ${boss}), (${tenantId}, ${unit}, 'user', ${cal}, 'member', ${boss})`
      .execute(tx);
  });
  // Documents somebody reads and somebody does not: every way in, and every level.
  const company = { public: open[0], internal: internal[0], confidential: confidential[0], secret: await one('secret') };
  const inRoom = await one('internal', { kind: 'channel', channel: room });
  const inUnit = await one('confidential', { kind: 'unit', unit });
  const annOwn = await one('internal', { kind: 'personal', owner: ann });
  const sharedToCal = await one('internal', { kind: 'channel', channel: side });
  const sharedToGroup = await one('internal', { kind: 'personal', owner: ben });
  const sharedToRoom = await one('internal', { kind: 'personal', owner: dan });
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id) values
    (${tenantId}, ${sharedToCal}, 'user', ${cal}), (${tenantId}, ${sharedToGroup}, 'group', ${group}),
    (${tenantId}, ${sharedToRoom}, 'channel', ${room}), (${tenantId}, ${company.secret}, 'user', ${cal})`.execute(admin);
  const some = [...Object.values(company), inRoom, inUnit, annOwn, sharedToCal, sharedToGroup, sharedToRoom];
  // Documents nobody reads, each for one reason only: without it, someone would read it.
  const held = await one('internal');
  // The mark is computed again on every write of it, so it is set under a lower ceiling, which is then lifted: the document
  // fits its folder and is still marked, so the mark alone keeps it from everyone.
  const ceiling = (level: DataLevel | null) => sql`update kb_spaces s set max_level = ${level} from kb_docs d
    where d.tenant_id = ${tenantId} and d.id = ${held} and s.tenant_id = d.tenant_id and s.id = d.space_id`.execute(admin);
  await ceiling('public');
  await sql`update kb_docs set held = true where tenant_id = ${tenantId} and id = ${held}`.execute(admin);
  await ceiling(null);
  const binned = await one('internal');
  await sql`update kb_docs set trashed_at = now(), trashed_by = ${boss} where tenant_id = ${tenantId} and id = ${binned}`.execute(admin);
  const waiting = await one('internal', { kind: 'tenant' }, true);
  const frozen = await one('internal', { kind: 'personal', owner: eve });
  await sql`update kb_spaces s set frozen_at = now() from kb_docs d
    where d.tenant_id = ${tenantId} and d.id = ${frozen} and s.tenant_id = d.tenant_id and s.id = d.space_id`.execute(admin);
  const pending = await one('internal');
  // Lea has left: her channel rows are still there, her tier is not.
  await sql`delete from member_tiers where tenant_id = ${tenantId} and user_id = ${lea}`.execute(admin);
  const crowded = await channel('private', [boss, ann, ben, cal, gus, dan, eve]);
  const pair3 = await channel('private', [boss, ann]);
  await confirmAll();
  // This document was written with SQL, so there is no row about a change of it yet, and without one it is not waiting for
  // anything. A new row counts as not confirmed.
  await sql`insert into authz_sync (tenant_id, object_type, object_id) values (${tenantId}, 'kb_doc', ${pending})
    on conflict (tenant_id, object_type, object_id) do update set version = authz_sync.version + 1`.execute(admin);
  const none = [held, binned, waiting, frozen, pending];
  const all = [...some, ...none, 'kbd_kbcr_missing_' + run];
  const people = [boss, ann, ben, cal, gus, dan, eve, lea];
  // The fixture is what it says: only the one document marked held is held, and only one change is still on its way.
  assert.deepEqual((await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId} and id = any(${all}::text[]) and held`
    .execute(admin)).rows.map((row) => row.id), [held]);
  assert.deepEqual((await sql<{ id: string }>`select object_id as id from authz_sync where tenant_id = ${tenantId}
    and synced_version < version`.execute(admin)).rows.map((row) => row.id), [pending]);

  const pair = (doc: string, user: string) => doc + ' ' + user;
  const many = (await asCaller(boss, tenantId, (tx) => sql<{ doc_id: string; user_id: string }>`select doc_id, user_id
    from br_kb_users_can_read(${tenantId}, ${all}::text[], ${people}::text[])`.execute(tx))).rows
    .map((row) => pair(row.doc_id, row.user_id)).sort();
  const single = (await asCaller(boss, tenantId, (tx) => sql<{ doc: string; usr: string }>`select d.doc, u.usr
    from unnest(${all}::text[]) as d(doc) cross join unnest(${people}::text[]) as u(usr)
    where br_kb_user_can_read(${tenantId}, d.doc, u.usr)`.execute(tx))).rows.map((row) => pair(row.doc, row.usr)).sort();
  const own: string[] = [];
  for (const user of people) {
    const read = await withSession(db, { tenantId, userId: user }, async (tx) => (await sql<{ doc: string }>`select x.doc
      from unnest(${all}::text[]) as x(doc) where br_kb_can_read(${tenantId}, x.doc)`.execute(tx)).rows);
    own.push(...read.filter((row) => row.doc !== binned).map((row) => pair(row.doc, user)));
  }
  own.sort();
  assert.deepEqual(single, many, 'one pair at a time and all at once');
  assert.deepEqual(many, own, 'and what each person reads by their own rule');
  // Every pair was asked about: each document of the first kind has a reader and someone who does not read it.
  for (const doc of some) {
    const count = own.filter((p) => p.startsWith(doc + ' ')).length;
    assert.ok(count > 0 && count < people.length, doc + ': ' + String(count) + ' readers');
  }
  assert.equal(own.filter((p) => none.some((doc) => p.startsWith(doc + ' '))).length, 0, 'nobody reads the second kind');
  assert.ok(!own.includes(pair(annOwn, lea)) && own.includes(pair(annOwn, ann)), 'control: a personal document');
  // Each kind of share is the only way in for somebody, and a share never reaches past a person's tier.
  const readers = (doc: string) => people.filter((user) => own.includes(pair(doc, user))).sort();
  assert.deepEqual(readers(sharedToCal), [cal, dan, eve].sort(), 'its channel, and Cal by name');
  assert.deepEqual(readers(sharedToGroup), [ben, cal].sort(), 'its owner, and Cal by the group; Gus of the group is a guest');
  assert.deepEqual(readers(sharedToRoom), [ann, dan, eve].sort(), 'its owner, and the channel it is shared with');
  assert.deepEqual(readers(company.secret), [boss], 'not Cal, whom it is shared with');

  // Asked for another company, or with another company's session, nobody reads anything.
  const other = 'tnt_kbcr_other_' + run;
  for (const [session, asked] of [[other, tenantId], [tenantId, other]] as const) {
    const rows = (await asCaller(boss, session, (tx) => sql`select from br_kb_users_can_read(${asked}, ${all}::text[], ${people}::text[])`
      .execute(tx))).rows;
    assert.equal(rows.length, 0, session + ' asks for ' + asked);
    const singles = (await asCaller(boss, session, (tx) => sql`select from unnest(${all}::text[]) as d(doc)
      cross join unnest(${people}::text[]) as u(usr) where br_kb_user_can_read(${asked}, d.doc, u.usr)`.execute(tx))).rows;
    assert.equal(singles.length, 0, 'one pair at a time, ' + session + ' asks for ' + asked);
  }

  // A channel keeps what every one of its members reads, and someone who has left reads nothing.
  const rooms: [string, string[]][] = [[room, [ann, eve, lea]], [side, [dan, eve]], [pair3, [boss, ann]],
    [crowded, [boss, ann, ben, cal, gus, dan, eve]]];
  const kept = new Map<string, string[]>();
  for (const [id, members] of rooms) {
    const expected = all.filter((doc) => members.every((user) => many.includes(pair(doc, user)))).sort();
    kept.set(id, await readable(members[0], id, all));
    assert.deepEqual(kept.get(id), expected, String(members.length) + ' members');
  }
  assert.deepEqual(kept.get(room), [], 'control: Lea has left, so the channel she is still in keeps nothing');
  assert.ok((kept.get(pair3) ?? []).length > 2, 'control: a channel keeps some');
});

// Ids are unique in one company only, so a second company may have a channel, a project, a group and a document with the
// same ids. Every way in has a document of its own here. One person gets in that way here; another, of the same tier, is
// in the channel, the project and the group, and has the share, in the second company only.
void test('the rule reads the documents, memberships and shares of the company it is asked about, also when another has the same ids', async () => {
  const [owner, here, there] = [await person('inner'), await person('inner'), await person('inner')];
  const people = [owner, here, there];
  const twin = 'tnt_kbcr_twin_' + run;
  const room = await channel('private', [here]);
  const group = 'grp_kbcr_' + hex().slice(0, 16);
  const unit = 'ou_kbcr_' + hex().slice(0, 16);
  await sql`insert into tenants (id, name) values (${twin}, 'Company with the same ids fixture')`.execute(admin);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into member_tiers (tenant_id, user_id, tier) values (${twin}, ${owner}, 'inner'), (${twin}, ${there}, 'inner')`
      .execute(tx);
    await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level)
      values (${room}, ${twin}, ${'頻道' + room.slice(-6)}, 'private', ${there}, 'internal')`.execute(tx);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role) values (${twin}, ${room}, ${there}, 'member')`.execute(tx);
    for (const [company, user] of [[tenantId, here], [twin, there]] as const) {
      await sql`insert into groups (id, tenant_id, name, created_by)
        values (${group}, ${company}, ${'群組' + group.slice(-6)}, ${user})`.execute(tx);
      await sql`insert into group_members (tenant_id, group_id, user_id) values (${company}, ${group}, ${user})`.execute(tx);
      await sql`insert into org_units (id, tenant_id, kind, name, data_level, created_by)
        values (${unit}, ${company}, 'project', ${'專案' + unit.slice(-6)}, 'confidential', ${user})`.execute(tx);
      await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
        values (${company}, ${unit}, 'user', ${user}, 'member', ${user})`.execute(tx);
    }
  });

  const inRoom = await one('internal', { kind: 'channel', channel: room });
  const inUnit = await one('internal', { kind: 'unit', unit });
  const sharedToPerson = await one('internal', { kind: 'personal', owner });
  const sharedToGroup = await one('internal', { kind: 'personal', owner });
  const sharedToRoom = await one('internal', { kind: 'personal', owner });
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id) values
    (${tenantId}, ${sharedToPerson}, 'user', ${here}), (${tenantId}, ${sharedToGroup}, 'group', ${group}),
    (${tenantId}, ${sharedToRoom}, 'channel', ${room})`.execute(admin);

  // The second company's own documents: one that everyone there reads, and one of the same owner with the id of
  // sharedToPerson, which is shared with the other person there.
  const twinSource = 'kbs_kbcr_' + hex().slice(0, 16);
  const [twinOpen, twinOwn] = ['ksp_' + hex().slice(0, 24), 'ksp_' + hex().slice(0, 24)];
  const twinDoc = 'kbd_kbcr_twin_' + hex().slice(0, 12);
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
      canonical, imported_at, imported_commit)
    values (${twinSource}, ${twin}, 'FAKE', ${'example/' + twinSource.slice(-16)}, 'main', ${owner}, 60, ${owner}, 'postgres',
      now(), ${commit})`.execute(admin);
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup) values
    (${twinOpen}, ${twin}, ${twinSource}, 'open', 'tenant', null, true),
    (${twinOwn}, ${twin}, ${twinSource}, 'own', 'personal', ${owner}, true)`.execute(admin);
  await openSpaces(admin, twin, [twinOpen, twinOwn]);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, archived,
      commit, rev, links_rev) values
    (${twinDoc}, ${twin}, ${twinSource}, ${twinOpen}, 'open/1.md', '頁1', '內容1', 'public', 'public', false, ${commit}, 1, 1),
    (${sharedToPerson}, ${twin}, ${twinSource}, ${twinOwn}, 'own/1.md', '頁2', '內容2', 'internal', 'internal', false, ${commit}, 1, 1)`
    .execute(admin);
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
    values (${twin}, ${sharedToPerson}, 'user', ${there})`.execute(admin);
  await confirmAll();

  const asked = [internal[0], inRoom, inUnit, sharedToPerson, sharedToGroup, sharedToRoom, twinDoc];
  /** Who of `people` reads a document of `company`: asked for every document and person at once, and one pair at a time. */
  const readersIn = async (company: string) => {
    const pair = (doc: string, user: string) => doc + ' ' + user;
    const many = (await asCaller(there, company, (tx) => sql<{ doc_id: string; user_id: string }>`select doc_id, user_id
      from br_kb_users_can_read(${company}, ${asked}::text[], ${people}::text[])`.execute(tx))).rows
      .map((row) => pair(row.doc_id, row.user_id));
    const single = (await asCaller(there, company, (tx) => sql<{ doc: string; usr: string }>`select d.doc, u.usr
      from unnest(${asked}::text[]) as d(doc) cross join unnest(${people}::text[]) as u(usr)
      where br_kb_user_can_read(${company}, d.doc, u.usr)`.execute(tx))).rows.map((row) => pair(row.doc, row.usr));
    const among = (pairs: readonly string[]) => (doc: string) => people.filter((user) => pairs.includes(pair(doc, user)));
    return [['all at once', among(many)], ['one pair at a time', among(single)]] as const;
  };

  for (const [way, readers] of await readersIn(twin)) {
    assert.deepEqual(readers(twinDoc), [owner, there], 'control, ' + way + ': the second company reads its own document');
    assert.deepEqual(readers(sharedToPerson), [owner, there], 'control, ' + way + ': and the one it shares, under the same id');
  }
  for (const [way, readers] of await readersIn(tenantId)) {
    assert.deepEqual(readers(internal[0]), people, 'control, ' + way + ': all three read what is open to this company');
    assert.deepEqual(readers(twinDoc), [], way + ': a document of the second company');
    assert.deepEqual(readers(inRoom), [here], way + ": a channel's folder, by the members the channel has here");
    assert.deepEqual(readers(inUnit), [here], way + ": a project's folder, by the members the project has here");
    assert.deepEqual(readers(sharedToPerson), [owner, here], way + ': a shared document, by the shares it has here');
    assert.deepEqual(readers(sharedToGroup), [owner, here], way + ': shared with a group, by the members the group has here');
    assert.deepEqual(readers(sharedToRoom), [owner, here], way + ': shared with a channel, by the members the channel has here');
  }
});

void test('more than 1,000 documents at once give none', async () => {
  const room = await channel('private', [ann, ben]);
  const filler = (count: number) => Array.from({ length: count }, (_, index) => 'kbd_kbcr_filler_' + String(index) + '_' + run);
  assert.deepEqual(await readable(ann, room, [...open, ...filler(999)]), open, 'control: 1,000 documents');
  assert.deepEqual(await readable(ann, room, [...open, ...filler(1000)]), []);
});

// br_kb_channel_readable (migration 217) counts the rows br_kb_users_can_read gives for a document, so that rule must give
// each pair of a document and a person once, whatever the number of ways in that person has, and however often either is
// asked about. A pair given twice would count one member as two.
void test('someone who reads a document in several ways counts as one member of a channel', async () => {
  const [reader, other, owner] = [await person('inner'), await person('inner'), await person('inner')];
  const people = [reader, other, owner];
  const room = await channel('private', [reader, other]);
  const side = await channel('private', [reader]);
  const group = 'grp_kbcr_' + hex().slice(0, 16);
  const unit = 'ou_kbcr_' + hex().slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into groups (id, tenant_id, name, created_by) values (${group}, ${tenantId}, ${'群組' + group.slice(-6)}, ${boss})`
      .execute(tx);
    await sql`insert into group_members (tenant_id, group_id, user_id) values (${tenantId}, ${group}, ${reader})`.execute(tx);
    await sql`insert into org_units (id, tenant_id, kind, name, data_level, created_by)
      values (${unit}, ${tenantId}, 'project', ${'專案' + unit.slice(-6)}, 'confidential', ${boss})`.execute(tx);
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${tenantId}, ${unit}, 'user', ${reader}, 'member', ${boss})`.execute(tx);
  });
  // Only the first is for the whole channel. The second has two ways in for one of its two members and none for the other.
  const company = internal[0];
  const twoShares = await one('internal', { kind: 'personal', owner });
  const inSide = await one('internal', { kind: 'channel', channel: side });
  const inUnit = await one('internal', { kind: 'unit', unit });
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id) values
    (${tenantId}, ${twoShares}, 'user', ${reader}), (${tenantId}, ${twoShares}, 'group', ${group}),
    (${tenantId}, ${inSide}, 'user', ${reader}), (${tenantId}, ${inSide}, 'group', ${group}), (${tenantId}, ${inSide}, 'channel', ${side}),
    (${tenantId}, ${inUnit}, 'user', ${reader}), (${tenantId}, ${inUnit}, 'channel', ${side})`.execute(admin);
  await confirmAll();

  const asked = [company, twoShares, inSide, inUnit];
  const pair = (doc: string, user: string) => doc + ' ' + user;
  const pairs = (await asCaller(reader, tenantId, (tx) => sql<{ doc_id: string; user_id: string }>`select doc_id, user_id
    from br_kb_users_can_read(${tenantId}, ${[...asked, ...asked]}::text[], ${[...people, ...people]}::text[])`.execute(tx))).rows
    .map((row) => pair(row.doc_id, row.user_id)).sort();
  const kept = await readable(reader, room, asked);
  // Both at once, so a failure shows the pairs and what the channel made of them.
  assert.deepEqual({ pairs, kept }, {
    pairs: [...people.map((user) => pair(company, user)), pair(twoShares, reader), pair(twoShares, owner),
      pair(inSide, reader), pair(inUnit, reader)].sort(),
    kept: [company],
  });
});

/** How long `readable` takes, in ms, and what it keeps. */
const timed = async (caller: string, channelId: string, ids: readonly string[]) => {
  const started = performance.now();
  const kept = await readable(caller, channelId, ids);
  return { ms: Math.round(performance.now() - started), kept };
};

void test('a channel of 200 members with 1,000 documents is checked before an answer stops waiting for it', async (t) => {
  const many = await docs(sourceId, 'internal', 1000);
  const members = [ann, ...await crowd(199, 'outer')];
  const room = await channel('private', members);
  await confirmAll();
  const { ms, kept } = await timed(ann, room, many);
  t.diagnostic('1,000 company documents x 200 members: ' + String(ms) + ' ms (an answer gets no document after '
    + String(channelReadersMs) + ' ms)');
  assert.equal(kept.length, 1000, 'every member reads every document');
  assert.ok(ms < channelReadersMs, String(ms) + ' ms');
  // The slower way in, reported only: the documents are the channel's own folder's, and each is shared with a member too.
  const own = await docs(sourceId, 'internal', 1000, { kind: 'channel', channel: room });
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
    select ${tenantId}, doc, 'user', ${ann} from unnest(${own}::text[]) as x(doc)`.execute(admin);
  await confirmAll();
  const slower = await timed(ann, room, own);
  t.diagnostic('1,000 channel documents, each shared, x 200 members: ' + String(slower.ms) + ' ms');
  assert.equal(slower.kept.length, 1000, 'every member reads every document of the channel');
});

void test('only the app role runs the check, and it runs as its owner with a fixed search path', async () => {
  const { rows } = await sql<{ name: string; definer: boolean; pinned: boolean; roles: string[]; public: boolean }>`select
      p.oid::regprocedure::text as name, p.prosecdef as definer,
      coalesce('search_path=pg_catalog, public, pg_temp' = any(p.proconfig), false) as pinned,
      array(select r from unnest(${['brain_ripple_app', 'brain_ripple_knowledge', 'brain_ripple_sync']}::text[]) r
        where has_function_privilege(r, p.oid, 'execute') order by r) as roles,
      exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'br_kb_channel_readable'`.execute(admin);
  assert.deepEqual(rows, [{ name: 'br_kb_channel_readable(text,text[])', definer: true, pinned: true, roles: ['brain_ripple_app'], public: false }]);
});

void test("the rule for many people is run by the database's own checks only, as its owner with a fixed search path", async () => {
  const { rows } = await sql<{ name: string; definer: boolean; pinned: boolean; roles: string[]; public: boolean }>`select
      p.oid::regprocedure::text as name, p.prosecdef as definer,
      coalesce('search_path=pg_catalog, public, pg_temp' = any(p.proconfig), false) as pinned,
      array(select r from unnest(${['brain_ripple_app', 'brain_ripple_knowledge', 'brain_ripple_sync']}::text[]) r
        where has_function_privilege(r, p.oid, 'execute') order by r) as roles,
      exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'br_kb_users_can_read'`.execute(admin);
  assert.deepEqual(rows, [{ name: 'br_kb_users_can_read(text,text[],text[])', definer: true, pinned: true, roles: [], public: false }]);
  // The app asks for a channel or for one pair, never for the rule itself.
  await assert.rejects(withSession(db, { tenantId, userId: ann }, (tx) =>
    sql`select from br_kb_users_can_read(${tenantId}, ${open}::text[], ${[ann]}::text[])`.execute(tx)), { code: '42501' });
});

// The id of a folder is unique in one company only, too. Here it is the own folder of one person; in a second company the
// same id is a folder that everyone there reads. Both people are in both companies, with the same tier.
void test('a document is read by the folder it has in its own company, also when another company has a folder with the same id', async () => {
  const [owner, colleague] = [await person('inner'), await person('inner')];
  const people = [owner, colleague];
  const own = await one('internal', { kind: 'personal', owner });
  const folder = (await sql<{ id: string }>`select space_id as id from kb_docs where tenant_id = ${tenantId} and id = ${own}`
    .execute(admin)).rows[0].id;

  const second = 'tnt_kbcr_folder_' + run;
  const secondSource = 'kbs_kbcr_' + hex().slice(0, 16);
  const secondDoc = 'kbd_kbcr_folder_' + hex().slice(0, 12);
  await sql`insert into tenants (id, name) values (${second}, 'Company with the same folder id fixture')`.execute(admin);
  await sql`insert into member_tiers (tenant_id, user_id, tier)
    values (${second}, ${owner}, 'inner'), (${second}, ${colleague}, 'inner')`.execute(admin);
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
      canonical, imported_at, imported_commit)
    values (${secondSource}, ${second}, 'FAKE', ${'example/' + secondSource.slice(-16)}, 'main', ${owner}, 60, ${owner}, 'postgres',
      now(), ${commit})`.execute(admin);
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, awaiting_setup)
    values (${folder}, ${second}, ${secondSource}, 'open', 'tenant', true)`.execute(admin);
  await openSpaces(admin, second, [folder]);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, archived,
      commit, rev, links_rev)
    values (${secondDoc}, ${second}, ${secondSource}, ${folder}, 'open/1.md', '頁1', '內容1', 'internal', 'internal', false,
      ${commit}, 1, 1)`.execute(admin);
  await confirmAll();

  const asked = [internal[0], own, secondDoc];
  /** Who of `people` reads a document of `company`: asked for every document and person at once, and one pair at a time. */
  const readersIn = async (company: string) => {
    const many = (await asCaller(owner, company, (tx) => sql<{ doc: string; usr: string }>`select doc_id as doc, user_id as usr
      from br_kb_users_can_read(${company}, ${asked}::text[], ${people}::text[])`.execute(tx))).rows;
    const single = (await asCaller(owner, company, (tx) => sql<{ doc: string; usr: string }>`select d.doc, u.usr
      from unnest(${asked}::text[]) as d(doc) cross join unnest(${people}::text[]) as u(usr)
      where br_kb_user_can_read(${company}, d.doc, u.usr)`.execute(tx))).rows;
    const among = (rows: typeof many) => (doc: string) =>
      people.filter((user) => rows.some((row) => row.doc === doc && row.usr === user));
    return [['all at once', among(many)], ['one pair at a time', among(single)]] as const;
  };

  for (const [way, readers] of await readersIn(second)) {
    assert.deepEqual(readers(secondDoc), people, 'control, ' + way + ': everyone in the second company reads what is in its folder');
  }
  for (const [way, readers] of await readersIn(tenantId)) {
    assert.deepEqual(readers(internal[0]), people, 'control, ' + way + ': both read what is open to this company');
    assert.deepEqual(readers(own), [owner], way + ": a document in a person's own folder, by the folder it has here");
  }
});
