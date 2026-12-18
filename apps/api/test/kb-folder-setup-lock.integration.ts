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
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { AuthzUnavailable } from '../src/authz.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { KbService, withKb } from '../src/kb.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { TestAuthzSync } from './fga-test.ts';
import { fakeSourceEmailKey, openSpaces, previewingMemoryAuthz, saveSpace } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;

// A permission call that fails is answered like a denial, so a red test needs to show which of the two it was. The client
// keeps only the text of a network error, not its code, and that text can hold an address: print nothing but these words.
const knownReasons = ['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EADDRNOTAVAIL', 'EMFILE', 'ENOTFOUND',
  'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'socket hang up', 'stream has been aborted', 'timed out', 'timeout'];

function printAuthzFailure(operation: string, error: unknown) {
  const layers = [error, error instanceof Error ? error.cause : undefined].filter((layer) => layer instanceof Error);
  const status = layers.map((layer) => 'statusCode' in layer ? layer.statusCode : undefined).find((value) => typeof value === 'number');
  const reason = knownReasons.find((known) => layers.some((layer) => layer.message.includes(known))) ?? 'no known code';
  console.log('authz call failed: ' + operation + ', ' + layers.map((layer) => layer.name).join(' < ') + ', '
    + (status === undefined ? reason : 'HTTP ' + String(status)));
}

const sync = new TestAuthzSync(db, fgaUrl
  ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN, onError: printAuthzFailure })
  : previewingMemoryAuthz(), () => undefined);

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
  for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, objects), true);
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
  const notes = await folderWith('小組-王小明-' + run);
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

void test('handing a folder to its owner takes no ceiling; the answer does not tell how secret the notes are', async () => {
  for (const [declared, name] of [['public', '甲'], ['secret', '乙']] as const) {
    // The name does not say the level: "secret" in a path is on the AI exclusion list, which is not what this is about.
    const target = await folderWith('王小明等級' + name + '-' + run);
    await sql`update kb_docs set declared_level = ${declared} where tenant_id = ${tenantId} and id = ${target.docId}`.execute(admin);
    const toMing = { kind: 'personal', owner_id: people.ming.id };
    for (const who of ['alice', 'boss'] as const) {
      assert.equal((await setup(who, target, { ...toMing, max_level: 'internal' })).status, 403, who + declared);
    }
    assert.deepEqual([await spaceRow(target), await auditsOf(target), await told(target)],
      [{ kind: 'tenant', owner_id: null, awaiting_setup: true }, [], []], declared);
    // null is what it has now, so nothing is asked; without a ceiling the folder goes to its owner.
    assert.equal((await setup('alice', target, { ...toMing, max_level: null })).status, 200, declared);
    assert.deepEqual(await spaceRow(target), { kind: 'personal', owner_id: people.ming.id, awaiting_setup: false }, declared);
    // Ming belongs to the inner tier. The owner of a personal folder reads it at any level (migration 142).
    assert.deepEqual(await waysIn('ming', target), allWays, declared);
  }
  // Who opens a folder to others decides about its documents anyway: there the ceiling still answers 409.
  const open = await folderWith('公開等級-' + run);
  await sql`update kb_docs set declared_level = 'secret' where tenant_id = ${tenantId} and id = ${open.docId}`.execute(admin);
  assert.equal((await setup('alice', open, { kind: 'tenant', max_level: 'internal' })).status, 409);
  assert.equal((await spaceRow(open)).awaiting_setup, true);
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
  'br_authz_kb_doc', 'br_departed_export', 'br_kb_can_edit', 'br_kb_can_manage', 'br_kb_can_place', 'br_kb_can_purge',
  'br_kb_can_read', 'br_kb_can_read_revision', 'br_kb_docs_organize_guard', 'br_kb_due_personal_spaces',
  'br_kb_frozen_personal_spaces', 'br_kb_move_revision_space', 'br_kb_personal_purge_tenants', 'br_kb_purge',
  'br_kb_purge_personal_space', 'br_kb_revision_level', 'br_kb_revision_level_raise', 'br_kb_set_share_links',
  // A preview of a first setting: numbers and hashes about a waiting folder, for the core tier only; and the locks of
  // applying one, which answer nothing.
  'br_kb_lock_preview_places', 'br_kb_setup_preview_acls', 'br_kb_setup_preview_docs', 'br_kb_setup_preview_people',
  'br_kb_setup_folders', 'br_kb_share_on_mention', 'br_kb_share_revoke', 'br_kb_share_to_company',
  'br_kb_user_can_read', 'br_remove_member_rows',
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
