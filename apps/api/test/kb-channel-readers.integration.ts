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

/** A company-wide folder that is set up, with `count` documents of `level`. */
async function docs(sourceId: string, level: DataLevel, count = 1) {
  const space = 'ksp_' + hex().slice(0, 24);
  const folder = '資料夾' + hex().slice(0, 10);
  const prefix = 'kbd_kbcr_' + hex().slice(0, 12) + '_';
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, awaiting_setup)
    values (${space}, ${tenantId}, ${sourceId}, ${folder}, 'tenant', true)`.execute(admin);
  await openSpaces(admin, tenantId, [space]);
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

void test('more than 1,000 documents at once give none', async () => {
  const room = await channel('private', [ann, ben]);
  const filler = (count: number) => Array.from({ length: count }, (_, index) => 'kbd_kbcr_filler_' + String(index) + '_' + run);
  assert.deepEqual(await readable(ann, room, [...open, ...filler(999)]), open, 'control: 1,000 documents');
  assert.deepEqual(await readable(ann, room, [...open, ...filler(1000)]), []);
});

void test('a channel of 200 members with 1,000 documents is checked at once, and how long it takes is reported', async (t) => {
  const many = await docs(sourceId, 'internal', 1000);
  const members = [ann, ...await crowd(199, 'outer')];
  const room = await channel('private', members);
  await confirmAll();
  const started = performance.now();
  const kept = await readable(ann, room, many);
  const ms = Math.round(performance.now() - started);
  t.diagnostic('1,000 documents x 200 members: ' + String(ms) + ' ms (an answer gets no document after ' + String(channelReadersMs) + ' ms)');
  assert.equal(kept.length, 1000, 'every member reads every document');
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
