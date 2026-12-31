import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { kbSpaceTuples } from '@brain-ripple/authz';
import { kbSpaceList } from '@brain-ripple/contracts/kb';
import type { Tier } from '@brain-ripple/contracts/members';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { AuthzUnavailable } from '../src/authz.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { ApiError } from '../src/http.ts';
import { KbService, withKb } from '../src/kb.ts';
import { asApp } from '../src/kb.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { TestAuthzSync } from './fga-test.ts';
import { fakeSourceEmailKey, openSpaces, previewingMemoryAuthz, saveSpace, setUpFolder } from './kb-space-fixture.ts';
import { patientFga, pushed, trouble } from './patient-fga.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;

const sync = new TestAuthzSync(db, fgaUrl
  ? patientFga({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN })
  : previewingMemoryAuthz(), (message) => { trouble.note(message); });

const run = randomUUID().slice(0, 8);
const tenantId = 'tnt_kblock_' + run;
const sourceId = 'kbs_kblock_' + run;
const people = {
  boss: { id: 'usr_kblock_boss_' + run, name: '陳管理', tier: 'core' },
  alice: { id: 'usr_kblock_alice_' + run, name: '林核心', tier: 'core' },
  bob: { id: 'usr_kblock_bob_' + run, name: '張內圈', tier: 'inner' },
  carol: { id: 'usr_kblock_carol_' + run, name: '李分享', tier: 'outer' },
  ming: { id: 'usr_kblock_ming_' + run, name: '王小明', tier: 'inner' },
} as const satisfies Record<string, { id: string; name: string; tier: Tier }>;
type Who = keyof typeof people;
const everyone = Object.keys(people) as Who[];

const kb = new KbService(db, sync, () => undefined);
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  return Promise.resolve(Object.values(people).some((person) => person.id === userId) ? { tenantId, userId } : null);
}, audit, { authzSync: sync, kb, bridgeTokenPepper: 'test-pepper-' + run, sourceEmailHmacKey: fakeSourceEmailKey,
  rateLimits: { importPreview: slidingWindowLimiter(1000, 1000) },
  orchestrator: new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined }) });

async function call(who: Who, path: string, body?: object, method = body ? 'PUT' : 'GET') {
  const response = await app.request('/api' + path, {
    method, headers: { cookie: people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, text: await response.text() };
}
const as = (who: Who) => ({ tenantId, userId: people[who].id });

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Folder lock fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Folder lock fixture', ${tenantId}, now())`.execute(tx);
    for (const person of Object.values(people)) {
      await tx.insertInto('user').values({ id: person.id, name: person.name, email: person.id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: person.id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${person.tier} where tenant_id = ${tenantId} and user_id = ${person.id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${person.id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${person.id})`.execute(tx);
    }
    // The first core member is the admin (049): boss.
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
        canonical, imported_at, imported_commit)
      values (${sourceId}, ${tenantId}, 'FAKE', 'example/fake', 'main', ${people.boss.id}, 60, ${people.boss.id},
        'postgres', now(), ${'a'.repeat(40)})`.execute(tx);
  });
  await push([{ type: 'tenant', id: tenantId }]);
});
after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function push(objects: Parameters<typeof sync.flush>[1] & object) {
  assert.equal(await pushed(sync, tenantId, objects), true);
}

interface Folder { folder: string; spaceId: string; docId: string; title: string; word: string }
/** A folder as the sync leaves it (tenant-wide, secret) with one document (public, shared with Carol), its version, a
 *  link, a vector and a subfolder. `waiting` false: the same folder after a core member has set it. */
async function folderWith(folder: string, waiting = true): Promise<Folder> {
  const hex = randomUUID().replaceAll('-', '');
  const made = { folder, spaceId: 'ksp_' + hex.slice(0, 24), docId: 'kbd_kblock_' + hex.slice(0, 16), title: '標題' + hex.slice(0, 8), word: '暗號' + hex.slice(8, 16) };
  const path = folder + '/' + made.title + '.md';
  const level = waiting ? 'secret' : 'public';
  const commit = 'a'.repeat(40);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
      values (${made.spaceId}, ${tenantId}, ${sourceId}, ${folder}, 'tenant', ${waiting ? 'secret' : null}, true)`.execute(tx);
    if (!waiting) await openSpaces(tx, tenantId, [made.spaceId]);
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev,
        links_rev)
      values (${made.docId}, ${tenantId}, ${sourceId}, ${made.spaceId}, ${path}, ${made.title}, ${made.word}, 'public', ${level},
        ${commit}, 1, 1)`.execute(tx);
    await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
      values (${tenantId}, ${made.docId}, 1, ${path}, ${made.title}, ${made.word}, 'sync', now(), ${commit})`.execute(tx);
    await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key)
      values (${tenantId}, ${made.docId}, 0, '[[別頁]]', '別頁', '別頁')`.execute(tx);
    await sql`insert into kb_chunks (tenant_id, doc_id, ord, text, content_sha256, model, embedding)
      values (${tenantId}, ${made.docId}, 0, ${made.word}, ${'b'.repeat(64)}, 'fake@1', ${JSON.stringify(Array.from({ length: 384 }, () => 0.1))}::vector)`.execute(tx);
    await sql`insert into kb_folders (id, tenant_id, source_id, space_id, path)
      values (${'kbf_' + hex.slice(0, 24)}, ${tenantId}, ${sourceId}, ${made.spaceId}, ${folder + '/' + made.title})`.execute(tx);
    await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
      values (${tenantId}, ${made.docId}, 'user', ${people.carol.id})`.execute(tx);
  });
  await push([{ type: 'kb_space', id: made.spaceId }, { type: 'kb_doc', id: made.docId }]);
  return made;
}
/** Saves a setting; the first one of a waiting folder is previewed, confirmed and applied. */
const setup = (who: Who, target: Folder, setting: object) => saveSpace(async (path, body, method) => {
  const answer = await call(who, path, body, method);
  return { ...answer, json: JSON.parse(answer.text) as unknown };
}, sourceId, { ...setting, folder: target.folder });

/** Every way to the document that answers `who`, by name; [] = it is not there for them at all. */
async function waysIn(who: Who, target: Folder) {
  const ways: string[] = [];
  const doc = '/kb/docs/' + target.docId;
  for (const path of [doc, doc + '/revisions', doc + '/revisions/1']) {
    const answer = await call(who, path);
    assert.ok([200, 404].includes(answer.status), path + ' ' + answer.text);
    if (answer.status === 200) ways.push('GET ' + path.replace(target.docId, ':id'));
  }
  const found = await call(who, '/kb/search?q=' + encodeURIComponent(target.word));
  if (found.text.includes(target.docId)) ways.push('search');
  if ((await call(who, '/kb/tree')).text.includes(target.title)) ways.push('tree');
  const rows = async (name: string, inRole: typeof withSession, query: ReturnType<typeof sql>) => {
    if ((await inRole(db, as(who), (tx) => query.execute(tx))).rows.length > 0) ways.push(name);
  };
  await rows('kb_docs as the app', withSession, sql`select from kb_docs where id = ${target.docId}`);
  await rows('kb_revisions as the app', withSession, sql`select from kb_revisions where doc_id = ${target.docId}`);
  await rows('kb_docs', withKb, sql`select from kb_docs where id = ${target.docId}`);
  await rows('kb_revisions', withKb, sql`select from kb_revisions where doc_id = ${target.docId}`);
  await rows('kb_links', withKb, sql`select from kb_links where from_doc_id = ${target.docId}`);
  await rows('kb_chunks', withKb, sql`select from kb_chunks where doc_id = ${target.docId}`);
  await rows('kb_folders', withKb, sql`select from kb_folders where space_id = ${target.spaceId}`);
  const mentioned = await admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
    return (await sql<{ ok: boolean }>`select br_kb_user_can_read(${tenantId}, ${target.docId}, ${people[who].id}) as ok`.execute(tx)).rows[0].ok;
  });
  if (mentioned) ways.push('@ mention');
  if (await sync.authz.canReadKbDoc(tenantId, people[who].id, target.docId)) ways.push('OpenFGA');
  return ways;
}
const apiWays = ['GET /kb/docs/:id', 'GET /kb/docs/:id/revisions', 'GET /kb/docs/:id/revisions/1', 'search', 'tree'];
const permissionChecks = ['kb_docs as the app', 'kb_revisions as the app', 'kb_docs', 'kb_revisions', 'kb_links', 'kb_chunks', 'kb_folders',
  '@ mention', 'OpenFGA'];
const allWays = [...apiWays, ...permissionChecks];

const spaceRow = async (target: Folder) => (await sql<{ kind: string; owner_id: string | null; awaiting_setup: boolean }>`
  select kind, owner_id, awaiting_setup from kb_spaces where tenant_id = ${tenantId} and id = ${target.spaceId}`.execute(admin)).rows[0];
/** What was recorded about the folder's setting. A first setting also names the preview it was applied from, others none. */
const auditsOf = async (target: Folder) => (await sql<{ metadata: Record<string, unknown> }>`select metadata from audit_records
  where tenant_id = ${tenantId} and action = 'kb.space_updated' and object_id = ${target.spaceId} order by seq`.execute(admin)).rows
  .map(({ metadata: { preview_id: preview, ...setting } }) => {
    assert.equal(typeof preview, setting.first_setup === true ? 'string' : 'undefined');
    return setting;
  });
/** Who got a staff notice that names the folder, sorted. */
const told = async (target: Folder) => {
  const owners = (await sql<{ owner_id: string }>`select owner_id from staff_messages where tenant_id = ${tenantId}
    and strpos(body, ${'「' + target.folder + '」'}) > 0`.execute(admin)).rows.map((row) => row.owner_id);
  return everyone.filter((who) => owners.includes(people[who].id)).sort();
};

void test('a waiting folder is there for nobody, by any way in; once set it opens as it was set', async () => {
  const open = await folderWith('已設定-' + run, false);
  for (const who of everyone) assert.deepEqual(await waysIn(who, open), allWays, 'the check itself finds every way: ' + who);

  const locked = await folderWith('新資料夾-' + run);
  for (const who of everyone) assert.deepEqual(await waysIn(who, locked), [], who);

  const set = await setup('alice', locked, { kind: 'tenant' });
  assert.equal(set.status, 200, set.text);
  for (const who of everyone) assert.deepEqual(await waysIn(who, locked), allWays, who);
  assert.deepEqual(await auditsOf(locked), [{ kind: 'tenant', classification: null, first_setup: true, looks_personal: false }]);
  assert.deepEqual(await told(locked), ['boss'], 'the other core members, not the one who did it');

  // A folder that is already set says nothing about a first setting, and tells nobody again.
  assert.equal((await setup('alice', locked, { kind: 'tenant', classification: 'secret' })).status, 200);
  assert.deepEqual((await auditsOf(locked)).at(1), { kind: 'tenant', classification: 'secret' });
  assert.deepEqual(await told(locked), ['boss']);
});

void test('set as a personal space it opens for its owner only; the core tier never saw it', async () => {
  const notes = await folderWith('王小明的筆記-' + run);
  for (const who of everyone) assert.deepEqual(await waysIn(who, notes), [], who);
  const set = await setup('alice', notes, { kind: 'personal', owner_id: people.ming.id, expect_awaiting: true });
  assert.equal(set.status, 200, set.text);
  assert.deepEqual(await waysIn('ming', notes), allWays);
  for (const who of ['boss', 'alice', 'bob'] as const) assert.deepEqual(await waysIn(who, notes), [], who);
  // The share in the document's own header counts again (Carol, outer tier, a public document).
  assert.ok((await waysIn('carol', notes)).includes('GET /kb/docs/:id'));
  assert.deepEqual(await told(notes), ['boss', 'ming']);
  assert.deepEqual(await auditsOf(notes), [{ kind: 'personal', classification: null, first_setup: true, looks_personal: true }]);
});

void test('the core tier sees the name, how many documents and whose it looks like; never a title or a path', async () => {
  const notes = await folderWith('小組 2-王小明-' + run);
  const plain = await folderWith('產品-' + run);
  const answer = await call('alice', '/kb/sources/' + sourceId + '/spaces');
  assert.equal(answer.status, 200);
  for (const target of [notes, plain]) assert.ok(!answer.text.includes(target.title) && !answer.text.includes(target.word));
  const rowOf = (target: Folder) => {
    const row = kbSpaceList.parse(JSON.parse(answer.text)).items.find((item) => item.folder === target.folder);
    return [row?.awaiting_setup, row?.doc_count, row?.looks_personal, row?.suggested_owner_id];
  };
  assert.deepEqual(rowOf(notes), [true, 1, true, people.ming.id]);
  assert.deepEqual(rowOf(plain), [true, 1, false, null]);
  assert.equal((await call('bob', '/kb/sources/' + sourceId + '/spaces')).status, 403);
  const listed = async (who: Who) => (await withSession(db, as(who), (tx) => sql<{ folder: string }>`
    select folder from br_kb_setup_folders(${sourceId})`.execute(tx))).rows.map((row) => row.folder);
  assert.ok((await listed('alice')).includes(plain.folder));
  for (const who of ['bob', 'carol'] as const) assert.deepEqual(await listed(who), [], 'the database refuses too: ' + who);
});

void test('of two who set one folder at the same time one is told; nothing they asked for is kept', async () => {
  const target = await folderWith('搶著設定-' + run);
  const answers = await Promise.all([
    setup('alice', target, { kind: 'tenant', expect_awaiting: true }),
    setup('boss', target, { kind: 'personal', owner_id: people.boss.id, expect_awaiting: true }),
  ]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);
  assert.equal((await spaceRow(target)).kind, answers[0].status === 200 ? 'tenant' : 'personal');
  assert.equal((await auditsOf(target)).length, 1);
});

// Asked of the PUT itself: whoever goes through a preview is already refused there, before the folder is looked at.
void test('a first setting asked for a folder that is set by then is refused; the setting and its record stay', async () => {
  const target = await folderWith('晚到的設定-' + run);
  const first = await setup('alice', target, { kind: 'tenant', classification: 'internal' });
  assert.equal(first.status, 200, first.text);
  const now = async () => ({
    space: (await sql<{ row: unknown }>`select to_jsonb(s) as row from kb_spaces s where s.tenant_id = ${tenantId}
      and s.id = ${target.spaceId}`.execute(admin)).rows,
    doc: (await sql<{ data_level: string }>`select data_level from kb_docs where tenant_id = ${tenantId}
      and id = ${target.docId}`.execute(admin)).rows,
    audits: await auditsOf(target), told: await told(target),
  });
  const set = await now();
  assert.deepEqual([set.doc, set.audits], [[{ data_level: 'internal' }],
    [{ kind: 'tenant', classification: 'internal', first_setup: true, looks_personal: false }]]);

  const put = (more: object) => call('boss', '/kb/sources/' + sourceId + '/spaces',
    { folder: target.folder, kind: 'personal', owner_id: people.boss.id, ...more });
  const late = await put({ expect_awaiting: true });
  assert.equal(late.status, 409, late.text);
  assert.deepEqual(JSON.parse(late.text), { error: { code: 'CONFLICT', message: '這個資料夾剛剛已經有人設定好了，請重新整理再看。', retryable: false } });
  assert.deepEqual(await now(), set);

  // Nothing else refused it: the same change goes through when it does not say the folder is still waiting.
  const meant = await put({});
  assert.equal(meant.status, 200, meant.text);
  assert.deepEqual(await spaceRow(target), { kind: 'personal', owner_id: people.boss.id, awaiting_setup: false });
});

/** Runs `request` while `change` to the members is under way: it is let in with the members as they were, and by the time
 *  it writes the change is committed. */
async function during<T>(change: (tx: DbTransaction) => Promise<unknown>, request: () => Promise<T>) {
  const sent = await admin.transaction().execute(async (tx) => {
    // The lock that every tier change and removal takes (lockMembership).
    await sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);
    await change(tx);
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid;
    const answer = request();
    let waited = false;
    for (let i = 0; i < 250 && !waited; i++) {
      waited = (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.length > 0;
      if (!waited) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { answer, waited };
  });
  return { answer: await sent.answer, waited: sent.waited };
}
const tierOf = (who: Who, to: Tier) => (tx: DbTransaction) =>
  sql`update member_tiers set tier = ${to} where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(tx);
const removal = (who: Who) => async (tx: DbTransaction) => {
  await sql`delete from member_tiers where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(tx);
  await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people[who].id}`.execute(tx);
};
const backToCore = (who: Who) => admin.transaction().execute(async (tx) => {
  await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
    select ${randomUUID()}, ${tenantId}, ${people[who].id}, 'member', now()
    where not exists (select from "member" where "organizationId" = ${tenantId} and "userId" = ${people[who].id})`.execute(tx);
  await tierOf(who, 'core')(tx);
  // Who was removed by the product left a departure too; coming back ends it.
  await sql`delete from member_departures where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(tx);
});
const nothingSet = async (target: Folder, why: string) => {
  assert.deepEqual(await spaceRow(target), { kind: 'tenant', owner_id: null, awaiting_setup: true }, why);
  assert.equal((await sql<{ data_level: string }>`select data_level from kb_docs where tenant_id = ${tenantId}
    and id = ${target.docId}`.execute(admin)).rows[0].data_level, 'secret', why);
  assert.deepEqual([await auditsOf(target), await told(target)], [[], []], why);
};

void test('who is moved to another tier or removed while the request is on its way sets nothing', async () => {
  const changes = { 'moved to the inner tier': tierOf('alice', 'inner'), removed: removal('alice') };
  for (const [name, change] of Object.entries(changes)) {
    const target = await folderWith('途中異動 ' + name + '-' + run);
    try {
      const { answer, waited } = await during(change, () => setup('alice', target, { kind: 'tenant', expect_awaiting: true }));
      assert.equal(answer.status, 403, name + ' ' + answer.text);
      assert.ok(waited, name + ': the request waits for the change');
      await nothingSet(target, name);
    } finally {
      await backToCore('alice');
    }
    // The same request from a core member who stays one goes through.
    const again = await setup('alice', target, { kind: 'tenant', expect_awaiting: true });
    assert.equal(again.status, 200, name + ' ' + again.text);
  }
});

void test('a permission that is being changed is not taken from before the change when the setting is written', async () => {
  const target = await folderWith('權限異動-' + run);
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.withRetryPaused(async () => {
    await sync.markPendingCommitted(tenantId, tenant);
    // Straight to the service: the route asks the same question first.
    await assert.rejects(kb.updateSpace(as('alice'), sourceId, target.folder,
      { kind: 'tenant', channel_id: null, owner_id: null, classification: null }, { record: () => Promise.resolve() }), AuthzUnavailable);
  });
  await nothingSet(target, 'pending');
  assert.equal(await sync.flush(tenantId, [tenant]), true);
});

void test('the setting is written as the person who makes it, not as the sync', async () => {
  const target = await folderWith('誰寫的-' + run);
  const name = 'kblock_writer_' + run;
  await sql.raw(`create function ${name}() returns trigger language plpgsql as $$ begin
      if new.id = '${target.spaceId}' and (br_user() is distinct from '${people.alice.id}' or br_kb_writer()) then
        raise exception 'not written as the person';
      end if;
      return new;
    end $$`).execute(admin);
  try {
    await sql.raw(`create trigger ${name} before update on kb_spaces for each row execute function ${name}()`).execute(admin);
    const set = await setup('alice', target, { kind: 'tenant', classification: 'confidential' });
    assert.equal(set.status, 200, set.text);
  } finally {
    await sql.raw(`drop function ${name}() cascade`).execute(admin);
  }
  assert.equal((await spaceRow(target)).awaiting_setup, false);
  assert.deepEqual(await auditsOf(target), [{ kind: 'tenant', classification: 'confidential', first_setup: true, looks_personal: false }]);
  // What follows from it reaches the documents: the folder's level is the least they have.
  assert.equal((await sql<{ data_level: string }>`select data_level from kb_docs where id = ${target.docId}`.execute(admin)).rows[0].data_level,
    'confidential');
});

/** A source of its own whose one file the Bridge of `bringer` has sent; `finish` is what it sends last. */
async function broughtBy(bringer: Who, trigger: 'import' | 'schedule', askedBy: Who | null) {
  const hex = randomUUID().replaceAll('-', '').slice(0, 16);
  const vault = 'kbs_kbimp_' + hex, bridge = 'brg_kbimp_' + hex, commit = 'd'.repeat(40);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${vault}, ${tenantId}, 'FAKE import', ${'example/fake-import-' + hex}, 'main', ${people[bringer].id}, 60, ${people.boss.id})`.execute(tx);
    await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status, requested_by)
      values (${'kbr_kbimp_' + hex}, ${tenantId}, ${vault}, ${trigger}, 'queued', ${askedBy && people[askedBy].id})`.execute(tx);
  });
  const job = await kb.claim(as(bringer), bridge);
  assert.equal(job?.source_id, vault);
  assert.equal(await kb.applyChanges(as(bringer), bridge, job.run_id, commit,
    [{ op: 'upsert', path: '匯入-' + hex + '/一頁.md', content: '# 一頁\n\n內容\n' }]), 1);
  const state = async () => (await sql<{ status: string; error: string | null; canonical: string; docs: number; spaces: number }>`
    select r.status, r.error_kind as error, s.canonical,
      (select count(*)::int from kb_docs d where d.tenant_id = s.tenant_id and d.source_id = s.id) as docs,
      (select count(*)::int from kb_spaces p where p.tenant_id = s.tenant_id and p.source_id = s.id) as spaces
    from kb_sources s join kb_sync_runs r on r.tenant_id = s.tenant_id and r.source_id = s.id
    where s.tenant_id = ${tenantId} and s.id = ${vault}`.execute(admin)).rows[0];
  return { state, finish: () => kb.complete(as(bringer), bridge, job.run_id, 'succeeded', commit, null),
    giveUp: () => kb.complete(as(bringer), bridge, job.run_id, 'failed', null, 'other') };
}
const notImported = { status: 'failed', error: 'other', canonical: 'github', docs: 0, spaces: 0 };
const imported = { status: 'succeeded', error: null, canonical: 'postgres', docs: 1, spaces: 1 };
const tenantObject = { type: 'tenant', id: tenantId } as const;

void test('an import writes nothing and ends as failed when who brings it or who asked for it is moved or removed on the way', async () => {
  for (const [name, bringer, askedBy] of [['who brings it', 'alice', 'boss'], ['who asked for it', 'boss', 'alice']] as const) {
    for (const [how, change] of [['moved to the inner tier', tierOf('alice', 'inner')], ['removed', removal('alice')]] as const) {
      const brought = await broughtBy(bringer, 'import', askedBy);
      try {
        const { answer, waited } = await during(change, brought.finish);
        assert.equal(answer, true, name + ' ' + how);
        assert.ok(waited, name + ' ' + how + ': the import waits for the change');
        assert.deepEqual(await brought.state(), notImported, name + ' ' + how);
      } finally {
        await backToCore('alice');
        assert.equal(await sync.flush(tenantId, [tenantObject]), true);
      }
    }
  }
  // Moved before the last request: a Bridge that gives up can still say so, and the run does not stay open.
  const stopped = await broughtBy('alice', 'import', 'boss');
  try {
    await admin.transaction().execute(tierOf('alice', 'inner'));
    assert.equal(await stopped.giveUp(), true);
    assert.deepEqual(await stopped.state(), notImported);
  } finally {
    await backToCore('alice');
    assert.equal(await sync.flush(tenantId, [tenantObject]), true);
  }
  // Two who stay core members: the same import goes through.
  const kept = await broughtBy('alice', 'import', 'boss');
  assert.equal(await kept.finish(), true);
  assert.deepEqual(await kept.state(), imported);
});

void test('an import changes nothing while the permission cannot be told, and goes through when sent again', async () => {
  const brought = await broughtBy('alice', 'import', 'alice');
  await sync.withRetryPaused(async () => {
    await sync.markPendingCommitted(tenantId, tenantObject);
    await assert.rejects(brought.finish(), AuthzUnavailable);
  });
  assert.deepEqual(await brought.state(), { status: 'running', error: null, canonical: 'github', docs: 0, spaces: 0 });
  assert.equal(await sync.flush(tenantId, [tenantObject]), true);
  assert.equal(await brought.finish(), true);
  assert.deepEqual(await brought.state(), imported);
});

void test('a scheduled sync from GitHub waits for no member change and asks for no permission, as before', async () => {
  const brought = await broughtBy('alice', 'schedule', null);
  await sync.withRetryPaused(async () => {
    await sync.markPendingCommitted(tenantId, tenantObject);
    await admin.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'waited'>((resolve) => { timer = setTimeout(() => { resolve('waited'); }, 5000); });
      const finished = brought.finish();
      try {
        assert.equal(await Promise.race([finished, late]), true);
      } finally {
        clearTimeout(timer);
      }
    });
  });
  assert.equal(await sync.flush(tenantId, [tenantObject]), true);
  assert.deepEqual(await brought.state(), { ...imported, canonical: 'github' });
});

void test('only the admin opens a folder that looks personal to others, whatever the request says', async () => {
  const target = await folderWith('王小明-' + run);
  for (const setting of [{ kind: 'tenant' }, { kind: 'tenant', expect_awaiting: true }, { kind: 'tenant', expect_awaiting: false },
    // Not to herself, who could read it and then open it to all, and not to a third person.
    { kind: 'personal', owner_id: people.alice.id }, { kind: 'personal', owner_id: people.bob.id }]) {
    assert.equal((await setup('alice', target, setting)).status, 403, JSON.stringify(setting));
  }
  assert.deepEqual(await spaceRow(target), { kind: 'tenant', owner_id: null, awaiting_setup: true });
  assert.deepEqual([await auditsOf(target), await told(target)], [[], []]);
  for (const who of everyone) assert.deepEqual(await waysIn(who, target), [], who);
  assert.equal((await setup('boss', target, { kind: 'tenant' })).status, 200);
  assert.deepEqual(await waysIn('bob', target), allWays);
});

void test('also when a batch does not expect its folder to wait, only the admin opens one that looks personal to others', async () => {
  const setting = { kind: 'tenant' as const, channel_id: null, owner_id: null, classification: 'confidential' as const };
  // Straight to the service in place of the apply: that always expects the folder to wait, so only a direct call can leave it out.
  const save = async (who: Who, target: Folder) => {
    let steps: string[] = [];
    let preview = '';
    const { json: outcome } = await setUpFolder(async (path, body, method) => {
      if (!path.endsWith('/apply')) {
        const { status, text } = await call(who, path, body, method);
        return { status, json: JSON.parse(text) as unknown };
      }
      preview = path.split('/').at(-2) ?? '';
      const { preview_version: version, confirmed } = body as { preview_version: string; confirmed: string[] };
      return { status: 0, json: await kb.saveFolders(as(who), sourceId, async (tx) => {
        await kb.requireCoreNow(tx, as(who));
        const applied = await asApp(tx, () => sql<{ ok: boolean }>`
          select br_kb_apply_import_preview(${preview}, ${version}, ${confirmed}::text[]) as ok`.execute(tx));
        assert.equal(applied.rows[0].ok, true, 'the preview is applied in this transaction');
        steps = ['applied'];
        return { folders: [{ folder: target.folder, setting }], expectAwaiting: false, fromPreview: preview,
          record: () => { steps.push('recorded'); return Promise.resolve(); } };
      }).then((result) => result !== null && typeof result === 'object' && 'saved' in result ? 'saved' : result,
        (error: unknown) => error instanceof ApiError ? error.code : error) };
    }, sourceId, { folder: target.folder, kind: setting.kind, classification: setting.classification });
    return { preview, steps, outcome };
  };
  const rowOf = async (target: Folder) => (await sql`select to_jsonb(s) as row from kb_spaces s
    where s.tenant_id = ${tenantId} and s.id = ${target.spaceId}`.execute(admin)).rows;
  const statusOf = async (preview: string) => (await sql<{ status: string }>`select status from kb_import_previews
    where tenant_id = ${tenantId} and id = ${preview}`.execute(admin)).rows[0].status;

  const target = await folderWith('張內圈的筆記-' + run);
  const before = await rowOf(target);
  const refused = await save('alice', target);
  assert.deepEqual([refused.outcome, refused.steps], ['FORBIDDEN', ['applied']]);
  assert.deepEqual(await rowOf(target), before, 'the folder keeps its setting');
  await nothingSet(target, 'it still waits');
  assert.equal(await statusOf(refused.preview), 'open', 'the preview is not used up');

  // Controls with one thing changed each: a folder that looks like nobody's, then the admin with the same folder.
  for (const [who, folder] of [['alice', await folderWith('產品手冊-' + run)], ['boss', target]] as const) {
    const saved = await save(who, folder);
    assert.deepEqual([saved.outcome, saved.steps], ['saved', ['applied', 'recorded']], who);
    assert.deepEqual([(await spaceRow(folder)).awaiting_setup, await statusOf(saved.preview)], [false, 'applied'], who);
  }
});

void test('a folder that looks like her own, or like nobody in particular, is not hers to set; it is the admin\'s', async () => {
  for (const [name, suggested] of [['林核心的筆記-', people.alice.id], ['日記-', null], ['林核心和王小明-', null]] as const) {
    const target = await folderWith(name + run);
    const listed = await call('alice', '/kb/sources/' + sourceId + '/spaces');
    const row = kbSpaceList.parse(JSON.parse(listed.text)).items.find((item) => item.folder === target.folder);
    assert.deepEqual([row?.looks_personal, row?.suggested_owner_id], [true, suggested], name);
    for (const owner of ['alice', 'ming'] as const) {
      assert.equal((await setup('alice', target, { kind: 'personal', owner_id: people[owner].id })).status, 403, name + owner);
    }
    assert.equal((await spaceRow(target)).awaiting_setup, true);
    assert.deepEqual([await auditsOf(target), await told(target), await waysIn('alice', target)], [[], [], []], name);
    const set = await setup('boss', target, { kind: 'personal', owner_id: people.alice.id });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(await waysIn('alice', target), allWays, name);
  }
});

void test('handing a folder to its owner takes no ceiling; above what they may read it is the admin\'s, who has to say so', async () => {
  const waiting = { kind: 'tenant', owner_id: null, awaiting_setup: true };
  // Ming belongs to the inner tier: confidential is the most they may read.
  for (const [declared, name, above] of [['public', '甲', false], ['confidential', '丙', false], ['secret', '乙', true]] as const) {
    // The name does not say the level: "secret" in a path is on the AI exclusion list, which is not what this is about.
    const target = await folderWith('王小明的等級' + name + '-' + run);
    await sql`update kb_docs set declared_level = ${declared} where tenant_id = ${tenantId} and id = ${target.docId}`.execute(admin);
    const toMing = { kind: 'personal', owner_id: people.ming.id };
    for (const who of ['alice', 'boss'] as const) {
      assert.equal((await setup(who, target, { ...toMing, max_level: 'internal' })).status, 403, who + declared);
    }
    assert.deepEqual([await spaceRow(target), await auditsOf(target), await told(target)], [waiting, [], []], declared);
    if (above) {
      // A core member never, the admin not without saying so. The answer says only that there is something.
      for (const [who, extra] of [['alice', {}], ['alice', { confirm_above_owner: true }], ['boss', {}],
        ['boss', { confirm_above_owner: false }]] as const) {
        const refused = await setup(who, target, { ...toMing, ...extra });
        assert.equal(refused.status, 409, who + JSON.stringify(extra) + ' ' + refused.text);
        assert.deepEqual((JSON.parse(refused.text) as { error: object }).error,
          { code: 'ABOVE_OWNER_LEVEL', message: '裡面有超過對方上限的內容。', retryable: false });
        for (const word of [target.title, target.docId, 'secret', '極機密']) assert.ok(!refused.text.includes(word), word);
        await nothingSet(target, who + JSON.stringify(extra));
        assert.deepEqual(await waysIn('ming', target), [], who);
      }
      const given = await setup('boss', target, { ...toMing, confirm_above_owner: true });
      assert.equal(given.status, 200, given.text);
    } else {
      // null is what it has now, so nothing is asked; without a ceiling the folder goes to its owner.
      assert.equal((await setup('alice', target, { ...toMing, max_level: null })).status, 200, declared);
    }
    assert.deepEqual(await spaceRow(target), { kind: 'personal', owner_id: people.ming.id, awaiting_setup: false }, declared);
    assert.equal((await auditsOf(target)).at(0)?.above_owner_level, above ? true : undefined, declared);
    // It fits their tier, or the admin has confirmed it for them: open to its owner by every way in.
    assert.deepEqual(await waysIn('ming', target), allWays, declared);
  }
  // Who opens a folder to others decides about its documents anyway, and the first setting is still taken: the document
  // above the new ceiling stays closed, and the answer counts it (migration 198).
  const open = await folderWith('公開等級-' + run);
  await sql`update kb_docs set declared_level = 'secret' where tenant_id = ${tenantId} and id = ${open.docId}`.execute(admin);
  const answer = await setup('alice', open, { kind: 'tenant', max_level: 'internal' });
  assert.equal(answer.status, 200, answer.text);
  assert.equal((answer.json as { held_count?: number }).held_count, 1);
  assert.equal((await spaceRow(open)).awaiting_setup, false);
  for (const who of everyone) assert.deepEqual(await waysIn(who, open), ['kb_folders'], who);
});

void test('a set-up folder becomes someone else\'s personal space only when their tier may read all of it, archived and trashed too', async () => {
  const toCarol = { kind: 'personal', owner_id: people.carol.id };
  const unchanged = { kind: 'tenant', owner_id: null, awaiting_setup: false };
  // The answer says why: what comes after this check refuses too, for another reason.
  const errorCode = (answer: { text: string }) => (JSON.parse(answer.text) as { error?: { code?: string } }).error?.code;
  for (const where of ['in use', 'archived', 'in the trash'] as const) {
    // Carol belongs to the outer tier: internal is the most she may read.
    const target = await folderWith('上限' + where.replaceAll(' ', '') + '-' + run, false);
    await sql`update kb_docs set declared_level = 'confidential', data_level = 'confidential',
        archived = ${where === 'archived'}, trashed_at = ${where === 'in the trash' ? sql`now()` : null},
        trashed_by = ${where === 'in the trash' ? people.alice.id : null}
      where tenant_id = ${tenantId} and id = ${target.docId}`.execute(admin);
    await push([{ type: 'kb_doc', id: target.docId }]);
    // The folder is the whole company's, so its name is hers to see; the document in it is above her tier.
    assert.deepEqual(await waysIn('carol', target), ['kb_folders'], where);
    // Not for the admin who says so either: these are not notes that wait for their owner.
    for (const [who, setting] of [['alice', toCarol], ['boss', { ...toCarol, confirm_above_owner: true }]] as const) {
      const refused = await setup(who, target, setting);
      assert.deepEqual([refused.status, errorCode(refused)], [409, 'ABOVE_OWNER_LEVEL'], where + who + ' ' + refused.text);
    }
    assert.deepEqual([await spaceRow(target), await auditsOf(target)], [unchanged, []], where);
    assert.equal((await sql<{ data_level: string }>`select data_level from kb_docs where id = ${target.docId}`.execute(admin))
      .rows[0].data_level, 'confidential', where);
    assert.deepEqual(await waysIn('carol', target), ['kb_folders'], where);
  }
  // So does a version made in the space while the document was confidential: its owner could open it.
  const lowered = await folderWith('上限舊版本-' + run, false);
  for (const level of ['confidential', 'internal']) {
    await sql`update kb_docs set declared_level = ${level}, data_level = ${level}
      where tenant_id = ${tenantId} and id = ${lowered.docId}`.execute(admin);
  }
  assert.equal(errorCode(await setup('alice', lowered, toCarol)), 'ABOVE_OWNER_LEVEL');
  assert.deepEqual([await spaceRow(lowered), await auditsOf(lowered)], [unchanged, []]);
  // The space's own floor counts the same way, with no document in the folder.
  const floor = await folderWith('上限最低等級-' + run, false);
  await sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${floor.docId}`.execute(admin);
  assert.equal(errorCode(await setup('alice', floor, { ...toCarol, classification: 'confidential' })), 'ABOVE_OWNER_LEVEL');
  assert.deepEqual([await spaceRow(floor), await auditsOf(floor)], [unchanged, []]);
  // Control: what her tier may read goes to her.
  const fits = await folderWith('上限剛好-' + run, false);
  await sql`update kb_docs set declared_level = 'internal', data_level = 'internal'
    where tenant_id = ${tenantId} and id = ${fits.docId}`.execute(admin);
  const set = await setup('alice', fits, toCarol);
  assert.equal(set.status, 200, set.text);
  assert.deepEqual(await spaceRow(fits), { kind: 'personal', owner_id: people.carol.id, awaiting_setup: false });
  assert.deepEqual(await waysIn('carol', fits), allWays);
});

void test('a core member cannot hand over a folder whose name only begins like a member\'s; the admin can', async () => {
  const target = await folderWith('王小明哲日記-' + run);
  const listed = await call('alice', '/kb/sources/' + sourceId + '/spaces');
  const row = kbSpaceList.parse(JSON.parse(listed.text)).items.find((item) => item.folder === target.folder);
  assert.deepEqual([row?.looks_personal, row?.suggested_owner_id], [true, null]);
  const toMing = { kind: 'personal', owner_id: people.ming.id };
  assert.equal((await setup('alice', target, toMing)).status, 403);
  await nothingSet(target, 'alice');
  assert.deepEqual(await waysIn('ming', target), []);
  assert.equal((await setup('boss', target, toMing)).status, 200);
  assert.deepEqual(await waysIn('ming', target), allWays);
});

void test('a folder becomes the personal space of a member only, not of who left or never was one', async () => {
  const refusedWith = '這個人不是工作區的成員，請重新選擇。';
  const never = 'usr_kblock_never_' + run;
  for (const waiting of [true, false]) {
    // One public document: no tier is too low for it.
    const target = await folderWith('給不在的人' + String(waiting) + '-' + run, waiting);
    const before = await spaceRow(target);
    for (const who of ['alice', 'boss'] as const) {
      for (const extra of [{}, { confirm_above_owner: true }]) {
        const refused = await setup(who, target, { kind: 'personal', owner_id: never, ...extra });
        assert.equal(refused.status, 409, who + ' ' + refused.text);
        assert.equal((JSON.parse(refused.text) as { error: { message: string } }).error.message, refusedWith);
      }
    }
    // Still a member when the request comes in, removed before it writes.
    try {
      const { answer, waited } = await during(removal('bob'), () => setup('alice', target, { kind: 'personal', owner_id: people.bob.id }));
      assert.ok(waited, 'the request waits for the removal');
      assert.equal(answer.status, 409, answer.text);
    } finally {
      await backToCore('bob');
      await admin.transaction().execute(tierOf('bob', 'inner'));
    }
    assert.deepEqual([await spaceRow(target), await auditsOf(target), await told(target)], [before, [], []]);
    // The same request once he is a member again.
    const set = await setup('alice', target, { kind: 'personal', owner_id: people.bob.id });
    assert.equal(set.status, 200, set.text);
    // Who leaves keeps the space: its other settings can still be saved, also a higher lowest level by the workspace admin.
    try {
      const removed = await call('boss', '/members/' + people.bob.id, undefined, 'DELETE');
      assert.equal(removed.status, 204, removed.text);
      const higher = { kind: 'personal', owner_id: people.bob.id, classification: 'internal' };
      assert.equal((await setup('alice', target, higher)).status, 403, 'another core member may not raise it');
      const kept = await setup('boss', target, higher);
      assert.equal(kept.status, 200, kept.text);
    } finally {
      await backToCore('bob');
      await admin.transaction().execute(tierOf('bob', 'inner'));
    }
    assert.deepEqual(await spaceRow(target), { kind: 'personal', owner_id: people.bob.id, awaiting_setup: false });
  }
});

// saveSpace asks whether the owner of a frozen folder is a member again only to know whom to tell: a frozen folder has no
// reader, as br_kb_can_read and br_kb_user_can_read ask for frozen_at is null. It keeps the owner: an owner who is back before
// their folder is unfrozen saves it as its owner, and hands it on only once it is unfrozen.
void test('an owner who is back may hand their folder on only once it is unfrozen', async () => {
  const target = await folderWith('回來的人-' + run, false);
  const own = await setup('alice', target, { kind: 'personal', owner_id: people.alice.id });
  assert.equal(own.status, 200, own.text);
  const frozen = async () => (await sql<{ frozen: boolean }>`select frozen_at is not null as frozen from kb_spaces
    where tenant_id = ${tenantId} and id = ${target.spaceId}`.execute(admin)).rows[0].frozen;
  const state = async () => ({
    space: await spaceRow(target),
    audits: await auditsOf(target),
    doc: (await sql`select data_level, held from kb_docs where tenant_id = ${tenantId} and id = ${target.docId}`.execute(admin)).rows,
    heldAudits: (await sql`select from audit_records where tenant_id = ${tenantId} and action = 'kb.doc_held'
      and object_id = ${target.docId}`.execute(admin)).rows.length,
  });
  try {
    // A departure whose member row and tier are there already: the folder is frozen, and its owner saves it as its owner.
    await sql`insert into member_departures (tenant_id, user_id, left_at)
      values (${tenantId}, ${people.alice.id}, now())`.execute(admin);
    assert.equal(await frozen(), true);
    const before = await state();
    assert.deepEqual([before.space, before.doc, before.heldAudits], [
      { kind: 'personal', owner_id: people.alice.id, awaiting_setup: false }, [{ data_level: 'public', held: false }], 0]);
    const toBoss = { kind: 'personal', owner_id: people.boss.id };
    for (const setting of [toBoss, { ...toBoss, classification: 'confidential' }]) {
      const refused = await setup('alice', target, setting);
      assert.equal(refused.status, 403, refused.text);
      assert.equal(refused.text.includes('凍結'), false, 'the answer does not say the folder is frozen');
      assert.deepEqual(await state(), before, 'the refused save changes nothing');
      assert.equal(await frozen(), true, 'the refused save leaves the folder frozen');
    }
    await backToCore('alice');
    assert.equal(await frozen(), false);
    const handed = await setup('alice', target, toBoss);
    assert.equal(handed.status, 200, 'once unfrozen it is handed on: ' + handed.text);
    assert.equal((await spaceRow(target)).owner_id, people.boss.id);
  } finally {
    await backToCore('alice');
  }
});

type Level = 'public' | 'internal' | 'confidential' | 'secret';
interface SentFile { level: Level; share?: Who[]; archived?: boolean; text?: string; heading?: string; from?: string }
/** A source of its own that Alice's Bridge syncs from GitHub, whose one folder is already the personal space of `owner`
 *  (a fixture person or any id; null: the whole company's). `send` sends these files (file name: what it says) and waits
 *  with the last request; `sync` is one whole run and tells what the source holds after it. */
async function personalSource(owner: string | null, maxLevel: string | null = null) {
  const hex = randomUUID().replaceAll('-', '');
  const vault = 'kbs_kbown_' + hex.slice(0, 16), bridge = 'brg_kbown_' + hex.slice(0, 16), folder = '個人-' + hex.slice(0, 8);
  const spaceId = 'ksp_' + hex.slice(0, 24);
  const ownerId = owner === null ? null : Object.entries(people).find(([who]) => who === owner)?.[1].id ?? owner;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${vault}, ${tenantId}, 'FAKE personal', ${'example/fake-personal-' + hex.slice(0, 16)}, 'main', ${people.alice.id}, 60,
        ${people.boss.id})`.execute(tx);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, max_level, awaiting_setup)
      values (${spaceId}, ${tenantId}, ${vault}, ${folder}, ${ownerId === null ? 'tenant' : 'personal'}, ${ownerId}, ${maxLevel}, true)`
      .execute(tx);
    await openSpaces(tx, tenantId, [spaceId]);
  });
  await push([{ type: 'kb_space', id: spaceId }]);
  // A name with a folder of its own is a file outside the personal space.
  const pathOf = (name: string) => (name.includes('/') ? name : folder + '/' + name) + '.md';
  let round = 0;
  const send = async (files: Record<string, Level | SentFile>, trigger: 'schedule' | 'import' = 'schedule') => {
    round++;
    const runId = 'kbr_kbown_' + hex.slice(0, 16) + '_' + String(round);
    const commit = String(round).repeat(40);
    await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status, requested_by)
      values (${runId}, ${tenantId}, ${vault}, ${trigger}, 'queued', ${trigger === 'import' ? people.boss.id : null})`.execute(admin);
    const job = await kb.claim(as('alice'), bridge);
    assert.equal(job?.run_id, runId);
    const changes = Object.entries(files).map(([name, what]) => {
      const file = typeof what === 'string' ? { level: what } : what;
      const header = ['classification: ' + file.level, ...(file.archived ? ['archived: true'] : []),
        ...(file.share ? ['share:', ...file.share.map((who) => "  - 'user:" + people[who].id + "@example.test'")] : [])];
      const content = '---\n' + header.join('\n') + '\n---\n\n# ' + (file.heading ?? name) + '\n\n' + (file.text ?? '') + '\n';
      return file.from === undefined ? { op: 'upsert' as const, path: pathOf(name), content }
        : { op: 'rename' as const, from: pathOf(file.from), path: pathOf(name), content };
    });
    assert.equal(await kb.applyChanges(as('alice'), bridge, runId, commit, changes), changes.length);
    const finish = () => kb.complete(as('alice'), bridge, runId, 'succeeded', commit, null);
    const result = async () => {
      const docs = (await sql<{ title: string }>`select title from kb_docs where tenant_id = ${tenantId} and source_id = ${vault}`
        .execute(admin)).rows.map((row) => row.title).sort();
      const kept = (await sql<{ status: string; error: string | null; skipped: number; upserted: number; last_error: string | null;
        row: string }>`select r.status, r.error_kind as error, r.skipped, r.upserted, s.last_error, row_to_json(r)::text as row
        from kb_sync_runs r join kb_sources s on s.tenant_id = r.tenant_id and s.id = r.source_id
        where r.tenant_id = ${tenantId} and r.id = ${runId}`.execute(admin)).rows[0];
      const { row, ...run } = kept;
      return { docs, run, row };
    };
    return { finish, result };
  };
  const sync = async (files: Record<string, Level | SentFile>, trigger: 'schedule' | 'import' = 'schedule') => {
    const sent = await send(files, trigger);
    assert.equal(await sent.finish(), true);
    return sent.result();
  };
  const docId = async (name: string) => (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId}
    and source_id = ${vault} and path = ${pathOf(name)}`.execute(admin)).rows[0].id;
  const canonical = async () => (await sql<{ canonical: string }>`select canonical from kb_sources where tenant_id = ${tenantId}
    and id = ${vault}`.execute(admin)).rows[0].canonical;
  const setting = (who: Who, body: object) => call(who, '/kb/sources/' + vault + '/spaces', { folder, ...body });
  return { spaceId, folder, pathOf, send, sync, docId, canonical, setting };
}
const ceilingOf = (spaceId: string) => admin.transaction().execute(async (tx) => {
  await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
  return (await sql<{ ceiling: string | null }>`select br_kb_space_ceiling(${tenantId}, ${spaceId}) as ceiling`.execute(tx))
    .rows[0].ceiling;
});
const userCanRead = (who: Who, docId: string) => admin.transaction().execute(async (tx) => {
  await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
  return (await sql<{ ok: boolean }>`select br_kb_user_can_read(${tenantId}, ${docId}, ${people[who].id}) as ok`.execute(tx))
    .rows[0].ok;
});
/** What a document says and every version of it: none of it changes when a file is left out. */
const textOf = async (docId: string) => ({
  doc: (await sql`select title, body, rev, commit from kb_docs where tenant_id = ${tenantId} and id = ${docId}`.execute(admin)).rows.at(0),
  versions: (await sql`select rev, title, body, path, commit from kb_revisions where tenant_id = ${tenantId} and doc_id = ${docId}
    order by rev`.execute(admin)).rows,
});
const narrowing = async (docId: string) => (await sql<{ declared_level: string; data_level: string; archived: boolean }>`
  select declared_level, data_level, archived from kb_docs where tenant_id = ${tenantId} and id = ${docId}`.execute(admin)).rows[0];
/** The database and OpenFGA: who of everyone reads it, each by itself. */
const readersOf = async (docId: string) => {
  const found: { sql: Who[]; fga: Who[] } = { sql: [], fga: [] };
  for (const who of everyone) {
    if (await userCanRead(who, docId)) found.sql.push(who);
    if (await sync.authz.canReadKbDoc(tenantId, people[who].id, docId)) found.fga.push(who);
  }
  return found;
};
const only = (...who: Who[]) => ({ sql: who, fga: who });
const leftOut = (skipped: number, upserted: number) =>
  ({ status: 'succeeded', error: 'above_owner_level', skipped, upserted, last_error: 'above_owner_level' });

void test('a sync leaves out a file above what the personal space\'s owner may read, writes the rest, and keeps only how many', async () => {
  // Carol belongs to the outer tier: internal is the most she may read.
  const carols = await personalSource('carol');
  const synced = await carols.sync({ 她能看的頁: 'internal', 太高的頁: 'confidential' });
  assert.deepEqual(synced.docs, ['她能看的頁']);
  assert.deepEqual(synced.run, leftOut(1, 1));
  assert.ok(!synced.row.includes('太高的頁'), 'the run keeps no file name');
  // Control: with nothing above her tier the run is as before.
  const fine = await carols.sync({ 公開的頁: 'public' });
  assert.deepEqual(fine.docs, ['公開的頁', '她能看的頁'].sort());
  assert.deepEqual(fine.run, { status: 'succeeded', error: null, skipped: 0, upserted: 1, last_error: null });
});

void test('a max_level above the owner\'s tier does not raise a personal space\'s ceiling; a lower one still lowers it', async () => {
  const raised = await personalSource('carol', 'secret');
  assert.equal(await ceilingOf(raised.spaceId), 'internal');
  const above = await raised.sync({ 內部的頁: 'internal', 機密的頁: 'confidential' });
  assert.deepEqual([above.docs, above.run], [['內部的頁'], leftOut(1, 1)]);
  const lowered = await personalSource('carol', 'public');
  assert.equal(await ceilingOf(lowered.spaceId), 'public');
  const below = await lowered.sync({ 公開的頁: 'public', 內部的頁: 'internal' });
  assert.deepEqual([below.docs, below.run], [['公開的頁'], leftOut(1, 1)]);
});

void test('once the owner moves down a tier, a sync brings nothing above the new tier, and what was there is held', async () => {
  // Bob belongs to the inner tier (confidential) until he is moved to the outer one (internal).
  const bobs = await personalSource('bob');
  const before = await bobs.sync({ 早先的頁: 'confidential' });
  assert.deepEqual([before.docs, before.run.error], [['早先的頁'], null]);
  try {
    await admin.transaction().execute(tierOf('bob', 'outer'));
    const after = await bobs.sync({ 後來的頁: 'confidential', 外圈的頁: 'internal' });
    assert.deepEqual([after.docs, after.run], [['外圈的頁', '早先的頁'].sort(), leftOut(1, 1)]);
    // Migration 198: what is already in the space stays there, and its owner reads what the new tier reads.
    const canRead = () => Promise.all(['早先的頁', '外圈的頁'].map(async (name) => userCanRead('bob', await bobs.docId(name))));
    assert.deepEqual(await canRead(), [false, true]);
    assert.equal(await sync.flush(tenantId, [tenantObject]), true);
    // Saving the folder's setting again does not need them to be in the tier they had, and gives nothing back.
    const again = await bobs.setting('alice', { kind: 'personal', owner_id: people.bob.id, classification: 'public' });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(await canRead(), [false, true]);
  } finally {
    await admin.transaction().execute(tierOf('bob', 'inner'));
    assert.equal(await sync.flush(tenantId, [tenantObject]), true);
  }
});

void test('a file that is now above the owner\'s tier writes no text, but what it takes away from its readers is taken', async () => {
  // Carol belongs to the outer tier (internal); Ming and Bob to the inner one, which may read confidential.
  const carols = await personalSource('carol');
  await carols.sync({ 收回分享: { level: 'internal', share: ['ming'], text: '舊內文' }, 等級升高: { level: 'internal', share: ['ming'] },
    封存: { level: 'internal', share: ['ming'] } });
  const [unshared, raised, archived] = await Promise.all(['收回分享', '等級升高', '封存'].map(carols.docId));
  // A share made by a mention in a channel: the file never said it, so the file does not take it back.
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id, via)
    values (${tenantId}, ${unshared}, 'user', ${people.bob.id}, 'mention')`.execute(admin);
  await push([{ type: 'kb_doc', id: unshared }]);
  assert.deepEqual([await readersOf(unshared), await readersOf(raised), await readersOf(archived)],
    [only('bob', 'carol', 'ming'), only('carol', 'ming'), only('carol', 'ming')], 'control: both find every reader');
  const texts = await Promise.all([unshared, raised, archived].map(textOf));
  const sharesOf = async (docId: string) => (await sql<{ share: string }>`select via || ' ' || subject_id as share from kb_doc_shares
    where tenant_id = ${tenantId} and doc_id = ${docId} order by 1`.execute(admin)).rows.map((row) => row.share);

  // The sync tells OpenFGA itself, not the retry some time later.
  const [synced, ...after] = await sync.withRetryPaused(async () => [await carols.sync({ 收回分享: { level: 'confidential', text: '新內文', heading: '新標題' },
    等級升高: { level: 'secret', share: ['ming', 'alice'], text: '新內文' }, 封存: { level: 'confidential', share: ['ming'], archived: true } }),
  await readersOf(unshared), await readersOf(raised), await readersOf(archived)] as const);
  assert.deepEqual([synced.docs, synced.run], [['封存', '收回分享', '等級升高'].sort(), leftOut(3, 0)]);
  assert.deepEqual(await Promise.all([unshared, raised, archived].map(textOf)), texts, 'no text, title or version of the files');
  // Above the tier of the space's owner they are nobody's to read. One is no longer shared by its file; a new share is not added.
  assert.deepEqual(after, [only(), only(), only()]);
  const shares = [['mention ' + people.bob.id], ['sync ' + people.ming.id], ['sync ' + people.ming.id]];
  assert.deepEqual(await Promise.all([unshared, raised, archived].map(sharesOf)), shares);
  const narrowed = [{ declared_level: 'confidential', data_level: 'confidential', archived: false },
    { declared_level: 'secret', data_level: 'secret', archived: false }, { declared_level: 'confidential', data_level: 'confidential', archived: true }];
  assert.deepEqual(await Promise.all([unshared, raised, archived].map(narrowing)), narrowed);

  // A file that is above the tier but lower than before gives nothing back, and neither does a later setting of the folder.
  await carols.sync({ 等級升高: { level: 'confidential', share: ['ming'] }, 封存: { level: 'confidential', share: ['ming'] } });
  assert.deepEqual(await Promise.all([unshared, raised, archived].map(narrowing)), narrowed);
  const set = await carols.setting('alice', { kind: 'personal', owner_id: people.carol.id, classification: 'public' });
  assert.equal(set.status, 200, set.text);
  assert.deepEqual(await Promise.all([unshared, raised, archived].map(narrowing)), narrowed);
  assert.deepEqual(await Promise.all([unshared, raised, archived].map(sharesOf)), shares);
  assert.deepEqual([await readersOf(unshared), await readersOf(raised), await readersOf(archived)], after);
});

void test('a file renamed and now above the owner\'s tier stays the same document under its new name', async () => {
  const carols = await personalSource('carol');
  await carols.sync({ 舊名: { level: 'internal', share: ['ming'], text: '舊內文' }, 另一個舊名: { level: 'internal', share: ['ming'] },
    已經有的: { level: 'internal', share: ['ming'] } });
  const [doc, other, taken] = await Promise.all(['舊名', '另一個舊名', '已經有的'].map(carols.docId));
  const [text, takenText] = [await textOf(doc), await textOf(taken)];

  const renamed = await carols.sync({ [carols.folder + '/裡面/新名']: { level: 'confidential', from: '舊名', text: '新內文' },
    已經有的: { level: 'confidential', from: '另一個舊名', text: '新內文' } });
  assert.deepEqual(renamed.run, leftOut(2, 0));
  assert.equal(await carols.docId(carols.folder + '/裡面/新名'), doc, 'the same document');
  assert.deepEqual(await textOf(doc), text);
  assert.deepEqual(await narrowing(doc), { declared_level: 'confidential', data_level: 'confidential', archived: false });
  assert.deepEqual(await readersOf(doc), only(), 'nobody reads it above its owner\'s tier');
  const folders = (await sql<{ path: string }>`select path from kb_folders where tenant_id = ${tenantId}
    and space_id = ${carols.spaceId} order by path`.execute(admin)).rows.map((row) => row.path);
  assert.deepEqual(folders, [carols.folder, carols.folder + '/裡面'], 'its folder is in the tree');
  // A document is already there: that one is narrowed, the old name goes.
  assert.deepEqual([await textOf(taken), await readersOf(taken)], [takenText, only()]);
  assert.deepEqual([(await textOf(other)).doc, await readersOf(other)], [undefined, only()]);
});

void test('a file moved from another space into a personal one above the owner\'s tier is in neither', async () => {
  const carols = await personalSource('carol');
  const shared = '公司-' + randomUUID().slice(0, 8);
  await carols.sync({ [shared + '/公司的頁']: { level: 'internal', share: ['ming'] } });
  const doc = await carols.docId(shared + '/公司的頁');
  const space = (await sql<{ id: string }>`select id from kb_spaces where tenant_id = ${tenantId} and folder = ${shared}`
    .execute(admin)).rows[0].id;
  await openSpaces(admin, tenantId, [space]);
  await sql`update kb_spaces set classification = null where tenant_id = ${tenantId} and id = ${space}`.execute(admin);
  await sql`update kb_docs set data_level = declared_level where tenant_id = ${tenantId} and id = ${doc}`.execute(admin);
  await push([{ type: 'kb_space', id: space }, { type: 'kb_doc', id: doc }]);
  assert.deepEqual(await readersOf(doc), only(...everyone), 'control: the whole company reads it');
  const moved = await carols.sync({ 搬來的頁: { level: 'confidential', from: shared + '/公司的頁' } });
  assert.deepEqual([moved.docs, moved.run], [[], leftOut(1, 0)]);
  assert.deepEqual(await readersOf(doc), only());
});

void test('an import with a file above the owner\'s tier takes none: what was there stays, and GitHub stays the source', async () => {
  const carols = await personalSource('carol');
  await carols.sync({ 原有的頁: { level: 'internal', share: ['ming'], text: '舊內文' } });
  const doc = await carols.docId('原有的頁');
  const text = await textOf(doc);
  const files = { 原有的頁: { level: 'confidential', text: '新內文' }, 新的頁: 'public' } as const;
  const refused = await carols.sync(files, 'import');
  assert.deepEqual(refused.run, { status: 'failed', error: 'import_above_owner_level', skipped: 1, upserted: 0,
    last_error: 'import_above_owner_level' });
  assert.ok(!refused.row.includes('原有的頁'), 'the run keeps no file name');
  assert.deepEqual([refused.docs, await carols.canonical(), await textOf(doc)], [['原有的頁'], 'github', text]);
  assert.deepEqual([await narrowing(doc), await readersOf(doc)],
    [{ declared_level: 'internal', data_level: 'internal', archived: false }, only('carol', 'ming')], 'nothing of the run stays');
  // Control: with the level put right the same import goes through.
  const done = await carols.sync({ ...files, 原有的頁: 'internal' }, 'import');
  assert.deepEqual([done.docs, done.run.status, done.run.error, await carols.canonical()], [['原有的頁', '新的頁'].sort(), 'succeeded', null, 'postgres']);
});

void test('an owner with no tier gets nothing from a sync; a space whose owner has left goes on as before', async () => {
  const tierless = 'usr_kblock_tierless_' + run;
  await admin.transaction().execute(async (tx) => {
    await tx.insertInto('user').values({ id: tierless, name: '沒有職等', email: tierless + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: tierless, role: 'member', createdAt: new Date() }).execute();
    await sql`delete from member_tiers where tenant_id = ${tenantId} and user_id = ${tierless}`.execute(tx);
  });
  assert.equal(await sync.flush(tenantId, [tenantObject]), true);
  const nobodys = await personalSource(tierless);
  assert.equal(await ceilingOf(nobodys.spaceId), null);
  const none = await nobodys.sync({ 公開的頁: 'public' });
  assert.deepEqual([none.docs, none.run], [[], leftOut(1, 0)]);
  // Who is not a member reads nothing, whatever is there.
  const gone = 'usr_kblock_left_' + run;
  const left = await personalSource(gone);
  await sql`insert into member_departures (tenant_id, user_id, left_at) values (${tenantId}, ${gone}, now())`.execute(admin);
  const asBefore = await left.sync({ 機密的頁: 'confidential' });
  assert.deepEqual([asBefore.docs, asBefore.run.error], [['機密的頁'], null]);
  assert.deepEqual(await readersOf(await left.docId('機密的頁')), only());
});

/** A folder of the whole company becomes Carol's personal space, as saveSpace writes it: the row locked, then changed. */
const becomesCarols = (spaceId: string) => async (tx: DbTransaction) => {
  await sql`select from kb_spaces where tenant_id = ${tenantId} and id = ${spaceId} for update`.execute(tx);
  await sql`update kb_spaces set kind = 'personal', owner_id = ${people.carol.id} where tenant_id = ${tenantId} and id = ${spaceId}`.execute(tx);
};

void test('a sync on its way while the folder becomes someone\'s personal space goes by whose it is then', async () => {
  const company = await personalSource(null);
  const sent = await company.send({ 她能看的頁: 'internal', 太高的頁: 'confidential' });
  const { answer, waited } = await during(becomesCarols(company.spaceId), sent.finish);
  assert.deepEqual([answer, waited], [true, true], 'the sync waits for the setting');
  const { docs, run: ended } = await sent.result();
  assert.deepEqual([docs, ended], [['她能看的頁'], leftOut(1, 1)]);
});

void test('a move on its way while the folder becomes someone\'s personal space does not bring the document there', async () => {
  const from = await folderWith('搬出-' + run, false);
  await sql`update kb_docs set declared_level = 'confidential', data_level = 'confidential'
    where tenant_id = ${tenantId} and id = ${from.docId}`.execute(admin);
  await push([{ type: 'kb_doc', id: from.docId }]);
  const [target, open] = [await folderWith('搬去-' + run, false), await folderWith('搬去照常-' + run, false)];
  const move = (to: Folder) => call('alice', '/kb/docs/' + from.docId + '/move', { base_rev: 1, space_id: to.spaceId }, 'POST');
  const spaceOf = async () => (await sql<{ space_id: string }>`select space_id from kb_docs where id = ${from.docId}`.execute(admin)).rows[0].space_id;
  const { answer, waited } = await during(becomesCarols(target.spaceId), () => move(target));
  assert.ok(waited, 'the move waits for the setting');
  assert.equal(answer.status, 403, answer.text);
  assert.equal(await spaceOf(), from.spaceId);
  // Control: into a folder nobody is changing it goes.
  const moved = await move(open);
  assert.equal(moved.status, 200, moved.text);
  assert.equal(await spaceOf(), open.spaceId);
});

void test('a move on its way while only the folder\'s lowest level or its limit changes goes by the new one', async () => {
  // After the lock two checks look again, and each of these changes is caught by one of them alone: the right to add knows
  // the limit but not the lowest level, and the folder's kind and lowest level say nothing of its limit.
  for (const [what, level, change] of [
    ['lowest level', 'public', sql`classification = 'confidential'`],
    ['limit', 'confidential', sql`max_level = 'internal'`],
  ] as const) {
    const from = await folderWith('途中搬出-' + level + '-' + run, false);
    await sql`update kb_docs set declared_level = ${level}, data_level = ${level}
      where tenant_id = ${tenantId} and id = ${from.docId}`.execute(admin);
    await push([{ type: 'kb_doc', id: from.docId }]);
    const target = await folderWith('途中搬去-' + level + '-' + run, false);
    const { answer, waited } = await during(
      (tx) => sql`update kb_spaces set ${change} where tenant_id = ${tenantId} and id = ${target.spaceId}`.execute(tx),
      () => call('alice', '/kb/docs/' + from.docId + '/move', { base_rev: 1, space_id: target.spaceId }, 'POST'));
    assert.ok(waited, 'the move waits for the new ' + what);
    assert.equal(answer.status, 403, what + ': ' + answer.text);
    const { space_id } = (await sql<{ space_id: string }>`select space_id from kb_docs where id = ${from.docId}`.execute(admin)).rows[0];
    assert.equal(space_id, from.spaceId, what);
  }
});

// Each read rule must check its own row. Revision reads go through the version helper from migration 094.
const gates: Record<string, string> = {
  kb_docs: 'br_kb_can_read(tenant_id, id)', kb_links: 'br_kb_can_read(tenant_id, from_doc_id)',
  kb_chunks: 'br_kb_can_read(tenant_id, doc_id)',
  kb_revisions: 'br_kb_can_read_revision(tenant_id, doc_id, declared_level, space_id)',
  kb_folders: 'br_kb_can_see_space(tenant_id, space_id)',
};
/** True when a USING side (as PostgreSQL prints it) is "this company AND the gate (or the sync writer) [AND more]".
 *  PostgreSQL puts parentheses around every AND and OR, so a term after ` AND ` at this depth only narrows it. */
function asksTheGate(table: string, using: string) {
  const text = using.replace(/\s+/g, ' ');
  return ['br_kb_writer()', gates[table], `(br_kb_writer() OR ${gates[table]})`].some((gate) => {
    const start = `((tenant_id = br_tenant()) AND ${gate}`;
    return text === start + ')' || text.startsWith(start + ' AND ');
  });
}

void test('every rule that reads the knowledge tables asks the locked functions', async () => {
  const rules = (await sql<{ table: string; name: string; qual: string | null }>`
    select tablename as table, tablename || '.' || policyname as name, qual from pg_policies
    where schemaname = 'public' and tablename = any(${Object.keys(gates)}::text[]) and cmd in ('SELECT', 'ALL')
      and permissive = 'PERMISSIVE' order by 2`.execute(admin)).rows;
  assert.deepEqual([...new Set(rules.map((rule) => rule.table))].sort(), Object.keys(gates).sort());
  const around = rules.filter((rule) => !asksTheGate(rule.table, rule.qual ?? 'true')).map((rule) => `${rule.name}: ${rule.qual ?? 'true'}`);
  assert.deepEqual(around, [], 'Use the table\'s knowledge read gate at the top of USING, joined by AND (migration 142).');
  const revisionGate = (await sql<{ body: string }>`
    select prosrc as body from pg_proc
    where oid = 'public.br_kb_can_read_revision(text,text,text,text)'::regprocedure
  `.execute(admin)).rows[0];
  assert.match(revisionGate.body.trim(), /^select\s+br_kb_can_read\(p_tenant,\s*p_doc\)\s+and\s+coalesce\s*\(/i,
    'The revision gate must require the current document read check before checking the version.');
  // The check itself.
  const gate = gates.kb_docs;
  assert.deepEqual(['true', '(tenant_id = br_tenant())', `((tenant_id = br_tenant()) AND (archived OR ${gate}))`,
    `(((tenant_id = br_tenant()) AND ${gate}) OR archived)`, `((tenant_id = br_tenant()) AND (NOT ${gate}))`,
    '((tenant_id = br_tenant()) AND br_kb_can_read(tenant_id, space_id))'].map((using) => asksTheGate('kb_docs', using)),
  [false, false, false, false, false, false]);
});

// Functions that run with their owner's rights pass over every rule above, so each one that names these tables is on
// this list by hand.
const readsPastTheRules = [
  // Asking to see a personal document: whether the caller owns it and who to tell, never its content; the share on
  // a yes goes only through br_kb_user_can_read for the owner, which refuses the trash, a frozen space and a folder
  // that waits for its setup.
  'br_access_request_owners', 'br_access_target_owned', 'br_kb_share_on_request',
  // The storage limits (184): they answer only with a refusal, never with text. The total is one sum over the company;
  // the text comparison for the trash runs only for a version the caller may already add.
  'br_attachment_refusal', 'br_document_limit', 'br_synced_document_limit',
  // The levels an owner was allowed above their tier: a count to the workspace admin, a number to other functions.
  'br_kb_allow_owner', 'br_kb_kept_rank',
  'br_authz_kb_doc', 'br_departed_export', 'br_departed_export_held', 'br_departed_export_index',
  'br_kb_can_edit', 'br_kb_can_manage', 'br_kb_can_place',
  'br_kb_can_purge', 'br_kb_can_read', 'br_kb_can_read_revision', 'br_kb_docs_held_changed', 'br_kb_docs_organize_guard',
  'br_kb_due_personal_spaces', 'br_kb_freeze_departed_personal_spaces', 'br_kb_frozen_personal_spaces',
  'br_kb_held_counts', 'br_kb_held_paths',
  'br_kb_move_revision_space', 'br_kb_newly_held', 'br_kb_own_held', 'br_kb_personal_purge_tenants', 'br_kb_purge',
  'br_kb_purge_personal_space', 'br_kb_recheck_space', 'br_kb_revision_level', 'br_kb_revision_level_raise', 'br_kb_set_share_links',
  // A move into a channel's folder: the guard reads only the row being written and answers with a refusal.
  'br_kb_docs_move_channel_guard',
  // A preview of a first setting: numbers and hashes about a waiting folder, for the core tier only; and the locks of
  // applying one, which answer nothing.
  'br_kb_lock_preview_places', 'br_kb_setup_preview_acls', 'br_kb_setup_preview_docs', 'br_kb_setup_preview_people',
  'br_kb_setup_folders', 'br_kb_share_on_mention', 'br_kb_share_revoke', 'br_kb_share_to_company',
  // Who would read a document after a move: people, never its text, and only for someone who may edit the document and
  // sees the target folder; nobody has either right in a folder that waits for its setup.
  'br_kb_move_readers',
  'br_kb_unfreeze_returned_personal_spaces', 'br_remove_member_rows',
  // The rule of who else reads a document (211), which refuses a waiting folder; br_kb_user_can_read and
  // br_kb_channel_readable ask it and name no table themselves.
  'br_kb_users_can_read',
  // Who uses the room (208): for the core tier only, member ids and sums of bytes over the company, never a title or
  // text, so nothing of a waiting folder is handed out.
  'br_storage_usage',
  // Failed and passed-over links (193): ids, versions, counts and codes, never a title, a path or a text. What a person
  // gets goes through br_kb_can_manage, br_kb_can_edit or br_kb_can_read, which refuse a waiting folder, and the list
  // leaves it out itself; a target a person may not read is told as 'manual' without its id. passed_over reads the texts
  // of a source for the old name and only writes rows; place answers yes or no for an id and is only asked together with
  // one of those rights. begin, end and recover are for the sync writer.
  'br_kb_index_retry', 'br_kb_link_begin', 'br_kb_link_confirm', 'br_kb_link_details', 'br_kb_link_end', 'br_kb_link_lock',
  'br_kb_link_passed_over', 'br_kb_link_place', 'br_kb_link_recover', 'br_kb_link_retry', 'br_kb_link_settle',
  'br_kb_links_outdated',
];

void test('every function that reads the knowledge tables past their rules is known', async () => {
  const found = (await sql<{ name: string }>`select distinct p.proname as name from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prosecdef
      and regexp_replace(p.prosrc || coalesce(pg_get_function_sqlbody(p.oid), ''), '--[^\n]*', '', 'g')
        ~ '\\mkb_(docs|chunks|revisions|links)\\M'
    order by 1`.execute(admin)).rows.map((row) => row.name).sort();
  assert.deepEqual(found, [...readsPastTheRules].sort(), '確認等設定的資料夾有擋，再加進名單：這個函式會繞過資料表的讀取規則，'
    + '先確定它不會把等設定資料夾裡的內容交出去。');
});

void test('OpenFGA gets one tuple for a waiting space, its company, and no reader', async () => {
  const tuplesOf = async (target: Folder) => {
    const snapshot = await admin.transaction().execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
      return (await sql<{ space: Parameters<typeof kbSpaceTuples>[2] }>`
        select br_authz_kb_space(${target.spaceId}) as space`.execute(tx)).rows[0].space;
    });
    return kbSpaceTuples(tenantId, target.spaceId, snapshot).map((tuple) => tuple.relation);
  };
  assert.deepEqual(await tuplesOf(await folderWith('關係-' + run)), ['tenant']);
  assert.deepEqual(await tuplesOf(await folderWith('關係已設定-' + run, false)), ['tenant', 'tenant_wide']);
});

void test('nothing is moved into a waiting folder', async () => {
  const locked = await folderWith('搬入-' + run);
  const open = await folderWith('搬入已設定-' + run, false);
  const mayAdd = async (target: Folder) => (await withSession(db, as('boss'), (tx) => sql<{ ok: boolean }>`
    select br_kb_can_add(${tenantId}, ${target.spaceId}, 'public') as ok`.execute(tx))).rows[0].ok;
  assert.deepEqual([await mayAdd(open), await mayAdd(locked)], [true, false]);
});

void test('the upgrade sends the tuples of folders already waiting again, and only theirs', async () => {
  const locked = await folderWith('升級前就在等-' + run);
  const never = await folderWith('升級前沒送過-' + run);
  const open = await folderWith('升級前已設定-' + run, false);
  const migration = readFileSync(new URL('../migrations/142-kb-awaiting-setup-lock.sql', import.meta.url), 'utf8');
  const resend = /^INSERT INTO authz_sync[\s\S]*?;$/m.exec(migration)?.[0];
  assert.ok(resend, 'migration 142 sends the waiting folders again');
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await sql`delete from authz_sync where tenant_id = ${tenantId} and object_id in (${never.spaceId}, ${never.docId})`.execute(tx);
    await sql.raw(resend).execute(tx);
    const pending = async (target: Folder) => (await sql<{ object_type: string }>`select object_type from authz_sync
      where tenant_id = ${tenantId} and object_id in (${target.spaceId}, ${target.docId}) and synced_version < version
      order by object_type`.execute(tx)).rows.map((row) => row.object_type);
    assert.deepEqual(await pending(locked), ['kb_doc', 'kb_space']);
    assert.deepEqual(await pending(never), ['kb_doc', 'kb_space']);
    assert.deepEqual(await pending(open), []);
    throw new Error('rolled back on purpose');
  }), /rolled back on purpose/);
});

void test('the relations a folder had before it waited are cleared; OpenFGA lets nobody read its documents', async () => {
  const target = await folderWith('舊關係-' + run, false);
  const readers = async () => {
    const found: Who[] = [];
    for (const who of everyone) if (await sync.authz.canReadKbDoc(tenantId, people[who].id, target.docId)) found.push(who);
    return found;
  };
  await sql`update kb_spaces set awaiting_setup = true where tenant_id = ${tenantId} and id = ${target.spaceId}`.execute(admin);
  assert.deepEqual(await readers(), everyone, 'the relations are still those of an open folder with a share');
  // What the sync sweep does with the rows the upgrade marks (the test above).
  await push([{ type: 'kb_space', id: target.spaceId }, { type: 'kb_doc', id: target.docId }]);
  assert.deepEqual(await readers(), []);
  for (const who of everyone) {
    assert.ok(!(await sync.authz.listReadableKbDocs(tenantId, people[who].id)).includes(target.docId), who);
  }
});

void test('the upgrade removes the stored vectors of folders that wait, and only theirs', async () => {
  const locked = await folderWith('升級前有向量-' + run);
  const open = await folderWith('升級前有向量已設定-' + run, false);
  const migration = readFileSync(new URL('../migrations/142-kb-awaiting-setup-lock.sql', import.meta.url), 'utf8');
  const clear = /^DELETE FROM kb_chunks[\s\S]*?;$/m.exec(migration)?.[0];
  assert.ok(clear, 'migration 142 removes the vectors of waiting folders');
  await assert.rejects(admin.transaction().execute(async (tx) => {
    const stored = async () => (await sql<{ doc_id: string }>`select doc_id from kb_chunks where tenant_id = ${tenantId}
      and doc_id in (${locked.docId}, ${open.docId})`.execute(tx)).rows.map((row) => row.doc_id).sort();
    assert.deepEqual(await stored(), [locked.docId, open.docId].sort());
    await sql.raw(clear).execute(tx);
    assert.deepEqual(await stored(), [open.docId]);
    throw new Error('rolled back on purpose');
  }), /rolled back on purpose/);
});

void test('a waiting folder takes no company copy, and none is made of its documents', async () => {
  const own = await folderWith('分享來源-' + run, false);
  assert.equal((await setup('alice', own, { kind: 'personal', owner_id: people.alice.id })).status, 200);
  const open = await folderWith('分享去處-' + run, false);
  const locked = await folderWith('分享等設定-' + run);
  const share = (docId: string, spaceId: string) =>
    call('alice', '/kb/docs/' + docId + '/share-to-company', { space_id: spaceId, data_level: 'internal' }, 'POST');
  const direct = (docId: string, spaceId: string) => withSession(db, as('alice'), (tx) =>
    sql`select * from br_kb_share_to_company(${tenantId}, ${docId}, ${spaceId}, 'internal')`.execute(tx));
  const docsIn = async (target: Folder) => (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId}
    and space_id = ${target.spaceId}`.execute(admin)).rows.length;
  const copied = await share(own.docId, open.spaceId);
  assert.equal(copied.status, 201, 'her own document goes to a folder that is set up: ' + copied.text);
  const before = [await docsIn(open), await docsIn(locked)];
  assert.equal((await share(own.docId, locked.spaceId)).status, 403);
  await assert.rejects(direct(own.docId, locked.spaceId), { code: '42501' });
  assert.equal((await share(locked.docId, open.spaceId)).status, 404);
  await assert.rejects(direct(locked.docId, open.spaceId), { code: 'P0002' });
  assert.deepEqual([await docsIn(open), await docsIn(locked)], before, 'no copy was made');
});

void test('a share name that matches nobody in a waiting folder is told to nobody, not even to the folder\'s owner', async () => {
  const vault = 'kbs_kbshare_' + run;
  const wrong = 'user:nobody-' + run + '@example.test';
  // Two folders are set up and one waits although it has an owner; the sync itself makes the new one.
  const company = '錯名公開-' + run, personal = '錯名筆記-' + run, personalWaiting = '錯名等設定的筆記-' + run, fresh = '錯名新的-' + run;
  const folders = [company, personal, personalWaiting, fresh];
  const path = (folder: string) => folder + '/錯名.md';
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${vault}, ${tenantId}, 'FAKE shares', 'example/fake-shares', 'main', ${people.boss.id}, 60, ${people.boss.id})`.execute(tx);
    for (const [folder, owner, waiting] of [[company, null, false], [personal, people.ming.id, false],
      [personalWaiting, people.ming.id, true]] as const) {
      const spaceId = 'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24);
      await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
        values (${spaceId}, ${tenantId}, ${vault}, ${folder}, ${owner ? 'personal' : 'tenant'}, ${owner}, true)`.execute(tx);
      if (!waiting) await openSpaces(tx, tenantId, [spaceId]);
    }
    await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status)
      values (${'kbr_kbshare_' + run}, ${tenantId}, ${vault}, 'manual', 'queued')`.execute(tx);
  });
  // One sync, as the Bridge of the source's sync user sends it.
  const bridge = 'brg_kbshare_' + run;
  const commit = 'c'.repeat(40);
  const job = await kb.claim(as('boss'), bridge);
  assert.ok(job);
  assert.equal(job.source_id, vault);
  const content = "---\nclassification: 公開\nshare:\n  - '" + wrong + "'\n---\n\n# 錯名\n\n分享寫錯了。\n";
  assert.equal(await kb.applyChanges(as('boss'), bridge, job.run_id, commit,
    folders.map((folder) => ({ op: 'upsert' as const, path: path(folder), content }))), folders.length);
  assert.equal(await kb.complete(as('boss'), bridge, job.run_id, 'succeeded', commit, null), true);

  const synced = (await sql<{ path: string; waiting: boolean; names: string[] }>`select d.path, s.awaiting_setup as waiting,
      d.unresolved_share as names from kb_docs d join kb_spaces s on s.tenant_id = d.tenant_id and s.id = d.space_id
    where d.tenant_id = ${tenantId} and d.source_id = ${vault}`.execute(admin)).rows;
  for (const folder of folders) {
    assert.deepEqual(synced.find((row) => row.path === path(folder)),
      { path: path(folder), waiting: folder === personalWaiting || folder === fresh, names: [wrong] }, 'the sync found the wrong name');
  }
  const toldAbout = async (folder: string) => {
    const owners = (await sql<{ owner_id: string }>`select owner_id from staff_messages where tenant_id = ${tenantId}
      and strpos(body, ${path(folder)}) > 0`.execute(admin)).rows.map((row) => row.owner_id);
    return everyone.filter((who) => owners.includes(people[who].id));
  };
  // Ming is written to because of the personal folder; the message also lists the public document, which ming can read.
  assert.deepEqual(await toldAbout(company), ['boss', 'alice', 'ming'], 'control: the core tier hears about a folder that is set up');
  assert.deepEqual(await toldAbout(personal), ['ming'], 'control: so does the owner of a personal folder');
  assert.deepEqual(await toldAbout(fresh), [], 'a folder this sync brought');
  assert.deepEqual(await toldAbout(personalWaiting), [], 'a waiting folder with an owner');
});

void test('the query that checks an upgrade counts the vectors of waiting folders, for a role that sees every row', async () => {
  const locked = await folderWith('升級檢查-' + run);
  const check = sql<{ sees_all_rows: boolean; vectors_in_waiting_folders: string }>`
    SELECT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS sees_all_rows,
      (SELECT count(*) FROM kb_chunks c
         JOIN kb_docs d ON d.tenant_id = c.tenant_id AND d.id = c.doc_id
         JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
         WHERE s.awaiting_setup) AS vectors_in_waiting_folders`;
  // A role under row-level security counts none although there is one: the first column tells the two apart.
  assert.deepEqual((await withKb(db, as('boss'), (tx) => check.execute(tx))).rows,
    [{ sees_all_rows: false, vectors_in_waiting_folders: '0' }]);
  const migration = readFileSync(new URL('../migrations/142-kb-awaiting-setup-lock.sql', import.meta.url), 'utf8');
  const clear = /^DELETE FROM kb_chunks[\s\S]*?;$/m.exec(migration)?.[0];
  assert.ok(clear, 'migration 142 removes the vectors of waiting folders');
  await assert.rejects(admin.transaction().execute(async (tx) => {
    // The folders of the other tests wait with a vector each.
    await sql`delete from kb_chunks c using kb_docs d, kb_spaces s where d.tenant_id = c.tenant_id and d.id = c.doc_id
      and s.tenant_id = d.tenant_id and s.id = d.space_id and s.awaiting_setup and d.id <> ${locked.docId}`.execute(tx);
    assert.deepEqual((await check.execute(tx)).rows, [{ sees_all_rows: true, vectors_in_waiting_folders: '1' }]);
    await sql.raw(clear).execute(tx);
    assert.deepEqual((await check.execute(tx)).rows, [{ sees_all_rows: true, vectors_in_waiting_folders: '0' }]);
    throw new Error('rolled back on purpose');
  }), /rolled back on purpose/);
});

/** FAKE: a channel made straight in the database, with `members` in it (who made it too, only when listed). `unitId`: the
 *  unit whose channel it is. */
async function channel(name: string, visibility: 'public' | 'private', by: Who, members: Who[], unitId: string | null = null) {
  const id = 'chn_kblock_' + name + '_' + randomUUID().replaceAll('-', '').slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level, unit_id)
      values (${id}, ${tenantId}, ${'FAKE ' + id}, ${visibility}, ${people[by].id}, 'internal', ${unitId})`.execute(tx);
    for (const who of members) {
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${tenantId}, ${id}, ${people[who].id}, ${who === by ? 'owner' : 'member'})`.execute(tx);
    }
  });
  await push([{ type: 'channel', id }]);
  return id;
}
const putChannel = (target: Folder, channelId: string) => call('boss', '/kb/sources/' + sourceId + '/spaces',
  { folder: target.folder, kind: 'channel', channel_id: channelId, classification: null });
const channelRow = async (target: Folder) => (await sql<{ kind: string; channel_id: string | null }>`select kind, channel_id
  from kb_spaces where tenant_id = ${tenantId} and id = ${target.spaceId}`.execute(admin)).rows[0];

void test('a folder is set into a channel in use only, and into a private one only while the caller is in it', async () => {
  // Boss made the first private channel and is no longer in it; the second one is in use no more.
  const left = await channel('left', 'private', 'boss', ['alice']);
  const archived = await channel('archived', 'private', 'boss', ['boss']);
  await sql`update channels set archived = true where tenant_id = ${tenantId} and id = ${archived}`.execute(admin);
  // The channel of a project that Alice is in and Boss is not: a core member reads its row (081) and is not among its members.
  const project = 'ou_kblock_' + run;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into org_units (id, tenant_id, kind, name, created_by)
      values (${project}, ${tenantId}, 'project', ${'FAKE ' + project}, ${people.boss.id})`.execute(tx);
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${tenantId}, ${project}, 'user', ${people.alice.id}, 'member', ${people.boss.id})`.execute(tx);
  });
  const unit = await channel('unit', 'private', 'boss', ['alice'], project);
  const shown = await withSession(db, as('boss'), (tx) =>
    sql`select 1 from channels where tenant_id = ${tenantId} and id = ${unit}`.execute(tx));
  assert.equal(shown.rows.length, 1, 'the database shows Boss the row');
  const kept = await channel('kept', 'private', 'boss', ['boss', 'alice']);
  const open = await channel('open', 'public', 'alice', ['alice']);
  for (const [name, channelId] of [['left', left], ['archived', archived], ['unit', unit]] as const) {
    const target = await folderWith('頻道-' + name + '-' + run, false);
    const refused = await putChannel(target, channelId);
    assert.equal(refused.status, 404, name + ': ' + refused.text);
    assert.deepEqual(JSON.parse(refused.text), { error: { code: 'NOT_FOUND', message: '找不到這筆記錄。', retryable: false } }, name);
    assert.deepEqual(await channelRow(target), { kind: 'tenant', channel_id: null }, name + ': nothing was written');
    assert.equal((await auditsOf(target)).length, 0, name + ': nothing was recorded');
  }
  // Control: a private channel the caller is in, and a public one they are not in, are taken as before.
  for (const [name, channelId] of [['kept', kept], ['open', open]] as const) {
    const target = await folderWith('頻道-' + name + '-' + run, false);
    const saved = await putChannel(target, channelId);
    assert.equal(saved.status, 200, name + ': ' + saved.text);
    assert.deepEqual(await channelRow(target), { kind: 'channel', channel_id: channelId }, name);
  }
  // Back in the first channel, the same setting goes through.
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${tenantId}, ${left}, ${people.boss.id}, 'member')`.execute(admin);
  await push([{ type: 'channel', id: left }]);
  const back = await folderWith('頻道-back-' + run, false);
  const saved = await putChannel(back, left);
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(await channelRow(back), { kind: 'channel', channel_id: left });
});

void test('a channel archived while the setting is on its way is not taken', async () => {
  const racing = await channel('racing', 'private', 'boss', ['boss']);
  const target = await folderWith('頻道-racing-' + run, false);
  const sent = await admin.transaction().execute(async (tx) => {
    await sql`update channels set archived = true where tenant_id = ${tenantId} and id = ${racing}`.execute(tx);
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid;
    const answer = putChannel(target, racing);
    let waited = false;
    for (let i = 0; i < 250 && !waited; i++) {
      waited = (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.length > 0;
      if (!waited) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { answer, waited };
  });
  const answer = await sent.answer;
  assert.equal(sent.waited, true, 'the setting waited for the archive to commit');
  assert.equal(answer.status, 404, answer.text);
  assert.deepEqual(await channelRow(target), { kind: 'tenant', channel_id: null }, 'nothing was written');
});

void test('a batch of folders is saved by a core member only, also when what prepares it asks nobody', async () => {
  const target = await folderWith('整批-' + run, false);
  let prepared = 0;
  let recorded = 0;
  // Straight to the service: both callers ask for themselves, so only a direct call shows what saveFolders asks.
  const save = (who: Who) => kb.saveFolders(as(who), sourceId, () => {
    prepared += 1;
    return Promise.resolve({ folders: [{ folder: target.folder,
      setting: { kind: 'tenant' as const, channel_id: null, owner_id: null, classification: 'confidential' as const } }],
    expectAwaiting: false, fromPreview: null, record: () => { recorded += 1; return Promise.resolve(); } });
  });
  const classification = async () => (await sql<{ classification: string | null }>`select classification from kb_spaces
    where tenant_id = ${tenantId} and id = ${target.spaceId}`.execute(admin)).rows[0].classification;
  const before = await classification();
  assert.notEqual(before, 'confidential');
  const isForbidden = (error: unknown) => error instanceof ApiError && error.code === 'FORBIDDEN';

  await assert.rejects(save('bob'), isForbidden, 'never a core member');
  try {
    const { answer, waited } = await during(tierOf('alice', 'inner'),
      () => save('alice').then(() => 'saved', (error: unknown) => isForbidden(error) ? 'forbidden' : error));
    assert.equal(answer, 'forbidden', 'moved to the inner tier while it was on its way');
    assert.ok(waited, 'the save waits for the change');
  } finally {
    await backToCore('alice');
  }
  assert.deepEqual([prepared, recorded, await classification()], [2, 0, before], 'nothing was written');

  // Control: the same batch from a core member is saved.
  const saved = await save('alice');
  assert.ok(saved !== null && typeof saved === 'object' && 'saved' in saved);
  assert.deepEqual([prepared, recorded, await classification()], [3, 1, 'confidential']);
});
