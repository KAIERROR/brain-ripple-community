import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import type { KbChange } from '@brain-ripple/contracts/kb';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import { openDb, sharedSyncDb } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { LinkBackfill } from '../src/kb-link-backfill.ts';
import { settled, TestAuthzSync } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

// An import writes many files at a time, a sync file by file. Both must leave the same knowledge base behind.
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const authz = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz();
const sync = new TestAuthzSync(db, authz, () => undefined);
const kb = new KbService(db, sync, () => undefined);
let statements = 0;
const countingDb = db.withPlugin({
  transformQuery: ({ node }) => { statements += 1; return node; },
  transformResult: ({ result }) => Promise.resolve(result),
});
const countingKb = new KbService(countingDb, sync, () => undefined);
/** What the server does by itself after a sync or an import: works out the links of every new text. */
const workOutLinks = (own = db) => new LinkBackfill(own, sharedSyncDb(), () => undefined).round();

const run = randomUUID().slice(0, 8);
const tenantId = 'tnt_kbbatch_' + run;
const people = {
  boss: { id: 'usr_kbbatch_boss_' + run, tier: 'core' },
  alice: { id: 'usr_kbbatch_alice_' + run, tier: 'core' },
  carol: { id: 'usr_kbbatch_carol_' + run, tier: 'outer' },
} as const;
const alice = { tenantId, userId: people.alice.id };
const team = '小組-' + run;
const commit = 'c'.repeat(40);
const wrote = { author: 'FAKE Writer', authored_at: '2026-01-02T03:04:05+08:00' };

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Import batches fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Import batches fixture', ${tenantId}, now())`.execute(tx);
    for (const person of Object.values(people)) {
      await tx.insertInto('user').values({ id: person.id, name: person.id, email: person.id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: person.id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${person.tier} where tenant_id = ${tenantId} and user_id = ${person.id}`.execute(tx);
    }
    await sql`insert into groups (id, tenant_id, name, created_by) values (${'grp_kbbatch_' + run}, ${tenantId}, ${team}, ${people.boss.id})`.execute(tx);
  });
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.equal(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]), true);
});
after(async () => {
  await db.destroy();
  await admin.destroy();
});

const upsert = (path: string, content: string): KbChange => ({ op: 'upsert', path, content, ...wrote });

/** A source of its own that Alice's Bridge brings. `spaces`: top folders that are set up already, with their level. */
async function newSource(spaces: Record<string, DataLevel | null> = {}) {
  const hex = randomUUID().replaceAll('-', '').slice(0, 16);
  const id = 'kbs_kbbatch_' + hex, bridge = 'brg_kbbatch_' + hex;
  const made = Object.entries(spaces).map(([folder, level]) => ({ folder, level, id: 'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24) }));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${id}, ${tenantId}, 'FAKE batches', ${'example/fake-batches-' + hex}, 'main', ${people.alice.id}, 60, ${people.boss.id})`.execute(tx);
    for (const space of made) {
      await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
        values (${space.id}, ${tenantId}, ${id}, ${space.folder}, 'tenant', ${space.level}, true)`.execute(tx);
    }
    if (made.length > 0) await openSpaces(tx, tenantId, made.map((space) => space.id));
  });
  for (const space of made) await sync.markPendingCommitted(tenantId, { type: 'kb_space', id: space.id });
  assert.equal(await sync.flush(tenantId, made.map((space) => ({ type: 'kb_space' as const, id: space.id }))), true);
  let round = 0;
  /** Sends these changes, each list as a request of its own; `finish` is the last request. `exclude`: what the Bridge
   *  leaves out; `resend`: whether it was asked for every file again. */
  const send = async (trigger: 'schedule' | 'manual' | 'import', requests: readonly (readonly KbChange[])[], service = kb,
    exclude: readonly string[] = []) => {
    round++;
    const runId = 'kbr_kbbatch_' + hex + '_' + String(round);
    await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status, requested_by)
      values (${runId}, ${tenantId}, ${id}, ${trigger}, 'queued', ${trigger === 'import' ? people.boss.id : null})`.execute(admin);
    const claimed = await service.claim(alice, bridge, exclude);
    assert.equal(claimed?.run_id, runId);
    const add = async (changes: readonly KbChange[]) => {
      assert.equal(await service.applyChanges(alice, bridge, runId, commit, changes), changes.length);
    };
    for (const changes of requests) await add(changes);
    const finish = (status: 'succeeded' | 'failed' = 'succeeded') =>
      service.complete(alice, bridge, runId, status, commit, status === 'failed' ? 'other' : null);
    return { runId, add, finish, resend: claimed.resend_all };
  };
  const bring = async (...args: Parameters<typeof send>) => {
    const sent = await send(...args);
    assert.equal(await sent.finish(), true);
    return sent.runId;
  };
  const docs = async () => (await sql<{ id: string; path: string; rev: number; links_rev: number }>`select id, path, rev, links_rev
    from kb_docs where tenant_id = ${tenantId} and source_id = ${id} order by path collate "C"`.execute(admin)).rows;
  return { id, send, bring, docs };
}

/** Everything a run leaves behind, with paths for ids. Left out: ids, and that a version came from a sync or an import. */
async function leftBehind(sourceId: string, runId: string) {
  const rows = async (query: ReturnType<typeof sql>) => (await query.execute(admin)).rows;
  return {
    docs: await rows(sql`select d.path, d.title, d.body, d.declared_level, d.data_level, d.archived, d.headings, d.share, d.commit,
        d.unresolved_share, d.rev, d.links_rev, d.seen_run = ${runId} as seen, p.folder
      from kb_docs d join kb_spaces p on p.tenant_id = d.tenant_id and p.id = d.space_id
      where d.tenant_id = ${tenantId} and d.source_id = ${sourceId} order by d.path collate "C"`),
    versions: await rows(sql`select d.path as doc, r.rev, r.path, r.title, r.body, r.declared_level, p.folder, r.author_id, r.author_name,
        case when r.authored_at = r.created_at then 'when it was written' else r.authored_at::text end as authored_at, r.commit
      from kb_revisions r join kb_docs d on d.tenant_id = r.tenant_id and d.id = r.doc_id
        join kb_spaces p on p.tenant_id = r.tenant_id and p.id = r.space_id
      where d.tenant_id = ${tenantId} and d.source_id = ${sourceId} order by d.path collate "C", r.rev`),
    shares: await rows(sql`select d.path, x.subject, x.subject_id, x.via from kb_doc_shares x
        join kb_docs d on d.tenant_id = x.tenant_id and d.id = x.doc_id
      where d.tenant_id = ${tenantId} and d.source_id = ${sourceId} order by d.path collate "C", x.subject, x.subject_id`),
    folders: await rows(sql`select f.path, p.folder from kb_folders f join kb_spaces p on p.tenant_id = f.tenant_id and p.id = f.space_id
      where f.tenant_id = ${tenantId} and f.source_id = ${sourceId} order by f.path collate "C"`),
    links: await linksOf(sourceId),
    spaces: await rows(sql`select folder, kind, classification, awaiting_setup from kb_spaces
      where tenant_id = ${tenantId} and source_id = ${sourceId} order by folder collate "C"`),
    run: await rows(sql`select status, error_kind, upserted, deleted, renamed, skipped, unresolved_shares, new_folders,
        (select jsonb_agg(item - 'doc_id') from jsonb_array_elements(unresolved_share_list) item) as unresolved
      from kb_sync_runs where tenant_id = ${tenantId} and id = ${runId}`),
  };
}
const linksOf = async (sourceId: string) => (await sql<{ path: string; ord: number; raw: string; target: string; target_key: string;
  anchor: string | null; leads_to: string | null }>`select d.path, l.ord, l.raw, l.target, l.target_key, l.anchor,
    (select t.path from kb_docs t where t.tenant_id = l.tenant_id and t.id = l.to_doc_id) as leads_to
  from kb_links l join kb_docs d on d.tenant_id = l.tenant_id and d.id = l.from_doc_id
  where d.tenant_id = ${tenantId} and d.source_id = ${sourceId} order by d.path collate "C", l.ord`.execute(admin)).rows;

/** Where the links of a source are in the table, and who wrote them: the same for one that was left alone. */
const placesOf = async (sourceId: string) => (await sql<{ place: string }>`select l.ctid::text || ' ' || l.xmin::text as place from kb_links l
    join kb_docs d on d.tenant_id = l.tenant_id and d.id = l.from_doc_id
  where d.tenant_id = ${tenantId} and d.source_id = ${sourceId} order by d.path collate "C", l.ord`.execute(admin)).rows.map((row) => row.place);

/** The same requests once as a sync and once as an import, each into a new source. */
async function bothWays(spaces: Record<string, DataLevel | null>, requests: readonly (readonly KbChange[])[]) {
  const synced = await newSource(spaces), imported = await newSource(spaces);
  const syncRun = await synced.bring('schedule', requests), importRun = await imported.bring('import', requests);
  await workOutLinks();
  const bySync = await leftBehind(synced.id, syncRun), byImport = await leftBehind(imported.id, importRun);
  assert.deepEqual(byImport, bySync);
  return { sourceId: imported.id, left: byImport };
}

void test('an import leaves what a sync of the same files leaves', async () => {
  const header = (...lines: string[]) => '---\n' + lines.join('\n') + '\n---\n\n';
  const files = [
    upsert('產品/介紹.md', header('title: 產品介紹', 'classification: 內部', 'share:', "  - 'user:" + people.carol.id + "@example.test'",
      "  - 'group:" + team + "'", "  - '#沒有這個頻道'", "  - 'user:nobody@example.test'")
      + '# 標題不是這個\n\n## 步驟 一\n\n[[規格]]、[[深層/更深/說明#步驟 一|說明]]、[[沒有這頁]]、[[同名]]\n\n'
      + '[價格](../產品/%E5%83%B9%E6%A0%BC.md#table) [外面](https://example.com/a.md) [[規格]]\n'),
    upsert('產品/規格.md', header('classification: public', 'archived: true') + '# 規格 "v1" \\ {a,b}\n\n內容，NULL\n'),
    upsert('產品/深層/更深/說明.md', '# 說明\n\n回到 [[介紹]]\n'),
    // The same name twice in one list stands for nobody; given once, as above, it is found.
    upsert('產品/價格.md', header("share: ['group:" + team + "', 'group:" + team + "']", 'classification: secret') + '沒有標題\n'),
    upsert('甲/同名.md', header('classification: public') + '# 甲\n'),
    upsert('乙/同名.md', header('classification: 機密') + '# 乙\n'),
    { op: 'upsert', path: 'README.md', content: '' } satisfies KbChange,
  ];
  const many = Array.from({ length: 230 }, (_, i) => upsert('大量/第' + String(i % 7) + '組/第' + String(i) + '頁.md',
    '# 第 ' + String(i) + ' 頁\n\n[[第' + String((i + 1) % 230) + '頁]] 和 [[規格]]\n'));
  const { left } = await bothWays({ 產品: null, 甲: 'confidential' }, [files, many.slice(0, 150), many.slice(150)]);
  // That the two are the same says nothing if both are empty.
  assert.deepEqual([left.docs.length, left.versions.length], [237, 237]);
  const from = (path: string) => left.links.filter((link) => link.path === path).map((link) => [link.raw, link.leads_to]);
  assert.deepEqual(from('產品/介紹.md'), [['規格', '產品/規格.md'], ['深層/更深/說明#步驟 一', '產品/深層/更深/說明.md'], ['沒有這頁', null],
    ['同名', null], ['規格', '產品/規格.md'], ['../產品/%E5%83%B9%E6%A0%BC.md#table', '產品/價格.md']]);
  assert.deepEqual(from('大量/第3組/第199頁.md'), [['第200頁', '大量/第4組/第200頁.md'], ['規格', '產品/規格.md']]);
  assert.deepEqual(left.shares, [
    { path: '產品/介紹.md', subject: 'group', subject_id: 'grp_kbbatch_' + run, via: 'sync' },
    { path: '產品/介紹.md', subject: 'user', subject_id: people.carol.id, via: 'sync' },
  ]);
});

void test('a path that comes twice in one import has both versions and the last text; renames and deletes count in order', async () => {
  const { sourceId, left } = await bothWays({ 產品: null }, [[
    upsert('產品/重複.md', '---\nclassification: internal\n---\n\n第一次 [[規格]]\n'),
    upsert('產品/規格.md', '# 規格\n'),
    upsert('產品/舊名.md', '# 舊名\n\n[[重複]]\n'),
    upsert('產品/丟掉.md', '# 丟掉\n\n[[規格]]\n'),
    upsert('產品/重複.md', '---\nclassification: secret\n---\n\n第二次 [[新名]] [[舊名]]\n'),
    { op: 'rename', from: '產品/舊名.md', path: '產品/新名.md', content: '# 新名\n\n[[重複]]\n', ...wrote },
    { op: 'delete', path: '產品/丟掉.md' },
    upsert('產品/最後.md', '[[丟掉]] [[新名]]\n'),
  ]]);
  assert.deepEqual(left.docs.map((doc) => (doc as { path: string }).path), ['產品/新名.md', '產品/最後.md', '產品/規格.md', '產品/重複.md']);
  const versions = (await sql<{ rev: number; body: string; declared_level: string; origin: string }>`select r.rev, r.body, r.declared_level, r.origin
    from kb_revisions r join kb_docs d on d.tenant_id = r.tenant_id and d.id = r.doc_id
    where d.tenant_id = ${tenantId} and d.source_id = ${sourceId} and d.path = '產品/重複.md' order by r.rev`.execute(admin)).rows;
  // The higher level of the second also holds for the first: it is the same document.
  assert.deepEqual(versions, [
    { rev: 1, body: '第一次 [[規格]]\n', declared_level: 'secret', origin: 'import' },
    { rev: 2, body: '第二次 [[新名]] [[舊名]]\n', declared_level: 'secret', origin: 'import' },
  ]);
  assert.deepEqual(left.links.filter((link) => link.path === '產品/重複.md').map((link) => [link.target, link.leads_to]),
    [['新名', '產品/新名.md'], ['舊名', null]]);
});

void test('an import that fails on the way leaves nothing of itself and goes through when sent again', async () => {
  const source = await newSource();
  const files = Array.from({ length: 230 }, (_, i) => upsert('資料/第' + String(i) + '頁.md', '[[第0頁]]\n'));
  const sent = await source.send('import', [files.slice(0, 200), files.slice(200)]);
  const name = 'kbbatch_stop_' + run;
  const state = async () => (await sql`select r.status, s.canonical, s.head_commit,
      (select count(*)::int from kb_docs d where d.tenant_id = s.tenant_id and d.source_id = s.id) as docs,
      (select count(*)::int from kb_spaces p where p.tenant_id = s.tenant_id and p.source_id = s.id) as spaces,
      (select count(*)::int from kb_folders f where f.tenant_id = s.tenant_id and f.source_id = s.id) as folders,
      (select count(*)::int from kb_sync_batches b where b.tenant_id = r.tenant_id and b.run_id = r.id) as batches
    from kb_sources s join kb_sync_runs r on r.tenant_id = s.tenant_id and r.source_id = s.id
    where s.tenant_id = ${tenantId} and s.id = ${source.id}`.execute(admin)).rows[0];
  const untouched = { status: 'running', canonical: 'github', head_commit: null, docs: 0, spaces: 0, folders: 0, batches: 2 };
  // Refuses one of the last files: the ones before it are written by then.
  await sql.raw(`create function ${name}() returns trigger language plpgsql as $$ begin
      if new.tenant_id = '${tenantId}' and new.path = '資料/第225頁.md' then raise exception 'stopped by the test'; end if;
      return new;
    end $$`).execute(admin);
  try {
    await sql.raw(`create trigger ${name} before insert on kb_revisions for each row execute function ${name}()`).execute(admin);
    await assert.rejects(sent.finish(), /stopped by the test/);
  } finally {
    await sql.raw(`drop function ${name}() cascade`).execute(admin);
  }
  assert.deepEqual(await state(), untouched);
  assert.equal(await sent.finish(), true);
  assert.deepEqual(await state(), { status: 'succeeded', canonical: 'postgres', head_commit: commit, docs: 230, spaces: 1, folders: 1, batches: 0 });
});

void test('an import into a source that was synced before: new versions, files that are gone removed, links by the same rule', async () => {
  const source = await newSource({ 產品: null });
  await source.bring('schedule', [[
    upsert('產品/留著.md', "---\nshare: ['user:" + people.carol.id + "@example.test']\n---\n\n[[兩份]] [[不見了]] [[後來才有]]\n"),
    upsert('產品/不見了.md', '# 不見了\n\n[[留著]]\n'),
    upsert('產品/舊的/兩份.md', '# 舊的那份\n'),
  ]]);
  await workOutLinks();
  assert.equal((await linksOf(source.id)).length, 4, 'control: the links of the sync are there');
  const first = new Map((await source.docs()).map((doc) => [doc.path, doc.id]));
  const keptId = first.get('產品/留著.md') ?? '';
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id, via)
    values (${tenantId}, ${keptId}, 'user', ${people.boss.id}, 'mention')`.execute(admin);
  const sharesOfKept = async () => (await sql<{ subject_id: string; via: string }>`select subject_id, via from kb_doc_shares
    where tenant_id = ${tenantId} and doc_id = ${keptId} order by via`.execute(admin)).rows;
  assert.deepEqual(await sharesOfKept(), [{ subject_id: people.boss.id, via: 'mention' }, { subject_id: people.carol.id, via: 'sync' }],
    'control: both are there before the import');
  await source.bring('import', [[
    upsert('產品/留著.md', '[[兩份]] [[不見了]] [[後來才有]]\n'),
    upsert('產品/新的/兩份.md', '# 新的那份\n'),
    upsert('產品/後來才有.md', '# 後來才有\n'),
  ]]);
  assert.deepEqual((await source.docs()).map((doc) => [doc.path, doc.id === first.get(doc.path), doc.rev, doc.links_rev]),
    [['產品/後來才有.md', false, 1, 0], ['產品/新的/兩份.md', false, 1, 0], ['產品/留著.md', true, 2, 1]]);
  assert.deepEqual(await linksOf(source.id), [], 'the links of the texts before the import are gone with them');
  const origins = (await sql<{ origin: string }>`select origin from kb_revisions where tenant_id = ${tenantId} and doc_id = ${keptId}
    order by rev`.execute(admin)).rows.map((row) => row.origin);
  assert.deepEqual(origins, ['sync', 'import']);
  // Two files had the name during the import. One of them is gone by the time the links are worked out.
  await workOutLinks();
  assert.deepEqual((await source.docs()).map((doc) => [doc.rev, doc.links_rev]), [[1, 1], [1, 1], [2, 2]]);
  assert.deepEqual((await linksOf(source.id)).map((link) => [link.path, link.target, link.leads_to]),
    [['產品/留著.md', '兩份', '產品/新的/兩份.md'], ['產品/留著.md', '不見了', null], ['產品/留著.md', '後來才有', '產品/後來才有.md']]);
  // The share the file no longer has is gone; one that a mention gave is not the file's to take.
  assert.deepEqual(await sharesOfKept(), [{ subject_id: people.boss.id, via: 'mention' }]);
});

void test('files that arrive after the import was read and before it has its lock are in it', async () => {
  const source = await newSource();
  const sent = await source.send('import', [[upsert('資料/先到.md', '[[後到]]\n')]]);
  const finished = await admin.transaction().execute(async (tx) => {
    // The lock that every tier change and removal takes. The files are read before it is asked for.
    await sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid;
    const answer = sent.finish();
    let waiting = false;
    for (let i = 0; i < 250 && !waiting; i++) {
      waiting = (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.length > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(waiting, 'the import waits for the lock');
    await sent.add([upsert('資料/後到.md', '# 後到\n')]);
    return { answer };
  });
  assert.equal(await finished.answer, true);
  await workOutLinks();
  assert.deepEqual((await linksOf(source.id)).map((link) => [link.path, link.leads_to]), [['資料/先到.md', '資料/後到.md']]);
  assert.equal((await source.docs()).length, 2);
});

/** How many statements the last request of a run with these changes sends, without those that push to the permission service. */
async function statementsOf(source: Awaited<ReturnType<typeof newSource>>, trigger: 'schedule' | 'import', changes: readonly KbChange[]) {
  const sent = await source.send(trigger, [changes], countingKb);
  statements = 0;
  assert.equal(await sent.finish(), true);
  return statements;
}
const pages = (count: number, links: number, text = '') => Array.from({ length: count }, (_, i) =>
  upsert('頁/第' + String(i) + '夾/第' + String(i) + '頁.md', text + Array.from({ length: links }, (_link, n) =>
    '[[第' + String((i + n) % count) + '頁]]').join(' ') + '\n'));

void test('more files in an import are not more statements, whether they are new or were there', async () => {
  const counts = { new: [] as number[], there: [] as number[] };
  for (const count of [40, 80]) {
    counts.new.push(await statementsOf(await newSource(), 'import', pages(count, 6)));
    const source = await newSource();
    await source.bring('schedule', [pages(count, 6)]);
    counts.there.push(await statementsOf(source, 'import', pages(count, 6, '改過 ')));
  }
  for (const [name, [few, many]] of Object.entries(counts)) {
    assert.ok(many - few <= 8, name + ': ' + String(few) + ' statements for 40 files, ' + String(many) + ' for 80');
  }
});

void test('more links in a document are not more statements, when they are written and when their page arrives', async () => {
  const written: number[] = [], resolved: number[] = [];
  for (const links of [5, 50]) {
    // Those of the tests before would be counted along, and so would the page that the last time round brought.
    await workOutLinks();
    const source = await newSource();
    const text = Array.from({ length: links }, (_, n) => '[[還沒有|' + String(n) + ']]').join(' ');
    await source.bring('schedule', [[upsert('頁/一.md', text + '\n')]]);
    statements = 0;
    await workOutLinks(countingDb);
    written.push(statements);
    resolved.push(await statementsOf(source, 'schedule', [upsert('頁/還沒有.md', '# 有了\n')]));
    const found = await linksOf(source.id);
    assert.deepEqual([found.length, new Set(found.map((link) => link.leads_to))], [links, new Set(['頁/還沒有.md'])]);
  }
  assert.ok(written[1] - written[0] <= 4, 'written: ' + written.join(' and '));
  assert.ok(resolved[1] - resolved[0] <= 4, 'resolved: ' + resolved.join(' and '));
});

void test('a sync does not write a link again whose page stays the same', async () => {
  const source = await newSource();
  await source.bring('schedule', [[upsert('頁/一.md', '[[二]] [[三]]\n'), upsert('頁/二.md', '# 二\n')]]);
  await workOutLinks();
  const [second, third] = await placesOf(source.id);
  await source.bring('schedule', [[upsert('頁/二.md', '# 二，改過\n'), upsert('頁/三.md', '# 三\n')]]);
  const [secondNow, thirdNow] = await placesOf(source.id);
  assert.equal(secondNow, second, 'the link to the page that was there is the same row');
  assert.notEqual(thirdNow, third, 'the link whose page is new was written');
  assert.deepEqual((await linksOf(source.id)).map((link) => link.leads_to), ['頁/二.md', '頁/三.md']);
});

void test('an import stops pushing after its time; what is left has no reader until the retry pushes it', async () => {
  const source = await newSource({ 頁: null });
  // Every document takes a second on this clock, and the import pushes for five.
  let time = 0;
  const slow = new KbService(db, new TestAuthzSync(db, {
    ...authz,
    syncKbDoc: async (...args: Parameters<typeof authz.syncKbDoc>) => {
      time += 1000;
      return authz.syncKbDoc(...args);
    },
  }, () => undefined, { now: () => time, retry: { off: 'the test looks at what is left before the retry' } }), () => undefined);
  const pendingIds = async () => new Set((await sql<{ object_id: string }>`select object_id from authz_sync
    where tenant_id = ${tenantId} and object_type = 'kb_doc' and synced_version < version`.execute(admin)).rows.map((row) => row.object_id));
  const readable = (id: string) => authz.canReadKbDoc(tenantId, people.alice.id, id);
  const files = Array.from({ length: 12 }, (_, i) => upsert('頁/第' + String(i) + '頁.md', '---\nclassification: public\n---\n\n內容\n'));
  await settled(admin, tenantId);
  await sync.withRetryPaused(async () => {
    await source.bring('import', [files], slow);
    const docs = await source.docs(), pending = await pendingIds();
    assert.equal(docs.length, 12, 'every file is written');
    const left = docs.filter((doc) => pending.has(doc.id));
    assert.equal(left.length, 7, 'five are pushed');
    for (const doc of docs) assert.equal(await readable(doc.id), !pending.has(doc.id), doc.path);
    const tree = JSON.stringify(await kb.tree(alice, 'person', source.id));
    for (const doc of docs) assert.equal(tree.includes(doc.id), !pending.has(doc.id), doc.path);
  });
  await settled(admin, tenantId);
  for (const doc of await source.docs()) assert.equal(await readable(doc.id), true, doc.path);
});

/** The marks of this source's documents: what the permission service has still to be sent. */
const marksOf = async (sourceId: string) => (await sql<{ path: string; version: string; waits: boolean }>`select d.path, a.version,
    a.synced_version < a.version as waits
  from authz_sync a join kb_docs d on d.tenant_id = a.tenant_id and d.id = a.object_id
  where a.tenant_id = ${tenantId} and a.object_type = 'kb_doc' and d.source_id = ${sourceId} order by d.path collate "C"`.execute(admin)).rows;
const refusing = new KbService(db, new TestAuthzSync(db, { ...authz, syncKbDoc: () => Promise.reject(new AuthzUnavailable()) },
  () => undefined, { retry: { off: 'the test looks at what is left before the retry' } }), () => undefined);

void test('a sync and an import mark their documents in the transaction that writes them', async () => {
  for (const trigger of ['schedule', 'import'] as const) {
    const source = await newSource({ 頁: null });
    await settled(admin, tenantId);
    await sync.withRetryPaused(async () => {
      await source.bring(trigger, [[upsert('頁/一.md', '# 一\n'), upsert('頁/二.md', '# 二\n'), upsert('頁/三.md', '# 三\n')]], refusing);
      assert.deepEqual(await marksOf(source.id), ['頁/一.md', '頁/三.md', '頁/二.md'].map((path) => ({ path, version: '1', waits: true })), trigger);
      // The transaction that wrote a row is on it. A push that is refused leaves neither row written again.
      const writers = (await sql<{ version: string; mark: string }>`select r.xmin::text as version, a.xmin::text as mark
        from kb_docs d join kb_revisions r on r.tenant_id = d.tenant_id and r.doc_id = d.id
          join authz_sync a on a.tenant_id = d.tenant_id and a.object_type = 'kb_doc' and a.object_id = d.id
        where d.tenant_id = ${tenantId} and d.source_id = ${source.id}`.execute(admin)).rows;
      assert.equal(writers.length, 3);
      for (const row of writers) assert.equal(row.mark, row.version, trigger + ': the mark and the version are of one transaction');
    });
    await settled(admin, tenantId);
  }
});

void test('when a document cannot be marked, nothing of the sync or the import is written, and it goes through when sent again', async () => {
  for (const trigger of ['schedule', 'import'] as const) {
    const source = await newSource({ 頁: null });
    const page = (level: DataLevel, text: string) => '---\nclassification: ' + level + '\n---\n\n' + text + '\n';
    await source.bring('schedule', [[upsert('頁/一.md', page('public', '原來的')), upsert('頁/二.md', page('public', '第二頁'))]]);
    await settled(admin, tenantId);
    const state = async () => (await sql`select r.status, s.canonical, (select jsonb_agg(jsonb_build_array(d.path, d.body, d.data_level, d.rev,
          (select count(*) from kb_revisions v where v.tenant_id = d.tenant_id and v.doc_id = d.id)) order by d.path collate "C")
        from kb_docs d where d.tenant_id = s.tenant_id and d.source_id = s.id) as docs
      from kb_sources s join kb_sync_runs r on r.tenant_id = s.tenant_id and r.source_id = s.id
      where s.tenant_id = ${tenantId} and s.id = ${source.id} order by r.created_at desc limit 1`.execute(admin)).rows[0];
    const sent = await source.send(trigger, [[upsert('頁/一.md', page('secret', '改過的')), upsert('頁/二.md', page('public', '第二頁')),
      upsert('頁/三.md', page('public', '第三頁'))]]);
    const before = { status: 'running', canonical: 'github', docs: [['頁/一.md', '原來的\n', 'public', 1, 1], ['頁/二.md', '第二頁\n', 'public', 1, 1]] };
    assert.deepEqual(await state(), before, 'control: ' + trigger);
    // The counter of one document is at its end, so that its next mark is an error of the database.
    const id = (await source.docs())[0].id;
    const setMark = (version: string) => sql`update authz_sync set version = ${version}::bigint, synced_version = ${version}::bigint
      where tenant_id = ${tenantId} and object_type = 'kb_doc' and object_id = ${id}`.execute(admin);
    const [{ version }] = await marksOf(source.id);
    await setMark('9223372036854775807');
    try {
      await assert.rejects(sent.finish(), { code: '22003' });
      assert.deepEqual(await state(), before, trigger);
      assert.deepEqual((await marksOf(source.id)).filter((mark) => mark.waits), [], 'nor is another document marked');
    } finally {
      await setMark(version);
    }
    assert.equal(await sent.finish(), true);
    // An import gives every file one version of its own, also a file whose text stayed the same; a sync only what changed.
    const same = trigger === 'import' ? 2 : 1;
    assert.deepEqual(await state(), { status: 'succeeded', canonical: trigger === 'import' ? 'postgres' : 'github',
      docs: [['頁/一.md', '改過的\n', 'secret', 2, 2], ['頁/三.md', '第三頁\n', 'public', 1, 1], ['頁/二.md', '第二頁\n', 'public', same, same]] }, trigger);
    await settled(admin, tenantId);
  }
});

void test('an import that is undone for a file above the level of a personal space marks nothing', async () => {
  const source = await newSource({ 個人: null });
  await sql`update kb_spaces set kind = 'personal', owner_id = ${people.carol.id} where tenant_id = ${tenantId} and source_id = ${source.id}`.execute(admin);
  await source.bring('schedule', [[upsert('個人/原有.md', '---\nclassification: public\n---\n\n原來的\n')]]);
  await settled(admin, tenantId);
  const marks = async () => (await sql`select object_type, object_id, version, synced_version from authz_sync
    where tenant_id = ${tenantId} order by object_type, object_id`.execute(admin)).rows;
  const before = await marks();
  const runId = await source.bring('import', [[upsert('個人/原有.md', '---\nclassification: public\n---\n\n改過的\n'),
    upsert('個人/太高.md', '---\nclassification: secret\n---\n\n內容\n')]], refusing);
  const ended = (await sql`select status, error_kind from kb_sync_runs where tenant_id = ${tenantId} and id = ${runId}`.execute(admin)).rows[0];
  assert.deepEqual(ended, { status: 'failed', error_kind: 'import_above_owner_level' }, 'control');
  assert.deepEqual(await marks(), before);
});

const open = (text: string) => '---\nclassification: public\n---\n\n' + text + '\n';
/** More links than go to the database in one statement, so that there are first, middle and last ones. */
const numbered = Array.from({ length: 2345 }, (_, n) => String(n));

void test('the links of a sync and of an import are those that a page gets when it is linked again by itself', async () => {
  const files = [
    upsert('頁/從.md', open('[[規格]] [[規格]] [[規格# ]] [[規格#步驟|叫法]] [表](../頁/%E8%A6%8F%E6%A0%BC.md#table) [[同名]] [[沒有]]\n\n'
      + numbered.map((n) => '[[規格#' + n + ']]').join(' '))),
    upsert('頁/規格.md', open('# 規格\n\n[[從]]')),
    upsert('頁/甲/同名.md', open('# 甲')),
    upsert('頁/乙/同名.md', open('# 乙')),
  ];
  for (const trigger of ['schedule', 'import'] as const) {
    const source = await newSource({ 頁: null });
    await source.bring(trigger, [files]);
    await settled(admin, tenantId);
    await workOutLinks();
    const together = await linksOf(source.id);
    const from = together.filter((link) => link.path === '頁/從.md');
    assert.deepEqual(from.map((link) => link.ord), from.map((_, index) => index), trigger);
    assert.deepEqual(from.slice(0, 7).map((link) => [link.raw, link.target_key, link.anchor, link.leads_to]), [
      ['規格', '規格', null, '頁/規格.md'], ['規格', '規格', null, '頁/規格.md'], ['規格#', '規格', '', '頁/規格.md'],
      ['規格#步驟', '規格', '步驟', '頁/規格.md'], ['同名', '同名', null, null], ['沒有', '沒有', null, null], ['規格#0', '規格', '0', '頁/規格.md'],
    ], trigger);
    assert.deepEqual(from.slice(6, -1).map((link) => link.anchor), numbered, trigger);
    assert.deepEqual([from.at(-1)?.raw, from.at(-1)?.leads_to], ['../頁/%E8%A6%8F%E6%A0%BC.md#table', '頁/規格.md'], trigger);
    // As after a save whose links could not be built: the next one to open a page builds its links again.
    await sql`update kb_docs set links_rev = rev - 1 where tenant_id = ${tenantId} and source_id = ${source.id}`.execute(admin);
    for (const doc of await source.docs()) assert.ok(await kb.detail(alice, 'person', doc.id), doc.path);
    for (const doc of await source.docs()) assert.equal(doc.links_rev, doc.rev, doc.path);
    assert.deepEqual(await linksOf(source.id), together, trigger);
  }
});

void test('every link to a page follows it when it arrives and when its name is there twice, also the last link', async () => {
  const source = await newSource({ 頁: null });
  const leads = async () => {
    const links = await linksOf(source.id);
    assert.equal(links.length, numbered.length);
    return [...new Set(links.map((link) => link.leads_to))];
  };
  await source.bring('schedule', [[upsert('頁/從.md', open(numbered.map((n) => '[[後來#' + n + ']]').join(' ')))]]);
  await workOutLinks();
  assert.deepEqual(await leads(), [null]);
  await source.bring('schedule', [[upsert('頁/後來.md', open('# 後來'))]]);
  assert.deepEqual(await leads(), ['頁/後來.md']);
  await source.bring('schedule', [[upsert('頁/別處/後來.md', open('# 另一份'))]]);
  assert.deepEqual(await leads(), [null]);
});

void test('a sync and an import let other requests go first every few steps', async (t) => {
  let time = performance.now();
  await workOutLinks();
  for (const [trigger, steps] of [['schedule', 200], ['import', 400], ['links', 200]] as const) {
    const source = await newSource();
    const sent = await source.send(trigger === 'import' ? 'import' : 'schedule', [pages(100, 1)], refusing);
    if (trigger === 'links') assert.equal(await sent.finish(), true);
    await sync.withRetryPaused(async () => {
      // On this clock a millisecond goes by each time it is looked at, so what counts is steps and not how fast they are.
      time = Math.max(time, performance.now());
      let looks = 0, sinceOthers = 0, longest = 0, finished = false;
      const clock = t.mock.method(performance, 'now', () => {
        looks += 1;
        sinceOthers += 1;
        longest = Math.max(longest, sinceOthers);
        time += 1;
        return time;
      });
      const others = () => {
        sinceOthers = 0;
        if (!finished) setImmediate(others);
      };
      setImmediate(others);
      try {
        if (trigger === 'links') await workOutLinks();
        else assert.equal(await sent.finish(), true);
      } finally {
        finished = true;
        clock.mock.restore();
      }
      // A step for each file and each link, in each loop over them.
      assert.ok(looks >= steps, trigger + ' looked at the clock ' + String(looks) + ' times');
      assert.ok(longest <= 20, trigger + ' went on for ' + String(longest) + ' steps');
    });
    await settled(admin, tenantId);
  }
});

const versions = async (source: Awaited<ReturnType<typeof newSource>>) =>
  (await source.docs()).map((doc) => [doc.path, doc.rev, doc.links_rev]);

void test('a sync that changes only who a file is shared with leaves its links alone', async () => {
  const source = await newSource({ 頁: null });
  const page = (reader: string) => upsert('頁/從.md', "---\nshare: ['" + reader + "']\n---\n\n[[到]] [[沒有]]\n");
  const sharedWith = async () => (await sql<{ subject: string }>`select x.subject from kb_doc_shares x
    join kb_docs d on d.tenant_id = x.tenant_id and d.id = x.doc_id
    where d.tenant_id = ${tenantId} and d.source_id = ${source.id}`.execute(admin)).rows.map((row) => row.subject);
  await source.bring('schedule', [[page('user:' + people.carol.id + '@example.test'), upsert('頁/到.md', '# 到\n')]]);
  await workOutLinks();
  const before = { versions: await versions(source), places: await placesOf(source.id) };
  assert.deepEqual([before.versions, before.places.length, await sharedWith()],
    [[['頁/到.md', 1, 1], ['頁/從.md', 1, 1]], 2, ['user']], 'control');
  await source.bring('schedule', [[page('group:' + team)]]);
  assert.deepEqual(await sharedWith(), ['group']);
  assert.deepEqual({ versions: await versions(source), places: await placesOf(source.id) }, before);
});

void test('files that come again because fewer are left out keep their links', async () => {
  const source = await newSource();
  const files = [upsert('頁/從.md', '[[到]] [[計畫]]\n'), upsert('頁/到.md', '# 到\n')];
  assert.equal(await (await source.send('schedule', [files], kb, ['計畫.md'])).finish(), true);
  await workOutLinks();
  const [first] = await placesOf(source.id);
  assert.deepEqual((await linksOf(source.id)).map((link) => link.leads_to), ['頁/到.md', null], 'control');
  const again = await source.send('schedule', [[...files, upsert('頁/計畫.md', '# 計畫\n')]]);
  assert.equal(again.resend, true, 'control: every file is asked for again');
  assert.equal(await again.finish(), true);
  // The page that was left out has come, so the link to it leads there now.
  assert.deepEqual((await linksOf(source.id)).map((link) => link.leads_to), ['頁/到.md', '頁/計畫.md']);
  assert.equal((await placesOf(source.id)).at(0), first);
  assert.deepEqual(await versions(source), [['頁/到.md', 1, 1], ['頁/從.md', 1, 1], ['頁/計畫.md', 1, 0]]);
});

void test('a new text takes its links and their backlinks away at once, and its own come when they are worked out', async () => {
  for (const trigger of ['schedule', 'import'] as const) {
    const source = await newSource({ 頁: null });
    const files = (name: string) => [upsert('頁/從.md', open('[[' + name + ']]')), upsert('頁/新.md', open('# 新')), upsert('頁/舊.md', open('# 舊'))];
    /** Where the link leads, and who links to the new page and to the old one. */
    const seen = async () => {
      await settled(admin, tenantId);
      const backlinks = async (path: string) => {
        const page = await kb.detail(alice, 'person', (await source.docs()).find((doc) => doc.path === path)?.id ?? '');
        assert.ok(page, path);
        return page.backlinks.map((doc) => doc.path);
      };
      return [(await linksOf(source.id)).map((link) => link.leads_to), await backlinks('頁/新.md'), await backlinks('頁/舊.md')];
    };
    await source.bring('schedule', [files('舊')]);
    await workOutLinks();
    assert.deepEqual(await seen(), [['頁/舊.md'], [], ['頁/從.md']], 'control: ' + trigger);
    await source.bring(trigger, [files('新')]);
    assert.deepEqual(await seen(), [[], [], []], trigger);
    await workOutLinks();
    assert.deepEqual(await seen(), [['頁/新.md'], ['頁/從.md'], []], trigger);
  }
});

const untouched = { failures: [3, 3], versions: [['頁/到.md', 1, 0], ['頁/從.md', 1, 0]], links: [] };
/** A source with a link whose documents have failed three times, so that the work leaves them alone. */
async function givenUp() {
  const source = await newSource();
  await source.bring('schedule', [[upsert('頁/從.md', '[[到]]\n'), upsert('頁/到.md', '# 到\n')]]);
  await sql`insert into kb_link_attempts (tenant_id, doc_id, kind, rev, failures, error_code)
    select tenant_id, id, 'link', rev, 3, 'write_failed' from kb_docs where tenant_id = ${tenantId} and source_id = ${source.id}`.execute(admin);
  /** What is there after the work had its turn: the failures, the versions, and where the link leads. */
  const left = async () => {
    await workOutLinks();
    const failures = (await sql<{ failures: number }>`select a.failures from kb_link_attempts a
      join kb_docs d on d.tenant_id = a.tenant_id and d.id = a.doc_id
      where d.tenant_id = ${tenantId} and d.source_id = ${source.id}`.execute(admin)).rows.map((row) => row.failures);
    return { failures, versions: await versions(source), links: (await linksOf(source.id)).map((link) => link.leads_to) };
  };
  assert.deepEqual(await left(), untouched, 'control: nothing is tried by itself');
  return { ...source, left };
}

void test('links that failed three times are tried again after the next sync that goes through, also one without a change', async () => {
  for (const trigger of ['schedule', 'manual'] as const) {
    const source = await givenUp();
    await source.bring(trigger, [[]]);
    assert.deepEqual(await versions(source), untouched.versions, 'the sync itself works out no link and does not say so');
    assert.deepEqual(await source.left(), { failures: [], versions: [['頁/到.md', 1, 1], ['頁/從.md', 1, 1]], links: ['頁/到.md'] }, trigger);
  }
});

void test('neither a sync that fails nor one of another source is a new try for links that failed three times', async () => {
  const source = await givenUp(), other = await newSource();
  await other.bring('schedule', [[]]);
  assert.deepEqual(await source.left(), untouched, 'after a sync of another source');
  assert.equal(await (await source.send('schedule', [[]])).finish('failed'), true);
  assert.deepEqual(await source.left(), untouched, 'after a sync that failed');
});

void test('a sync that is still going on when its source is an imported one is no new try for links that failed', async () => {
  const source = await givenUp();
  const sent = await source.send('schedule', [[]]);
  await sql`update kb_sources set canonical = 'postgres', imported_at = now(), imported_commit = ${commit}
    where tenant_id = ${tenantId} and id = ${source.id}`.execute(admin);
  const ended = await sent.finish();
  assert.deepEqual([await source.left(), ended], [untouched, false]);
});
