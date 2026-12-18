import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { kbDocTuples } from '@brain-ripple/authz';
import type { KbSource } from '@brain-ripple/contracts/kb';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { KbPersonalRetention } from '../src/kb-retention.ts';
import { KbService, withKb } from '../src/kb.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { fgaTestOptions, settled, TestAuthzSync } from './fga-test.ts';

// A document above its space's level ceiling is held: stored as the source declares it, and read by nobody. Migration
// 166 sets and clears the mark; these tests go through the sync, the import, the settings page and the tier change.
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const authz = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz();
/** The relations each document has after the last push to OpenFGA. */
const relations = new Map<string, string[]>();
const recording: Authz = { ...authz, syncKbDoc: async (tenant, docId, doc) => {
  await authz.syncKbDoc(tenant, docId, doc);
  relations.set(docId, doc === null ? [] : kbDocTuples(tenant, docId, doc).map((tuple) => tuple.relation).sort());
} };
const sync = new TestAuthzSync(db, recording, () => undefined);

const run = randomUUID().slice(0, 8);
const hex = () => randomUUID().replaceAll('-', '');
const tenantId = 'tnt_kbceil_' + run;
interface Person { id: string; name: string }
const people = new Map<string, Person>();
const as = (who: Person) => ({ tenantId, userId: who.id });

const kb = new KbService(db, sync, () => undefined);
const relaxed = Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  return Promise.resolve(people.has(userId) ? { tenantId, userId } : null);
}, audit, { rateLimits: relaxed, authzSync: sync, kb, bridgeTokenPepper: 'test-pepper-' + run,
  orchestrator: new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined }) });

async function call(who: Person, path: string, body?: object, method = body ? 'PUT' : 'GET') {
  const response = await app.request('/api' + path, {
    method, headers: { cookie: who.id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, text: await response.text() };
}

async function push(objects: Parameters<typeof sync.flush>[1] & object) {
  for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, objects), true);
}

async function person(tier: Tier): Promise<Person> {
  const id = 'usr_kbceil_' + hex().slice(0, 16);
  const made = { id, name: '測試' + id.slice(-6) };
  await admin.transaction().execute(async (tx) => {
    await tx.insertInto('user').values({ id, name: made.name, email: id + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
    await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
    await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
  });
  people.set(id, made);
  await push([{ type: 'tenant', id: tenantId }]);
  return made;
}

// The first core member is the workspace admin (049) and the sync user; alice is another core member, bob is not one.
let boss: Person, alice: Person, bob: Person;
before(async () => {
  await sql`insert into tenants (id, name) values (${tenantId}, 'Level ceiling fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt")
    values (${tenantId}, 'Level ceiling fixture', ${tenantId}, now())`.execute(admin);
  boss = await person('core');
  alice = await person('core');
  bob = await person('inner');
});
after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function source(canonical: 'github' | 'postgres' = 'postgres') {
  const id = 'kbs_kbceil_' + hex().slice(0, 16);
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
      canonical, imported_at, imported_commit)
    values (${id}, ${tenantId}, 'FAKE', ${'example/' + id.slice(-16)}, 'main', ${boss.id}, 60, ${boss.id}, ${canonical},
      ${canonical === 'postgres' ? new Date() : null}, ${canonical === 'postgres' ? 'a'.repeat(40) : null})`.execute(admin);
  return id;
}

interface Space { id: string; sourceId: string; folder: string }
interface Setting {
  kind?: 'tenant' | 'unit' | 'personal'; owner?: Person; unit?: string; max?: DataLevel; classification?: DataLevel; waiting?: boolean; id?: string;
}
async function space(sourceId: string, setting: Setting = {}): Promise<Space> {
  const made = { id: setting.id ?? 'ksp_' + hex().slice(0, 24), sourceId, folder: '資料夾' + hex().slice(0, 10) };
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, unit_id, max_level, classification, awaiting_setup)
    values (${made.id}, ${tenantId}, ${sourceId}, ${made.folder}, ${setting.owner ? 'personal' : setting.unit ? 'unit' : setting.kind ?? 'tenant'},
      ${setting.owner?.id ?? null}, ${setting.unit ?? null}, ${setting.max ?? null}, ${setting.classification ?? null},
      ${setting.waiting ?? false})`.execute(admin);
  await push([{ type: 'kb_space', id: made.id }]);
  return made;
}

interface Doc { id: string; path: string; title: string; word: string }
/** A document with two versions, the second one current. */
async function doc(where: Space, level: DataLevel, state: { archived?: boolean; trashed?: boolean; id?: string } = {}): Promise<Doc> {
  const mark = hex();
  const title = '標題' + mark.slice(0, 8);
  const made = { id: state.id ?? 'kbd_kbceil_' + mark.slice(8, 24), path: where.folder + '/' + title + '.md', title, word: '暗號' + mark.slice(24, 32) };
  const commit = 'a'.repeat(40);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, archived,
        trashed_at, trashed_by, commit, rev, links_rev)
      values (${made.id}, ${tenantId}, ${where.sourceId}, ${where.id}, ${made.path}, ${title}, ${made.word}, ${level}, ${level},
        ${state.archived ?? false}, ${state.trashed ? new Date() : null}, ${state.trashed ? boss.id : null}, ${commit}, 2, 2)`.execute(tx);
    for (const rev of [1, 2]) {
      await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
        values (${tenantId}, ${made.id}, ${rev}, ${made.path}, ${title}, ${made.word}, 'sync', now(), ${commit})`.execute(tx);
    }
    await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key)
      values (${tenantId}, ${made.id}, 0, '[[別頁]]', '別頁', '別頁')`.execute(tx);
  });
  await push([{ type: 'kb_doc', id: made.id }]);
  return made;
}

/** A project of `level`, led by `lead`. */
async function project(level: DataLevel, lead: Person) {
  const id = 'ou_' + randomUUID();
  await sql`insert into org_units (id, tenant_id, kind, name, data_level, created_by)
    values (${id}, ${tenantId}, 'project', ${'專案' + id.slice(3, 11)}, ${level}, ${boss.id})`.execute(admin);
  await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
    values (${tenantId}, ${id}, 'user', ${lead.id}, 'lead', ${boss.id})`.execute(admin);
  await push([{ type: 'org_unit', id }]);
  return id;
}

const save = (who: Person, where: Space, setting: object) =>
  call(who, '/kb/sources/' + where.sourceId + '/spaces/' + encodeURIComponent(where.folder), setting);
const setTier = async (who: Person, tier: Tier) => {
  const changed = await call(boss, '/members/' + who.id + '/tier', { tier });
  assert.equal(changed.status, 200, changed.text);
  await settled(admin, tenantId);
};
const remove = async (who: Person) => {
  assert.equal((await call(boss, '/members/' + who.id, undefined, 'DELETE')).status, 204);
  await settled(admin, tenantId);
};
const isHeld = async (docId: string) => (await sql<{ held: boolean }>`select held from kb_docs
  where tenant_id = ${tenantId} and id = ${docId}`.execute(admin)).rows[0].held;
/** The version the export of someone who left reads (181); null: nobody left, or the document came later. */
const departedRev = async (docId: string) => (await sql<{ departed_rev: number | null }>`select departed_rev from kb_docs
  where tenant_id = ${tenantId} and id = ${docId}`.execute(admin)).rows[0].departed_rev;
const spaceRow = async (where: Space) => (await sql<{ kind: string; unit_id: string | null; max_level: string | null }>`
  select kind, unit_id, max_level from kb_spaces where tenant_id = ${tenantId} and id = ${where.id}`.execute(admin)).rows[0];
const frozenAt = async (where: Space) => (await sql<{ frozen_at: Date | null }>`select frozen_at from kb_spaces
  where tenant_id = ${tenantId} and id = ${where.id}`.execute(admin)).rows[0].frozen_at;
/** The audit rows of what was held: who, where and which level. */
const heldAudits = async (docId: string) => (await sql<{ actor_id: string | null; metadata: unknown }>`select actor_id, metadata
  from audit_records where tenant_id = ${tenantId} and action = 'kb.doc_held' and object_id = ${docId} order by seq`.execute(admin)).rows;

/** Every way to the document that answers `who`, by name; [] = it is not there for them at all. */
async function waysIn(who: Person, target: Doc) {
  const ways: string[] = [];
  const base = '/kb/docs/' + target.id;
  for (const path of [base, base + '/revisions', base + '/revisions/1', base + '/revisions/2']) {
    const answer = await call(who, path);
    assert.ok([200, 404].includes(answer.status), path + ' ' + answer.text);
    if (answer.status === 200) ways.push('GET ' + path.replace(target.id, ':id'));
  }
  if ((await call(who, '/kb/search?q=' + encodeURIComponent(target.word))).text.includes(target.id)) ways.push('search');
  if ((await call(who, '/kb/tree')).text.includes(target.title)) ways.push('tree');
  const rows = async (name: string, inRole: typeof withSession, query: RawBuilder<unknown>) => {
    if ((await inRole(db, as(who), (tx) => query.execute(tx))).rows.length > 0) ways.push(name);
  };
  await rows('kb_docs as the app', withSession, sql`select from kb_docs where id = ${target.id}`);
  await rows('kb_revisions as the app', withSession, sql`select from kb_revisions where doc_id = ${target.id}`);
  await rows('kb_docs', withKb, sql`select from kb_docs where id = ${target.id}`);
  await rows('kb_revisions', withKb, sql`select from kb_revisions where doc_id = ${target.id}`);
  await rows('kb_links', withKb, sql`select from kb_links where from_doc_id = ${target.id}`);
  const mentioned = await admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
    return (await sql<{ ok: boolean }>`select br_kb_user_can_read(${tenantId}, ${target.id}, ${who.id}) as ok`.execute(tx)).rows[0].ok;
  });
  if (mentioned) ways.push('@ mention');
  if (await sync.authz.canReadKbDoc(tenantId, who.id, target.id)) ways.push('OpenFGA');
  return ways;
}
const allWays = ['GET /kb/docs/:id', 'GET /kb/docs/:id/revisions', 'GET /kb/docs/:id/revisions/1', 'GET /kb/docs/:id/revisions/2',
  'search', 'tree', 'kb_docs as the app', 'kb_revisions as the app', 'kb_docs', 'kb_revisions', 'kb_links', '@ mention', 'OpenFGA'];

const labels = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' } as const;
interface Change { path: string; level?: DataLevel; text?: string; deleted?: boolean }
/** One sync (or import) as the Bridge of the source's sync user sends it. */
async function syncOnce(sourceId: string, changes: Change[], trigger: 'manual' | 'import' = 'manual') {
  const runId = 'kbr_kbceil_' + hex().slice(0, 16);
  await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status)
    values (${runId}, ${tenantId}, ${sourceId}, ${trigger}, 'queued')`.execute(admin);
  const bridge = 'brg_kbceil_' + run;
  const job = await kb.claim(as(boss), bridge);
  assert.equal(job?.run_id, runId);
  const commit = (hex() + hex()).slice(0, 40);
  assert.equal(await kb.applyChanges(as(boss), bridge, runId, commit, changes.map((change) => change.deleted
    ? { op: 'delete' as const, path: change.path }
    : { op: 'upsert' as const, path: change.path,
        content: `---\nclassification: ${labels[change.level ?? 'public']}\n---\n\n# ${change.text ?? '標題'}\n\n${change.text ?? '內文'}\n` })),
  changes.length);
  assert.equal(await kb.complete(as(boss), bridge, runId, 'succeeded', commit, null), true);
}
const docAt = async (sourceId: string, path: string) => (await sql<{ id: string; title: string; body: string; data_level: string; held: boolean }>`
  select id, title, body, data_level, held from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId} and path = ${path}`
  .execute(admin)).rows.at(0);
/** The same document, for waysIn. */
async function found(sourceId: string, path: string): Promise<Doc> {
  const row = await docAt(sourceId, path);
  assert.ok(row, path);
  return { id: row.id, path, title: row.title, word: row.title };
}

// ---- Nobody reads a held document ------------------------------------------------------------------------------------

void test('a document that rises above its folder\'s ceiling is there for nobody by any way in, and comes back when it fits', async () => {
  const sourceId = await source();
  const limited = await space(sourceId, { max: 'confidential' });
  const open = await space(sourceId);
  const target = await doc(limited, 'internal');
  const control = await doc(open, 'internal');
  for (const who of [boss, alice, bob]) assert.deepEqual(await waysIn(who, target), allWays, 'the check itself finds every way');

  for (const { id } of [target, control]) {
    await sql`update kb_docs set data_level = 'secret' where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
    await push([{ type: 'kb_doc', id }]);
  }
  assert.deepEqual([await isHeld(target.id), await isHeld(control.id)], [true, false]);
  for (const who of [boss, alice, bob]) assert.deepEqual(await waysIn(who, target), [], 'the core tier is nobody special here');
  assert.deepEqual(await waysIn(alice, control), allWays, 'the same level in a folder that takes it');

  await sql`update kb_docs set data_level = 'internal' where tenant_id = ${tenantId} and id = ${target.id}`.execute(admin);
  await settled(admin, tenantId);
  for (const who of [boss, alice, bob]) assert.deepEqual(await waysIn(who, target), allWays);
});

void test('a page that links to a held document, or is linked from it, does not name it', async () => {
  const where = await space(await source(), { max: 'confidential' });
  const page = await doc(where, 'internal');
  const other = await doc(where, 'internal');
  await sql`update kb_links set to_doc_id = ${other.id} where tenant_id = ${tenantId} and from_doc_id = ${page.id}`.execute(admin);
  await sql`update kb_links set to_doc_id = ${page.id} where tenant_id = ${tenantId} and from_doc_id = ${other.id}`.execute(admin);
  const named = async () => {
    const answer = await call(alice, '/kb/docs/' + page.id);
    assert.equal(answer.status, 200, answer.text);
    return [answer.text.includes(other.id), answer.text.includes(other.title)];
  };
  assert.deepEqual(await named(), [true, true], 'the link and the backlink');
  await sql`update kb_docs set data_level = 'secret' where tenant_id = ${tenantId} and id = ${other.id}`.execute(admin);
  await settled(admin, tenantId);
  assert.deepEqual(await named(), [false, false]);
});

void test('OpenFGA keeps no relation of a held document, not even a share', async () => {
  const owner = await person('core');
  const own = await space(await source(), { owner });
  const note = await doc(own, 'secret');
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
    values (${tenantId}, ${note.id}, 'user', ${alice.id})`.execute(admin);
  await push([{ type: 'kb_doc', id: note.id }]);
  const full = relations.get(note.id) ?? [];
  assert.ok(full.includes('space') && full.includes('shared'), 'the space, the level and the share');
  await setTier(owner, 'inner');
  assert.deepEqual(relations.get(note.id), []);
  for (const who of [owner, alice, boss, bob]) assert.equal(await sync.authz.canReadKbDoc(tenantId, who.id, note.id), false);
  await setTier(owner, 'core');
  assert.deepEqual(relations.get(note.id), full, 'and has them again once it fits');
});

// ---- A personal space follows its owner's tier -----------------------------------------------------------------------

void test('the owner of a personal space who loses a tier no longer reads what is above the new one; a promotion gives it back', async () => {
  const owner = await person('core');
  const own = await space(await source(), { owner });
  const top = await doc(own, 'secret');
  const middle = await doc(own, 'confidential');
  const low = await doc(own, 'internal');
  for (const note of [top, middle, low]) assert.deepEqual(await waysIn(owner, note), allWays);

  await setTier(owner, 'outer');
  assert.deepEqual(await waysIn(owner, top), []);
  assert.deepEqual(await waysIn(owner, middle), []);
  assert.deepEqual(await waysIn(owner, low), allWays);
  assert.deepEqual(await heldAudits(top.id), [{ actor_id: boss.id, metadata: { space_id: own.id, data_level: 'secret' } }]);
  assert.deepEqual(await heldAudits(middle.id), [{ actor_id: boss.id, metadata: { space_id: own.id, data_level: 'confidential' } }]);
  assert.deepEqual(await heldAudits(low.id), []);

  await setTier(owner, 'inner');
  assert.deepEqual(await waysIn(owner, top), []);
  assert.deepEqual(await waysIn(owner, middle), allWays);
  await setTier(owner, 'core');
  assert.deepEqual(await waysIn(owner, top), allWays);
});

void test('a ceiling set on a personal space does not keep what its owner\'s tier no longer allows', async () => {
  const owner = await person('core');
  const own = await space(await source(), { owner, max: 'secret' });
  const note = await doc(own, 'secret');
  assert.deepEqual(await waysIn(owner, note), allWays);
  await setTier(owner, 'inner');
  assert.deepEqual(await waysIn(owner, note), []);
  // And the setting still lowers it below the tier.
  const low = await space(own.sourceId, { owner, max: 'public' });
  assert.equal(await isHeld((await doc(low, 'internal')).id), true);
});

void test('who leaves exports what they could read that day; their documents are not marked again', async () => {
  const owner = await person('core');
  const own = await space(await source(), { owner });
  const [top, low] = [await doc(own, 'secret'), await doc(own, 'internal')];
  await remove(owner);
  assert.deepEqual([await isHeld(top.id), await isHeld(low.id)], [false, false]);
  assert.deepEqual(await exported(owner), { paths: [top.path, low.path].sort(), held: 0 });
});
/** Every document of their folders now, held ones too. */
const everyDocOf = async (who: Person) => (await sql<{ id: string }>`select d.id from kb_docs d
  join kb_spaces s on s.tenant_id = d.tenant_id and s.id = d.space_id
  where d.tenant_id = ${tenantId} and s.kind = 'personal' and s.owner_id = ${who.id}`.execute(admin)).rows.map((row) => row.id);
async function exported(who: Person) {
  // Asked for by id, the texts must be those of the list and no more.
  const every = await everyDocOf(who);
  return withSession(db, as(who), async (tx) => {
    const listed = (await sql<{ path: string }>`select path from br_departed_export_index(${tenantId})`.execute(tx)).rows;
    const read = (await sql<{ path: string }>`select path from br_departed_export(${tenantId}, ${every}::text[])`.execute(tx)).rows;
    assert.deepEqual(read, listed, 'the texts and the list are the same documents in the same order');
    return {
      paths: listed.map((row) => row.path).sort(),
      held: (await sql<{ n: number }>`select br_departed_export_held(${tenantId}) as n`.execute(tx)).rows[0].n,
    };
  });
}

/** The text the export gives for each path. */
async function exportedTexts(who: Person) {
  const every = await everyDocOf(who);
  const rows = await withSession(db, as(who), async (tx) => (await sql<{ path: string; body: string }>`
    select path, body from br_departed_export(${tenantId}, ${every}::text[])`.execute(tx)).rows);
  return Object.fromEntries(rows.map((row) => [row.path, row.body]));
}

/** Invited back (auth.ts accept: the member row and br_apply_invitation in one transaction). */
async function rejoin(who: Person, tier: Tier) {
  const invitation = 'inv_kbceil_' + hex().slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${invitation}, ${tenantId}, ${who.id + '@example.test'}, 'member', 'accepted', now() + interval '1 day',
        ${boss.id}, ${tier})`.execute(tx);
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: who.id, role: 'member', createdAt: new Date() }).execute();
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${who.id}, true)`.execute(tx);
    await sql`select * from br_apply_invitation(${invitation})`.execute(tx);
  });
  await push([{ type: 'tenant', id: tenantId }]);
  await settled(admin, tenantId);
}

void test('a core member who leaves and is invited back as an outer member reads nothing above the outer tier', async () => {
  const owner = await person('core');
  const own = await space(await source(), { owner });
  const [top, low] = [await doc(own, 'secret'), await doc(own, 'internal')];
  await remove(owner);
  await rejoin(owner, 'outer');
  // This test does not go through the accept route, so it sends the relations itself.
  await push([{ type: 'kb_space', id: own.id }, { type: 'kb_doc', id: top.id }, { type: 'kb_doc', id: low.id }]);
  assert.deepEqual(await waysIn(owner, top), []);
  assert.deepEqual(await waysIn(owner, low), allWays);
});

void test('a sync into the folder of someone who left changes no mark there; what it adds or raises is held', async () => {
  const owner = await person('core');
  const sourceId = await source('github');
  const own = await space(sourceId, { owner });
  const path = (name: string) => own.folder + '/' + name + '.md';
  await syncOnce(sourceId, [{ path: path('照舊'), level: 'secret' }, { path: path('降級'), level: 'secret' }, { path: path('升級'), level: 'internal' }]);
  await remove(owner);
  await syncOnce(sourceId, [{ path: path('照舊'), level: 'secret', text: '改過' }, { path: path('降級'), level: 'confidential' },
    { path: path('升級'), level: 'confidential' }, { path: path('新增'), level: 'public' }]);
  const marks = async () => Promise.all(['照舊', '降級', '升級', '新增'].map(async (name) => (await docAt(sourceId, path(name)))?.held));
  assert.deepEqual(await marks(), [false, false, true, true]);
  assert.deepEqual(await exported(owner), { paths: [path('照舊'), path('降級')].sort(), held: 1 },
    'the one that rose is counted; the one that came later was never theirs');
});

void test('a whole import after they left changes nothing of their export', async () => {
  const owner = await person('inner');
  const sourceId = await source('github');
  const own = await space(sourceId, { owner });
  const [changed, gone, added] = ['改內文', '刪掉', '後來加'].map((name) => own.folder + '/' + name + '.md');
  await syncOnce(sourceId, [{ path: changed, text: '原本' }, { path: gone, text: '原本' }]);
  const before = (await docAt(sourceId, changed))?.body ?? '';
  await remove(owner);
  await syncOnce(sourceId, [{ path: changed, text: '匯入的新內文' }, { path: gone, deleted: true }, { path: added, text: '匯入的新文件' }], 'import');
  assert.notEqual((await docAt(sourceId, changed))?.body, before, 'control: the workspace has the new text');
  assert.deepEqual(await exportedTexts(owner), { [changed]: before });
  assert.deepEqual(await exported(owner), { paths: [changed], held: 0 });
});

void test('who comes back has no version of their departure left, and the next departure sets the one of that day', async () => {
  const owner = await person('core');
  const sourceId = await source('github');
  const own = await space(sourceId, { owner });
  const [top, low] = [own.folder + '/高.md', own.folder + '/低.md'];
  await syncOnce(sourceId, [{ path: top, level: 'secret', text: '一' }, { path: low, text: '一' }]);
  const [topId, lowId] = [(await found(sourceId, top)).id, (await found(sourceId, low)).id];
  const versions = async () => [await departedRev(topId), await departedRev(lowId)];
  assert.deepEqual(await versions(), [null, null]);
  await remove(owner);
  assert.deepEqual(await versions(), [1, 1]);
  await syncOnce(sourceId, [{ path: low, text: '二' }]);
  await rejoin(owner, 'outer');
  assert.deepEqual(await versions(), [null, null]);
  assert.deepEqual([await isHeld(topId), await isHeld(lowId)], [true, false]);
  await remove(owner);
  assert.deepEqual(await versions(), [1, 2]);
  assert.deepEqual(await exportedTexts(owner), { [low]: (await docAt(sourceId, low))?.body });
  assert.deepEqual(await exported(owner), { paths: [low], held: 1 });
});

void test('held documents of someone who left are deleted with the rest when their time is over', async () => {
  const owner = await person('inner');
  const own = await space(await source(), { owner });
  const [top, low] = [await doc(own, 'secret'), await doc(own, 'internal')];
  assert.deepEqual([await isHeld(top.id), await isHeld(low.id)], [true, false]);
  await remove(owner);
  // Moves the freeze back, and does not make one: without it the folder would never be due.
  await sql`update kb_spaces set frozen_at = now() - interval '45 days'
    where tenant_id = ${tenantId} and id = ${own.id} and frozen_at is not null`.execute(admin);
  await new KbPersonalRetention(db, audit, () => Promise.resolve(), () => undefined).sweep();
  const left = (await sql`select from kb_docs where tenant_id = ${tenantId} and space_id = ${own.id}`.execute(admin)).rows;
  assert.equal(left.length, 0);
});

// ---- Sync and first import -------------------------------------------------------------------------------------------

void test('a sync stores a document above the ceiling as declared and holds it; the rest of the batch is there', async () => {
  const sourceId = await source('github');
  const shared = await space(sourceId, { max: 'internal' });
  const outer = await person('outer');
  const own = await space(sourceId, { owner: outer });
  const [fits, above, note] = [shared.folder + '/合適.md', shared.folder + '/超過.md', own.folder + '/筆記.md'];
  await syncOnce(sourceId, [{ path: fits, level: 'internal', text: '合適' + run }, { path: above, level: 'secret', text: '超過' + run },
    { path: note, level: 'confidential', text: '筆記' + run }]);
  await settled(admin, tenantId);
  const rows = await Promise.all([fits, above, note].map((path) => docAt(sourceId, path)));
  assert.deepEqual(rows.map((row) => [row?.data_level, row?.held]), [['internal', false], ['secret', true], ['confidential', true]],
    'the level stays what the source says');
  for (const who of [boss, alice, bob, outer]) {
    assert.deepEqual(await waysIn(who, await found(sourceId, above)), []);
    assert.deepEqual(await waysIn(who, await found(sourceId, note)), []);
  }
  assert.ok((await waysIn(bob, await found(sourceId, fits))).includes('GET /kb/docs/:id'));
  assert.deepEqual(await heldAudits(rows[1]?.id ?? ''), [{ actor_id: boss.id, metadata: { space_id: shared.id, data_level: 'secret' } }]);
  assert.deepEqual(await heldAudits(rows[0]?.id ?? ''), []);

  // The source raises one that was read, and lowers the other: both follow.
  await syncOnce(sourceId, [{ path: fits, level: 'confidential', text: '合適' + run }, { path: above, level: 'internal', text: '超過' + run }]);
  await settled(admin, tenantId);
  assert.deepEqual(await waysIn(bob, await found(sourceId, fits)), []);
  assert.ok((await waysIn(bob, await found(sourceId, above))).includes('GET /kb/docs/:id'));
  // A held document the source no longer has goes as any other.
  await syncOnce(sourceId, [{ path: fits, deleted: true }]);
  assert.equal(await docAt(sourceId, fits), undefined);
});

void test('a wrong share name in a held document is told to nobody: the notice would name its path', async () => {
  const sourceId = await source('github');
  const shared = await space(sourceId, { max: 'internal' });
  const [fits, above] = [shared.folder + '/錯名合適.md', shared.folder + '/錯名超過.md'];
  const runId = 'kbr_kbceil_' + hex().slice(0, 16);
  await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status)
    values (${runId}, ${tenantId}, ${sourceId}, 'manual', 'queued')`.execute(admin);
  const [bridge, commit] = ['brg_kbceil_' + run, 'c'.repeat(40)];
  assert.equal((await kb.claim(as(boss), bridge))?.run_id, runId);
  const content = (level: DataLevel) => `---\nclassification: ${labels[level]}\nshare:\n  - 'user:nobody-${run}@example.test'\n---\n\n# 錯名\n`;
  await kb.applyChanges(as(boss), bridge, runId, commit, [{ op: 'upsert', path: fits, content: content('internal') },
    { op: 'upsert', path: above, content: content('secret') }]);
  assert.equal(await kb.complete(as(boss), bridge, runId, 'succeeded', commit, null), true);
  const told = async (path: string) => (await sql`select from staff_messages where tenant_id = ${tenantId}
    and strpos(body, ${path}) > 0`.execute(admin)).rows.length > 0;
  assert.deepEqual([await told(fits), await told(above)], [true, false]);
  const runs = await call(alice, '/kb/sources/' + sourceId + '/runs');
  assert.deepEqual([runs.status, runs.text.includes(fits), runs.text.includes(above)], [200, true, false]);
  // What the sync stored with the run, before any reader's rules leave something out.
  const stored = (await sql<{ unresolved_share_list: { path: string }[] }>`select unresolved_share_list from kb_sync_runs
    where tenant_id = ${tenantId} and id = ${runId}`.execute(admin)).rows[0].unresolved_share_list;
  assert.deepEqual(stored.map((item) => item.path), [fits]);
});

void test('the first import holds a document above the ceiling, and a higher ceiling releases it', async () => {
  const sourceId = await source('github');
  const shared = await space(sourceId, { max: 'internal' });
  const [fits, above] = [shared.folder + '/匯入合適.md', shared.folder + '/匯入超過.md'];
  await syncOnce(sourceId, [{ path: fits, level: 'public', text: '匯入合適' + run }, { path: above, level: 'secret', text: '匯入超過' + run }], 'import');
  await settled(admin, tenantId);
  assert.deepEqual([(await docAt(sourceId, fits))?.held, (await docAt(sourceId, above))?.held], [false, true]);
  const held = await found(sourceId, above);
  for (const who of [boss, alice, bob]) assert.deepEqual(await waysIn(who, held), []);
  const raised = await save(alice, shared, { kind: 'tenant', max_level: 'secret' });
  assert.equal(raised.status, 200, raised.text);
  await settled(admin, tenantId);
  assert.ok((await waysIn(alice, held)).includes('GET /kb/docs/:id'));
  assert.deepEqual(await waysIn(bob, held), [], 'still a secret document');
});

// ---- The settings page -----------------------------------------------------------------------------------------------

void test('a folder is not bound to a project below one of its documents, also when no ceiling is set; nothing changes', async () => {
  const sourceId = await source();
  const unit = await project('internal', boss);
  const fixed = new Set<string>();
  for (const state of [{}, { archived: true }, { trashed: true }]) {
    const where = await space(sourceId);
    const above = await doc(where, 'confidential', state);
    const answer = await save(alice, where, { kind: 'unit', unit_id: unit });
    assert.equal(answer.status, 409, answer.text);
    assert.ok(!answer.text.includes(above.title) && !answer.text.includes(where.folder));
    fixed.add((JSON.parse(answer.text) as { error: { message: string } }).error.message);
    assert.deepEqual(await spaceRow(where), { kind: 'tenant', unit_id: null, max_level: null });
    assert.equal(await isHeld(above.id), false);
    assert.deepEqual(await heldAudits(above.id), []);
  }
  assert.equal(fixed.size, 1, 'one answer, whatever is in the way');
  const where = await space(sourceId);
  await doc(where, 'internal');
  assert.equal((await save(alice, where, { kind: 'unit', unit_id: unit })).status, 200, 'what fits the project is bound');
});

void test('a folder\'s own lowest level is never above its ceiling, not even when it is set for the first time', async () => {
  const sourceId = await source();
  const unit = await project('internal', boss);
  for (const waiting of [true, false]) {
    const where = await space(sourceId, { waiting });
    assert.equal((await save(alice, where, { kind: 'unit', unit_id: unit, classification: 'confidential' })).status, 409);
    assert.equal((await save(alice, where, { kind: 'tenant', classification: 'confidential', max_level: 'internal' })).status, 409);
    assert.deepEqual(await spaceRow(where), { kind: 'tenant', unit_id: null, max_level: null });
  }
});

void test('raising a ceiling releases what fits now and keeps the rest; what was held before refuses no setting', async () => {
  const where = await space(await source(), { max: 'internal' });
  const [top, middle] = [await doc(where, 'secret'), await doc(where, 'confidential')];
  const held = async () => [await isHeld(top.id), await isHeld(middle.id)];
  assert.deepEqual(await held(), [true, true]);
  const counted = async (max: DataLevel) => {
    const answer = await save(alice, where, { kind: 'tenant', max_level: max });
    assert.equal(answer.status, 200, answer.text);
    await settled(admin, tenantId);
    return (JSON.parse(answer.text) as { held_count: number }).held_count;
  };
  assert.equal(await counted('public'), 2, 'the same documents, held already');
  assert.equal(await counted('confidential'), 1);
  assert.deepEqual(await held(), [true, false]);
  assert.deepEqual(await waysIn(alice, top), []);
  assert.deepEqual(await waysIn(alice, middle), allWays);
  assert.equal(await counted('secret'), 0);
  assert.deepEqual(await waysIn(alice, top), allWays);
});

void test('after a project\'s level goes up, its folder gives the documents back when its settings are saved again', async () => {
  const unit = await project('internal', boss);
  const where = await space(await source(), { unit });
  const above = await doc(where, 'confidential');
  assert.equal(await isHeld(above.id), true);
  await sql`update org_units set data_level = 'confidential' where tenant_id = ${tenantId} and id = ${unit}`.execute(admin);
  assert.equal(await isHeld(above.id), true);
  const saved = await save(alice, where, { kind: 'unit', unit_id: unit });
  assert.equal(saved.status, 200, saved.text);
  await settled(admin, tenantId);
  assert.deepEqual(await waysIn(boss, above), allWays);
});

// ---- Who is told -----------------------------------------------------------------------------------------------------

void test('the core tier is told how many are held, and the path only where they read; the owner of a personal space gets levels', async () => {
  const sourceId = await source();
  const owner = await person('outer');
  const unit = await project('internal', boss);
  const [shared, team, own] = [await space(sourceId, { max: 'internal' }), await space(sourceId, { unit }), await space(sourceId, { owner })];
  const [inShared, inTeam, inOwn] = [await doc(shared, 'secret'), await doc(team, 'confidential'), await doc(own, 'secret')];
  await doc(shared, 'secret', { trashed: true });
  await doc(await space(sourceId, { waiting: true, max: 'internal' }), 'secret');
  const seen = async (who: Person) => {
    const answer = await call(who, '/kb/sources');
    assert.equal(answer.status, 200, answer.text);
    for (const other of [inOwn, ...(who === boss ? [] : [inTeam])]) {
      assert.ok(!answer.text.includes(other.title) && !answer.text.includes(other.id), 'no path, no title, no id');
    }
    const record = (JSON.parse(answer.text) as { items: KbSource[] }).items.find((item) => item.id === sourceId);
    return new Map((record?.held_folders ?? []).map((row) => [row.folder, row]));
  };
  const personal = { folder: own.folder, personal: true, doc_count: 1, levels: [{ data_level: 'secret', doc_count: 1 }], paths: [] };
  const sharedRow = { folder: shared.folder, personal: false, doc_count: 1, levels: [], paths: [inShared.path] };
  for (const [who, paths] of [[boss, [inTeam.path]], [alice, []]] as const) {
    const rows = await seen(who);
    assert.deepEqual(rows.get(own.folder), personal);
    assert.deepEqual(rows.get(shared.folder), sharedRow);
    assert.deepEqual(rows.get(team.folder), { folder: team.folder, personal: false, doc_count: 1, levels: [], paths });
    assert.equal(rows.size, 3, 'nothing about the folder that waits');
  }
  assert.equal((await call(bob, '/kb/sources')).status, 403);
  for (const who of [bob, owner]) {
    const rows = await withSession(db, as(who), async (tx) => [(await sql`select * from br_kb_held_counts()`.execute(tx)).rows.length,
      (await sql`select * from br_kb_held_paths()`.execute(tx)).rows.length]);
    assert.deepEqual(rows, [0, 0], 'the database refuses too');
  }
  const ownHeld = async (who: Person) => (JSON.parse((await call(who, '/kb/tree')).text) as { own_held?: unknown }).own_held;
  assert.deepEqual(await ownHeld(owner), [{ data_level: 'secret', doc_count: 1 }]);
  assert.equal(await ownHeld(bob), undefined);
});

// ---- Share to the company --------------------------------------------------------------------------------------------

const share = (who: Person, docId: string, where: { id: string }, more: object = {}) =>
  call(who, '/kb/docs/' + docId + '/share-to-company', { space_id: where.id, data_level: 'internal', ...more }, 'POST');
const docsIn = async (where: Space) => (await sql`select from kb_docs where tenant_id = ${tenantId}
  and space_id = ${where.id}`.execute(admin)).rows.length;

void test('a held original is not shared to the company, and the answer does not tell that it is there', async () => {
  const sourceId = await source();
  const owner = await person('core');
  const [own, company] = [await space(sourceId, { owner }), await space(sourceId)];
  const [top, low] = [await doc(own, 'secret'), await doc(own, 'internal')];
  await setTier(owner, 'inner');
  const refused = await share(owner, top.id, company);
  const missing = await share(owner, 'kbd_kbceil_' + hex().slice(0, 16), company);
  assert.deepEqual([refused.status, missing.status], [404, 404]);
  assert.deepEqual(JSON.parse(refused.text), JSON.parse(missing.text));
  await assert.rejects(withSession(db, as(owner), (tx) =>
    sql`select * from br_kb_share_to_company(${tenantId}, ${top.id}, ${company.id}, 'internal')`.execute(tx)), { code: 'P0002' });
  assert.equal(await docsIn(company), 0);
  assert.equal((await share(owner, low.id, company)).status, 201, 'control: the other one is shared');
});

void test('a held company copy takes no new text from its original', async () => {
  const sourceId = await source();
  const owner = await person('core');
  const [own, company] = [await space(sourceId, { owner }), await space(sourceId, { max: 'internal' })];
  const note = await doc(own, 'internal');
  const first = await share(owner, note.id, company);
  assert.equal(first.status, 201, first.text);
  const copyId = (JSON.parse(first.text) as { copy_id: string }).copy_id;
  await sql`update kb_docs set data_level = 'secret', declared_level = 'secret' where tenant_id = ${tenantId} and id = ${copyId}`.execute(admin);
  assert.equal(await isHeld(copyId), true);
  // The ceiling alone would take the copy again, but nobody has saved the folder: it is still held.
  await sql`update kb_spaces set max_level = null where tenant_id = ${tenantId} and id = ${company.id}`.execute(admin);
  await sql`update kb_docs set body = '新的內文' where tenant_id = ${tenantId} and id = ${note.id}`.execute(admin);
  const copy = async () => (await sql<{ body: string; rev: number }>`select body, rev from kb_docs
    where tenant_id = ${tenantId} and id = ${copyId}`.execute(admin)).rows[0];
  const unchanged = await copy();
  await settled(admin, tenantId);
  const again = await share(owner, note.id, company);
  assert.equal(again.status, 403, again.text);
  assert.ok(!again.text.includes(copyId) && !again.text.includes(note.title));
  assert.deepEqual(await copy(), unchanged);
  assert.equal(await docsIn(company), 1, 'and no second copy');
});

void test('a held company copy that was changed there is not overwritten by a forced share, and nothing is told about it', async () => {
  const sourceId = await source();
  const owner = await person('core');
  const [own, company] = [await space(sourceId, { owner }), await space(sourceId)];
  const [note, other] = [await doc(own, 'internal'), await doc(own, 'internal')];
  const copies: string[] = [];
  for (const original of [note, other]) {
    const first = await share(owner, original.id, company);
    assert.equal(first.status, 201, first.text);
    copies.push((JSON.parse(first.text) as { copy_id: string }).copy_id);
  }
  for (const id of copies) {
    await sql`update kb_docs set body = '公司那份改過', rev = 2 where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
    await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
      select tenant_id, id, rev, path, title, body, 'edit', ${boss.id}, now() from kb_docs
      where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  }
  // Held under a lower ceiling, which was then raised without a save of the folder; the other copy was never marked.
  await sql`update kb_spaces set max_level = 'public' where tenant_id = ${tenantId} and id = ${company.id}`.execute(admin);
  await sql`update kb_docs set held = true where tenant_id = ${tenantId} and id = ${copies[0]}`.execute(admin);
  await sql`update kb_spaces set max_level = null where tenant_id = ${tenantId} and id = ${company.id}`.execute(admin);
  assert.deepEqual([await isHeld(copies[0]), await isHeld(copies[1])], [true, false]);
  await settled(admin, tenantId);
  const copy = async () => (await sql<{ title: string; body: string; rev: number; data_level: string }>`
    select title, body, rev, data_level from kb_docs where tenant_id = ${tenantId} and id = ${copies[0]}`.execute(admin)).rows[0];
  const unchanged = await copy();
  const nowhere = await share(owner, note.id, { id: 'ksp_' + hex().slice(0, 24) });
  assert.equal(nowhere.status, 403, nowhere.text);
  for (const more of [{}, { expected_revision: 1 }, { expected_revision: 2, force: true }]) {
    const answer = await share(owner, note.id, company, more);
    assert.equal(answer.status, 403, answer.text);
    assert.deepEqual(JSON.parse(answer.text), JSON.parse(nowhere.text), 'the answer for a folder that is not there');
  }
  assert.deepEqual(await copy(), unchanged);
  assert.equal((await share(owner, other.id, company)).status, 409, 'control: the other one tells that it was changed');
  assert.equal((await share(owner, other.id, company, { expected_revision: 2, force: true })).status, 200, 'control: and force writes it');
});

// The status alone: s5b2-01-share-company.integration.ts, '(098): a share stays within the ceiling of the space'.
void test('a share above the ceiling of the folder it goes to leaves no copy there, and gets the fixed answer', async () => {
  const sourceId = await source();
  const owner = await person('core');
  const [own, company] = [await space(sourceId, { owner }), await space(sourceId, { max: 'internal' })];
  const note = await doc(own, 'internal');
  const nowhere = await share(owner, note.id, { id: 'ksp_' + hex().slice(0, 24) }, { data_level: 'confidential' });
  const above = await share(owner, note.id, company, { data_level: 'confidential' });
  assert.deepEqual([above.status, nowhere.status], [403, 403], above.text);
  assert.deepEqual(JSON.parse(above.text), JSON.parse(nowhere.text));
  await assert.rejects(withSession(db, as(owner), (tx) => sql`select * from br_kb_share_to_company(${tenantId}, ${note.id},
    ${company.id}, 'confidential', null::int, true)`.execute(tx)), { code: '42501' });
  assert.equal(await docsIn(company), 0, 'not even a held copy');
  const within = await share(owner, note.id, company);
  assert.equal(within.status, 201, 'control: the ceiling itself is fine');
  assert.equal(await isHeld((JSON.parse(within.text) as { copy_id: string }).copy_id), false, 'and what was shared is there to read');
});

// ---- The functions themselves ----------------------------------------------------------------------------------------

void test('the database has one function that shares to the company, the one that asks for the expected version', async () => {
  const rows = (await sql<{ takes: string }>`select oidvectortypes(p.proargtypes) as takes from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = 'br_kb_share_to_company' order by 1`.execute(admin)).rows;
  assert.deepEqual(rows.map((row) => row.takes), ['text, text, text, text, integer, boolean'],
    'an older one beside it would share without asking whether the copy was changed');
});

// Who may run each function this migration makes or replaces, its owner aside. [] = only other functions and triggers.
const mayRun: Record<string, string[]> = {
  br_kb_space_level_limit: [], br_kb_space_ceiling: ['brain_ripple_app'], br_kb_above_limit: [],
  br_kb_docs_hold: [], br_kb_docs_held_changed: [], br_kb_recheck_space: [], br_kb_owner_tier_changed: [],
  br_kb_recheck_held: ['brain_ripple_knowledge'], br_kb_lock_owner_tier: ['brain_ripple_knowledge'],
  br_kb_freeze_departed_personal_spaces: [], br_kb_unfreeze_returned_personal_spaces: [],
  br_kb_can_read: ['brain_ripple_app', 'brain_ripple_knowledge'], br_kb_user_can_read: [], br_authz_kb_doc: ['brain_ripple_sync'],
  br_kb_share_to_company: ['brain_ripple_app'], br_departed_export: ['brain_ripple_app'], br_departed_export_held: ['brain_ripple_app'],
  br_kb_held_counts: ['brain_ripple_app'], br_kb_held_paths: ['brain_ripple_app'], br_kb_own_held: ['brain_ripple_app'],
  br_kb_newly_held: ['brain_ripple_app'],
};

void test('each function of the migration may be run by the roles that need it, and never by everyone', async () => {
  const migration = readFileSync(new URL('../migrations/166-kb-level-ceiling.sql', import.meta.url), 'utf8');
  const made = [...migration.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION (\w+)\(/gm)].map(([, name]) => name);
  assert.deepEqual(made.toSorted(), Object.keys(mayRun).toSorted(), 'every function of the migration is on the list above');
  const rows = (await sql<{ name: string; roles: string[] }>`select p.proname as name,
      array(select case when acl.grantee = 0 then 'PUBLIC' else acl.grantee::regrole::text end
        from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        where acl.privilege_type = 'EXECUTE' and acl.grantee <> p.proowner order by 1) as roles
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any(${made}::text[])`.execute(admin)).rows;
  assert.equal(rows.length, made.length, 'each of them is there once');
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.name, row.roles])), mayRun);
});

// ---- The upgrade -----------------------------------------------------------------------------------------------------

void test('the upgrade holds what is above a ceiling already, without its vectors and relations, and leaves who left alone', async () => {
  const owner = await person('core');
  const sourceId = await source();
  const [own, shared] = [await space(sourceId, { owner }), await space(sourceId)];
  const [kept, above, fits] = [await doc(own, 'secret'), await doc(shared, 'secret'), await doc(shared, 'internal')];
  const ids = [kept.id, above.id, fits.id];
  for (const id of ids) {
    await sql`insert into kb_chunks (tenant_id, doc_id, ord, text, content_sha256, model, embedding)
      values (${tenantId}, ${id}, 0, '片段', ${'b'.repeat(64)}, 'fake@1', ${JSON.stringify(Array.from({ length: 384 }, () => 0.1))}::vector)`.execute(admin);
  }
  await remove(owner);
  const migration = readFileSync(new URL('../migrations/166-kb-level-ceiling.sql', import.meta.url), 'utf8');
  const steps = [/^UPDATE kb_docs[\s\S]*?;$/m, /^DELETE FROM kb_chunks[\s\S]*?;$/m, /^INSERT INTO authz_sync[\s\S]*?;$/m]
    .map((step) => step.exec(migration)?.[0]);
  await assert.rejects(admin.transaction().execute(async (tx) => {
    // The state before the upgrade: no trigger has marked anything.
    await sql`set local session_replication_role = replica`.execute(tx);
    await sql`update kb_spaces set max_level = 'confidential' where tenant_id = ${tenantId} and id = ${shared.id}`.execute(tx);
    for (const step of steps) {
      assert.ok(step, 'migration 166 marks, clears and sends again');
      await sql.raw(step).execute(tx);
    }
    const rows = (await sql<{ id: string; held: boolean; chunks: number; pending: boolean }>`select d.id, d.held,
        (select count(*)::int from kb_chunks c where c.tenant_id = d.tenant_id and c.doc_id = d.id) as chunks,
        exists (select from authz_sync a where a.tenant_id = d.tenant_id and a.object_type = 'kb_doc' and a.object_id = d.id
          and a.synced_version < a.version) as pending
      from kb_docs d where d.tenant_id = ${tenantId} and d.id = any(${ids}::text[])`.execute(tx)).rows;
    const stateOf = (id: string) => { const row = rows.find((item) => item.id === id); return [row?.held, row?.chunks, row?.pending]; };
    assert.deepEqual(stateOf(above.id), [true, 0, true]);
    assert.deepEqual(stateOf(fits.id), [false, 1, false]);
    assert.deepEqual(stateOf(kept.id), [false, 1, false], 'the export of someone who left stays as it was');
    throw new Error('rolled back on purpose');
  }), /rolled back on purpose/);
});

void test('for those who left before it, migration 181 gives only what was and is public, and counts the rest of that day', async () => {
  const owner = await person('core');
  const sourceId = await source();
  const [own, shared] = [await space(sourceId, { owner }), await space(sourceId)];
  const names = ['given', 'nowInternal', 'versionInternal', 'versionElsewhere', 'onlyLaterVersions', 'cameLater', 'heldAlready',
    'heldAndInternal', 'notTheirs'] as const;
  const docs = {} as Record<(typeof names)[number], Doc>;
  for (const name of names) docs[name] = await doc(name === 'notTheirs' ? shared : own, 'public');
  for (const { id } of [docs.given, docs.nowInternal]) {
    await sql`insert into kb_chunks (tenant_id, doc_id, ord, text, content_sha256, model, embedding)
      values (${tenantId}, ${id}, 0, '片段', ${'b'.repeat(64)}, 'fake@1', ${JSON.stringify(Array.from({ length: 384 }, () => 0.1))}::vector)`.execute(admin);
  }
  await remove(owner);
  const migration = readFileSync(new URL('../migrations/181-kb-departed-export-version.sql', import.meta.url), 'utf8');
  const step = /^ALTER TABLE kb_docs DISABLE TRIGGER[\s\S]*?^ALTER TABLE kb_docs ENABLE TRIGGER \w+;$/m.exec(migration)?.[0];
  assert.ok(step, 'migration 181 marks those who left already');
  // It alters the table, so no retry in the background writes to it meanwhile.
  await assert.rejects(sync.withRetryPaused(() => admin.transaction().execute(async (tx) => {
    const ids = names.map((name) => docs[name].id);
    const later = sql`now() + interval '1 day'`;
    // The state before the upgrade, and what happened to each document, without the triggers of today.
    await sql`set local session_replication_role = replica`.execute(tx);
    await sql`update kb_docs set departed_rev = null where tenant_id = ${tenantId} and id = any(${ids}::text[])`.execute(tx);
    await sql`update kb_docs set data_level = 'internal' where tenant_id = ${tenantId}
      and id in (${docs.nowInternal.id}, ${docs.heldAndInternal.id})`.execute(tx);
    await sql`update kb_docs set held = true, held_since = '2026-01-01' where tenant_id = ${tenantId}
      and id in (${docs.heldAlready.id}, ${docs.heldAndInternal.id})`.execute(tx);
    await sql`update kb_docs set created_at = ${later} where tenant_id = ${tenantId} and id = ${docs.cameLater.id}`.execute(tx);
    await sql`update kb_revisions set declared_level = 'internal' where tenant_id = ${tenantId}
      and doc_id = ${docs.versionInternal.id} and rev = 2`.execute(tx);
    await sql`update kb_revisions set space_id = ${shared.id} where tenant_id = ${tenantId}
      and doc_id = ${docs.versionElsewhere.id} and rev = 2`.execute(tx);
    await sql`update kb_revisions set created_at = ${later} where tenant_id = ${tenantId}
      and doc_id in (${docs.onlyLaterVersions.id}, ${docs.cameLater.id})`.execute(tx);
    await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit, declared_level, space_id, created_at)
      select tenant_id, doc_id, 3, path, title, '後來的內文', origin, authored_at, commit, declared_level, space_id, ${later} from kb_revisions
      where tenant_id = ${tenantId} and doc_id = ${docs.given.id} and rev = 2`.execute(tx);
    await sql`set local session_replication_role = origin`.execute(tx);
    await sql.raw(step).execute(tx);

    const rows = (await sql<{ id: string; departed_rev: number | null; held: boolean; since: 'before' | 'now' | null; chunks: number }>`
      select d.id, d.departed_rev, d.held, case when d.held_since = now() then 'now' when d.held_since is not null then 'before' end as since,
        (select count(*)::int from kb_chunks c where c.tenant_id = d.tenant_id and c.doc_id = d.id) as chunks
      from kb_docs d where d.tenant_id = ${tenantId} and d.id = any(${ids}::text[])`.execute(tx)).rows;
    assert.deepEqual(Object.fromEntries(names.map((name) => {
      const row = rows.find((item) => item.id === docs[name].id);
      return [name, [row?.departed_rev, row?.held, row?.since]];
    })), {
      given: [2, false, null], nowInternal: [2, true, 'now'], versionInternal: [2, true, 'now'], versionElsewhere: [2, true, 'now'],
      onlyLaterVersions: [1, true, 'now'], cameLater: [null, false, null], heldAlready: [2, true, 'before'],
      heldAndInternal: [2, true, 'before'], notTheirs: [null, false, null],
    });
    const chunks = (name: 'given' | 'nowInternal') => rows.find((item) => item.id === docs[name].id)?.chunks;
    assert.deepEqual([chunks('given'), chunks('nowInternal')], [1, 0], 'a held document has no vectors');
    throw new Error('rolled back on purpose');
  })), /rolled back on purpose/);
});

// ---- What reads past the rules ---------------------------------------------------------------------------------------

// The sync writer's role sees every row, held ones too. Each place that takes that role is on this list by hand, once per
// transaction it opens. (Functions with their owner's rights: kb-folder-setup-lock.integration.ts.)
const writerTransactions = [
  'kb-vectors.ts indexDoc', 'kb-vectors.ts indexDoc', 'kb-vectors.ts indexDoc', 'kb-vectors.ts reindex', 'kb-vectors.ts reindex',
  'kb-vectors.ts search', 'kb-vectors.ts start',
  'kb.ts applyChanges', 'kb.ts claim', 'kb.ts complete', 'kb.ts createSource', 'kb.ts queueReleased', 'kb.ts queueReleased',
  'kb.ts refreshSourceStatus', 'kb.ts relinkDoc', 'kb.ts resolveFileKeys', 'kb.ts sweepTenant', 'kb.ts triggerSync',
  'kb.ts updateSource', 'kb.ts updateSpace',
];

void test('every place that reads the knowledge tables as the sync writer is known', () => {
  const folder = new URL('../src/', import.meta.url);
  const found: string[] = [];
  for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'))) {
    let inside = '';
    for (const line of readFileSync(new URL(file, folder), 'utf8').split('\n')) {
      const header = /^(?:export )?(?:async )?function (\w+)|^ {2}(?:(?:private|static|override) )*(?:async )?(\w+)(?:<[^>]*>)?\(/.exec(line);
      inside = header?.slice(1).find(Boolean) ?? inside;
      if (/\bwithKbSync(?:<[^>]*>)?\(/.test(line) && inside !== 'withKbSync') found.push(file + ' ' + inside);
    }
  }
  assert.deepEqual(found.sort(), [...writerTransactions].sort(), '確認這裡讀到超過上限、被扣住的文件時不會把內容、路徑或向量交出去，再加進名單。');
});

// ---- At the same time ------------------------------------------------------------------------------------------------

interface Running<T> { done: boolean; result: Promise<T> }
function started<T>(result: Promise<T>): Running<T> {
  const running = { done: false, result };
  const end = () => { running.done = true; };
  result.then(end, end);
  return running;
}
/** The connection that waits for a lock of `pid`; null when `running` ends without waiting for it. */
async function waiterOf(pid: number, running: Running<unknown>) {
  for (const end = Date.now() + 15_000; Date.now() < end;) {
    const waiter = (await sql<{ pid: number }>`select pid from pg_stat_activity where datname = current_database()
      and ${pid}::int = any(pg_blocking_pids(pid)) order by pid limit 1`.execute(admin)).rows.at(0);
    if (waiter) return waiter.pid;
    if (running.done) return null;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('neither waited nor ended');
}
/** Runs `changes` and keeps that transaction open for `during`, then commits it. */
const holding = (changes: RawBuilder<unknown>[], during: (pid: number, tx: DbTransaction) => Promise<void>) =>
  sync.withRetryPaused(() => admin.transaction().execute(async (tx) => {
    const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0];
    for (const change of changes) await change.execute(tx);
    await during(pid, tx);
  }));
const demote = (who: Person, tier: Tier) => sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${who.id}`;

void test('a sync that adds a document while its owner is demoted: the demotion waits for the sync and holds it', async () => {
  const owner = await person('core');
  const sourceId = await source('github');
  const [own, shared] = [await space(sourceId, { owner }), await space(sourceId)];
  const [added, stop] = [own.folder + '/同步先.md', shared.folder + '/停在這裡.md'];
  await syncOnce(sourceId, [{ path: stop, text: '一' }]);
  const stopId = (await docAt(sourceId, stop))?.id;
  let syncing: Running<void> | undefined, demoting: Running<unknown> | undefined;
  await holding([sql`select from kb_docs where tenant_id = ${tenantId} and id = ${stopId} for update`], async (pid) => {
    // The sync has written the new document and waits for the other one.
    syncing = started(syncOnce(sourceId, [{ path: added, level: 'secret' }, { path: stop, text: '二' }]));
    const waiting = await waiterOf(pid, syncing);
    assert.ok(waiting, 'the sync stops half way');
    demoting = started(demote(owner, 'outer').execute(admin));
    await waiterOf(waiting, demoting);
  });
  await Promise.all([syncing?.result, demoting?.result]);
  assert.equal((await docAt(sourceId, added))?.held, true);
});

void test('a sync that starts while its owner is being demoted waits, and holds what the new tier does not read', async () => {
  const owner = await person('core');
  const sourceId = await source('github');
  const own = await space(sourceId, { owner });
  const added = own.folder + '/降級先.md';
  let syncing: Running<void> | undefined;
  await holding([demote(owner, 'outer')], async (pid) => {
    syncing = started(syncOnce(sourceId, [{ path: added, level: 'secret' }]));
    await waiterOf(pid, syncing);
  });
  await syncing?.result;
  assert.equal((await docAt(sourceId, added))?.held, true);
});

void test('a sync that starts while a folder\'s ceiling is being lowered waits, and holds what is above the new one', async () => {
  const sourceId = await source('github');
  const shared = await space(sourceId);
  const added = shared.folder + '/設定先.md';
  let syncing: Running<void> | undefined;
  await holding([sql`update kb_spaces set max_level = 'internal' where tenant_id = ${tenantId} and id = ${shared.id}`], async (pid) => {
    syncing = started(syncOnce(sourceId, [{ path: added, level: 'secret' }]));
    await waiterOf(pid, syncing);
  });
  await syncing?.result;
  assert.equal((await docAt(sourceId, added))?.held, true);
});

void test('a level that is raised while the folder\'s ceiling is being lowered waits, and is measured by the new one', async () => {
  const where = await space(await source());
  const note = await doc(where, 'internal');
  let raising: Running<unknown> | undefined;
  await holding([sql`update kb_spaces set max_level = 'internal' where tenant_id = ${tenantId} and id = ${where.id}`], async (pid) => {
    raising = started(sql`update kb_docs set data_level = 'secret' where tenant_id = ${tenantId} and id = ${note.id}`.execute(admin));
    await waiterOf(pid, raising);
  });
  await raising?.result;
  assert.equal(await isHeld(note.id), true);
});

void test('a ceiling that is lowered while a sync adds a document above it is refused; the document stays readable', async () => {
  const sourceId = await source('github');
  const [shared, other] = [await space(sourceId), await space(sourceId)];
  // The sync stops at a document of another folder, so the setting has only the folder itself to wait for.
  const [added, stop] = [shared.folder + '/同步中.md', other.folder + '/停在這裡.md'];
  await syncOnce(sourceId, [{ path: stop, text: '一' }]);
  const stopId = (await docAt(sourceId, stop))?.id;
  let syncing: Running<void> | undefined, saving: Running<{ status: number; text: string }> | undefined;
  await holding([sql`select from kb_docs where tenant_id = ${tenantId} and id = ${stopId} for update`], async (pid) => {
    syncing = started(syncOnce(sourceId, [{ path: added, level: 'secret' }, { path: stop, text: '二' }]));
    const waiting = await waiterOf(pid, syncing);
    assert.ok(waiting, 'the sync stops half way');
    saving = started(save(alice, shared, { kind: 'tenant', max_level: 'internal' }));
    await waiterOf(waiting, saving);
  });
  await syncing?.result;
  const answer = await saving?.result;
  assert.equal(answer?.status, 409, answer?.text);
  assert.equal((await spaceRow(shared)).max_level, null);
  assert.equal((await docAt(sourceId, added))?.held, false);
});

void test('a sync locks its folders in one order: it and another change of two folders never wait for each other', async () => {
  const sourceId = await source('github');
  const [low, high] = ['ksp_' + hex().slice(0, 24), 'ksp_' + hex().slice(0, 24)].sort();
  const [first, second] = [await space(sourceId, { id: low }), await space(sourceId, { id: high })];
  let syncing: Running<void> | undefined;
  await holding([sql`select from kb_spaces where tenant_id = ${tenantId} and id = ${low} for update`], async (pid, tx) => {
    // The batch names the folder with the higher id first.
    syncing = started(syncOnce(sourceId, [{ path: second.folder + '/甲.md' }, { path: first.folder + '/乙.md' }]));
    assert.ok(await waiterOf(pid, syncing), 'the sync waits for the first folder');
    await sql`select from kb_spaces where tenant_id = ${tenantId} and id = ${high} for update`.execute(tx);
  });
  await syncing?.result;
  assert.ok(await docAt(sourceId, first.folder + '/乙.md'));
});

void test('who leaves while another change has their tier: the folder is locked after the tier, so neither waits for the other', async () => {
  const owner = await person('inner');
  const own = await space(await source(), { owner });
  let leaving: Running<{ status: number; text: string }> | undefined;
  await holding([sql`select from member_tiers where tenant_id = ${tenantId} and user_id = ${owner.id} for share`], async (pid, tx) => {
    leaving = started(call(boss, '/members/' + owner.id, undefined, 'DELETE'));
    assert.ok(await waiterOf(pid, leaving), 'the removal waits for the tier');
    // As a setting that gives a folder to this person does: the tier first, then the folder.
    await sql`select from kb_spaces where tenant_id = ${tenantId} and id = ${own.id} for update`.execute(tx);
  });
  const answer = await leaving?.result;
  assert.equal(answer?.status, 204, answer?.text);
  assert.ok(await frozenAt(own));
});

void test('who leaves while a sync writes to their folder takes what that sync wrote, also the document it adds', async () => {
  const owner = await person('inner');
  const sourceId = await source('github');
  const [own, shared] = [await space(sourceId, { owner }), await space(sourceId)];
  const [changed, added, stop] = [own.folder + '/同步改.md', own.folder + '/同步加.md', shared.folder + '/停在這裡.md'];
  await syncOnce(sourceId, [{ path: changed, text: '一' }, { path: stop, text: '一' }]);
  const stopId = (await found(sourceId, stop)).id;
  let syncing: Running<void> | undefined, leaving: Running<{ status: number; text: string }> | undefined;
  await holding([sql`select from kb_docs where tenant_id = ${tenantId} and id = ${stopId} for update`], async (pid) => {
    syncing = started(syncOnce(sourceId, [{ path: changed, text: '二' }, { path: added, text: '二' }, { path: stop, text: '二' }]));
    const waiting = await waiterOf(pid, syncing);
    assert.ok(waiting, 'the sync stops half way');
    leaving = started(call(boss, '/members/' + owner.id, undefined, 'DELETE'));
    assert.ok(await waiterOf(waiting, leaving), 'the removal waits for the sync');
  });
  await syncing?.result;
  const answer = await leaving?.result;
  assert.equal(answer?.status, 204, answer?.text);
  const [first, second] = [await docAt(sourceId, changed), await docAt(sourceId, added)];
  assert.ok(first && second);
  assert.ok(first.body.includes('二'));
  assert.deepEqual(await exportedTexts(owner), { [changed]: first.body, [added]: second.body });
});

void test('a sync that comes while they are leaving waits, and what it writes is not theirs', async () => {
  const owner = await person('inner');
  const sourceId = await source('github');
  const own = await space(sourceId, { owner });
  const [changed, added] = [own.folder + '/離開先改.md', own.folder + '/離開先加.md'];
  await syncOnce(sourceId, [{ path: changed, text: '一' }]);
  const before = await docAt(sourceId, changed);
  let syncing: Running<void> | undefined, leaving: Running<{ status: number; text: string }> | undefined;
  await holding([sql`select from kb_docs where tenant_id = ${tenantId} and id = ${before?.id} for update`], async (pid) => {
    leaving = started(call(boss, '/members/' + owner.id, undefined, 'DELETE'));
    const waiting = await waiterOf(pid, leaving);
    assert.ok(waiting, 'the removal has the folder and waits for the document');
    syncing = started(syncOnce(sourceId, [{ path: changed, text: '二' }, { path: added, text: '二' }]));
    assert.ok(await waiterOf(waiting, syncing), 'the sync waits for the removal');
  });
  const answer = await leaving?.result;
  assert.equal(answer?.status, 204, answer?.text);
  await syncing?.result;
  assert.ok((await docAt(sourceId, changed))?.body.includes('二'), 'control: the workspace has the new text');
  assert.deepEqual(await exportedTexts(owner), { [changed]: before?.body });
  assert.deepEqual(await exported(owner), { paths: [changed], held: 0 });
});

void test('an edit and a departure at the same time: the export has the text of the one that had the document first', async () => {
  const sourceId = await source();
  const edit = (owner: Person, note: Doc) => call(owner, '/kb/docs/' + note.id + '/body', { body: '離開時的編輯', base_rev: 2 });
  const leave = (owner: Person) => call(boss, '/members/' + owner.id, undefined, 'DELETE');
  for (const editFirst of [true, false]) {
    const owner = await person('inner');
    const note = await doc(await space(sourceId, { owner }), 'internal');
    let editing: Running<{ status: number; text: string }> | undefined, leaving: typeof editing;
    await holding([sql`select from kb_docs where tenant_id = ${tenantId} and id = ${note.id} for update`], async (pid) => {
      const first = started(editFirst ? edit(owner, note) : leave(owner));
      const waiting = await waiterOf(pid, first);
      assert.ok(waiting, 'the first one waits for the document');
      const second = started(editFirst ? leave(owner) : edit(owner, note));
      assert.ok(await waiterOf(waiting, second), 'the second one waits for the first');
      [editing, leaving] = editFirst ? [first, second] : [second, first];
    });
    const [edited, left] = [await editing?.result, await leaving?.result];
    assert.equal(left?.status, 204, left?.text);
    if (editFirst) assert.equal(edited?.status, 200, edited?.text);
    assert.equal(await departedRev(note.id), editFirst ? 3 : 2);
    assert.deepEqual(await exportedTexts(owner), { [note.path]: editFirst ? '離開時的編輯' : note.word });
  }
});

void test('who leaves locks their documents in one order: they and another change of two documents never wait for each other', async () => {
  const owner = await person('inner');
  const own = await space(await source(), { owner });
  const [low, high] = [hex(), hex()].map((mark) => 'kbd_kbceil_' + mark.slice(0, 16)).sort();
  // The one with the higher id is stored first, so a lock in the order of the table would take it first.
  for (const id of [high, low]) await doc(own, 'internal', { id });
  let leaving: Running<{ status: number; text: string }> | undefined;
  await holding([sql`select from kb_docs where tenant_id = ${tenantId} and id = ${low} for update`], async (pid, tx) => {
    leaving = started(call(boss, '/members/' + owner.id, undefined, 'DELETE'));
    assert.ok(await waiterOf(pid, leaving), 'the removal waits for the first document');
    await sql`select from kb_docs where tenant_id = ${tenantId} and id = ${high} for update`.execute(tx);
  });
  const answer = await leaving?.result;
  assert.equal(answer?.status, 204, answer?.text);
  assert.deepEqual([await departedRev(low), await departedRev(high)], [2, 2]);
});

void test('who comes back while another change has their tier: the folder is locked after the tier, so neither waits for the other', async () => {
  const owner = await person('core');
  const own = await space(await source(), { owner });
  const [top, low] = [await doc(own, 'secret'), await doc(own, 'internal')];
  // An invitation writes the tier row in its own transaction, so no other one can have it. This is a departure whose
  // member row and tier are there already.
  await sql`insert into member_departures (tenant_id, user_id, left_at) values (${tenantId}, ${owner.id}, now())`.execute(admin);
  assert.ok(await frozenAt(own));
  let returning: Running<void> | undefined;
  await holding([sql`select from member_tiers where tenant_id = ${tenantId} and user_id = ${owner.id} for share`], async (pid, tx) => {
    returning = started(admin.transaction().execute(async (other) => {
      await sql`delete from member_departures where tenant_id = ${tenantId} and user_id = ${owner.id}`.execute(other);
      await demote(owner, 'outer').execute(other);
    }));
    assert.ok(await waiterOf(pid, returning), 'the return waits for the tier');
    await sql`select from kb_spaces where tenant_id = ${tenantId} and id = ${own.id} for update`.execute(tx);
  });
  await returning?.result;
  assert.equal(await frozenAt(own), null);
  assert.deepEqual([await isHeld(top.id), await isHeld(low.id)], [true, false]);
});

void test('a folder given to a person who is demoted meanwhile holds what the new tier does not read, whichever is first', async () => {
  const sourceId = await source();
  const given = async () => {
    const [owner, where] = [await person('core'), await space(sourceId, { waiting: true })];
    const note = await doc(where, 'secret');
    return { owner, where, note, give: () => save(alice, where, { kind: 'personal', owner_id: owner.id }) };
  };
  // The setting first: it has marked the folder and waits to write its audit row when the demotion comes.
  const one = await given();
  let saving: Running<{ status: number; text: string }> | undefined, demoting: Running<unknown> | undefined;
  await holding([sql`select pg_advisory_xact_lock(hashtextextended(${'brain_ripple.audit:' + tenantId}, 0))`], async (pid) => {
    saving = started(one.give());
    const waiting = await waiterOf(pid, saving);
    assert.ok(waiting, 'the setting stops before its audit row');
    demoting = started(demote(one.owner, 'outer').execute(admin));
    await waiterOf(waiting, demoting);
  });
  await demoting?.result;
  const answer = await saving?.result;
  assert.equal(answer?.status, 200, answer?.text);
  assert.equal(await isHeld(one.note.id), true, 'the setting first');

  const two = await given();
  await holding([demote(two.owner, 'outer')], async (pid) => {
    saving = started(two.give());
    await waiterOf(pid, saving);
  });
  const second = await saving?.result;
  assert.equal(second?.status, 200, second?.text);
  assert.equal((JSON.parse(second.text) as { held_count?: number }).held_count, 1);
  assert.equal(await isHeld(two.note.id), true, 'the demotion first');
  assert.deepEqual(await heldAudits(two.note.id), [{ actor_id: alice.id, metadata: { space_id: two.where.id, data_level: 'secret' } }]);
});
