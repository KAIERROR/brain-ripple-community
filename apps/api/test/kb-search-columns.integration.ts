import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { after, afterEach, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { KbChange } from '@brain-ripple/contracts/kb';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { openDb } from '../src/db.ts';
import type { Database } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { TestAuthzSync } from './fga-test.ts';
import { admin, catchUp, cleanUp, db, doc, folder, newSource, people, setUp, tearDown, tenantId } from './kb-link-repairs-world.ts';
import type { Who } from './kb-link-repairs-world.ts';
import { previewingMemoryAuthz } from './kb-space-fixture.ts';

// The two columns that the search reads, search_text and grams (219): right after every way a title or a text is written,
// left alone by everything else. The permission service allows every document of the company here.
const authz = Object.assign(previewingMemoryAuthz(), { listReadableKbDocs: async (tenant: string) =>
  (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenant}`.execute(admin)).rows.map((row) => row.id) });
const sync = new TestAuthzSync(db, authz, () => undefined, { retry: { off: 'nothing here waits for the permission service' } });
const kb = new KbService(db, sync, () => undefined);

before(async () => {
  await setUp();
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.equal(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]), true);
});
afterEach(cleanUp);
after(tearDown);

const session = (who: Who) => ({ tenantId: people[who].tenant, userId: people[who].id });
const nothing = () => Promise.resolve();
const text = sql`title || chr(10) || body`;

/** Every document of the company has the columns of its own text, and these are the ones that are found by `word`. */
async function finds(word: string, expected: readonly string[], step: string) {
  const { rows } = await sql<{ id: string; fits: boolean | null; found: boolean | null }>`select id,
      search_text = lower(${text}) and grams = br_kb_bigrams(${text}) as fits,
      search_text like ${'%' + word + '%'} and grams @> br_kb_bigrams(${word}) as found
    from kb_docs where tenant_id = ${tenantId} order by id`.execute(admin);
  assert.deepEqual(rows.filter((row) => row.fits !== true).map((row) => row.id), [], step + ': the columns fit the text');
  assert.deepEqual(rows.filter((row) => row.found === true).map((row) => row.id), expected.toSorted(), step + ': found by ' + word);
}

void test('a document is found by its text after an edit, a restore, a new name and a move', async () => {
  const place = await folder(await newSource(), 'tenant');
  const target = await doc(place, { name: 'walrus', caughtUp: true }); // lower case, as a title from a file name: a new name changes it
  const linking = await doc(place, { body: 'FAKE [[Walrus]]' });
  await catchUp(linking, [{ key: 'walrus', to: target }]);
  await finds('walrus', [target, linking], 'a new document');

  const saved = await kb.saveDoc(session('bob'), target, { base_rev: 2, body: 'FAKE Pelican 鵜鶘' }, nothing);
  assert.equal(saved.status, 'saved');
  await finds('pelican 鵜鶘', [target], 'an edit');
  assert.equal((await kb.saveDoc(session('bob'), target, { base_rev: 3, restore: 2 }, nothing)).status, 'saved');
  await finds('pelican', [], 'a restore');

  const path = (name: string) => place.name + '/' + name + '.md';
  const renamed = await kb.renameDoc(session('bob'), target, { base_rev: 4, path: path('Ostrich') }, nothing);
  assert.deepEqual(renamed.status === 'saved' && renamed.updated, [linking]);
  await finds('ostrich', [target, linking], 'a new name, and the link that follows it');
  await catchUp(target);
  await catchUp(linking, [{ key: 'ostrich', to: target }]);
  const moved = await kb.moveDoc(session('bob'), target, { base_rev: 5, space_id: place.space, path: path('Gazelle') }, nothing);
  assert.deepEqual(moved.status === 'saved' && moved.updated, [linking]);
  await finds('gazelle', [target, linking], 'a move with a new name');
  await finds('ostrich', [], 'the name before');
});

void test('a copy for the company is found by the text it was shared with last', async () => {
  const source = await newSource();
  const mine = await doc(await folder(source, 'personal', ['bob']), { name: 'Mine', body: 'FAKE Walrus', caughtUp: true });
  const company = await folder(source, 'tenant');
  const share = async () => {
    const shared = await kb.shareToCompany(session('bob'), mine, { space_id: company.space, data_level: 'internal' }, nothing);
    assert.ok(shared.status === 'shared' && shared.changed);
    return shared;
  };
  const copy = await share();
  assert.equal(copy.created, true);
  await finds('walrus', [mine, copy.copy_id], 'the first time');
  assert.equal((await kb.saveDoc(session('bob'), mine, { base_rev: 2, body: 'FAKE Pelican' }, nothing)).status, 'saved');
  await finds('pelican', [mine], 'before it is shared again');
  assert.equal((await share()).created, false);
  await finds('pelican', [mine, copy.copy_id], 'the second time');
});

void test('files of a sync and of an import are found by the text that came last', async () => {
  const source = await newSource();
  await sql`update kb_sources set canonical = 'github', imported_at = null, imported_commit = null
    where tenant_id = ${tenantId} and id = ${source}`.execute(admin);
  const commit = 'c'.repeat(40);
  const file = (name: string, content: string): KbChange =>
    ({ op: 'upsert', path: 'FAKE/' + name + '.md', content, author: 'FAKE Writer', authored_at: '2026-01-02T03:04:05+08:00' });
  const bring = async (trigger: 'schedule' | 'import', changes: readonly KbChange[]) => {
    const run = 'kbr_kbsearch_' + randomUUID().replaceAll('-', '').slice(0, 16);
    await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status, requested_by)
      values (${run}, ${tenantId}, ${source}, ${trigger}, 'queued', ${trigger === 'import' ? people.boss.id : null})`.execute(admin);
    assert.equal((await kb.claim(session('boss'), 'brg_kbsearch'))?.run_id, run);
    assert.equal(await kb.applyChanges(session('boss'), 'brg_kbsearch', run, commit, changes), changes.length);
    assert.equal(await kb.complete(session('boss'), 'brg_kbsearch', run, 'succeeded', commit, null), true);
    const { rows } = await sql<{ status: string }>`select status from kb_sync_runs where tenant_id = ${tenantId} and id = ${run}`.execute(admin);
    assert.deepEqual(rows, [{ status: 'succeeded' }]);
  };
  const named = async (...names: string[]) => (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId}
    and source_id = ${source} and path = any(${names.map((name) => 'FAKE/' + name + '.md')}::text[])`.execute(admin)).rows.map((row) => row.id);

  await bring('schedule', [file('one', 'Walrus'), file('two', 'Walrus')]);
  await finds('walrus', await named('one', 'two'), 'a sync of new files');
  await bring('schedule', [file('one', 'Pelican')]);
  await finds('walrus', await named('two'), 'a sync of a file that was there');
  await finds('pelican', await named('one'), 'a sync of a file that was there');
  await bring('import', [file('one', 'Ostrich'), file('two', 'Walrus'), file('three', 'Ostrich')]);
  assert.equal((await named('one', 'two', 'three')).length, 3);
  await finds('pelican', [], 'an import of a file that was there');
  await finds('ostrich', await named('one', 'three'), 'an import');
});

void test('what a statement writes into the columns itself does not stay', async () => {
  const place = await folder(await newSource(), 'tenant');
  const id = await doc(place, { name: 'Walrus' });
  const change = (set: ReturnType<typeof sql>) => sql`update kb_docs set ${set} where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  await change(sql`search_text = 'pelican'`);
  await finds('walrus', [id], 'search_text alone');
  await change(sql`grams = '{pe,el}'`);
  await finds('walrus', [id], 'grams alone');
  await change(sql`title = 'Ostrich', search_text = 'pelican', grams = null`);
  await finds('ostrich', [id], 'a new title with other columns');
  await change(sql`title = 'Gazelle'`);
  await finds('gazelle', [id], 'a new title alone');
  const other = 'kbd_kbsearch_' + randomUUID().replaceAll('-', '').slice(0, 16);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, search_text, grams)
    values (${other}, ${tenantId}, ${place.source}, ${place.space}, ${place.name + '/other.md'}, 'Walrus', 'FAKE', 'internal', 'internal',
      ${'a'.repeat(40)}, 'pelican', '{pe,el}')`.execute(admin);
  await finds('walrus', [other], 'a new document with other columns');
});

void test('a change of anything but the title and the text works out nothing', async () => {
  const id = await doc(await folder(await newSource(), 'tenant'), { name: 'Walrus' });
  await admin.transaction().execute(async (tx) => {
    await sql`set local track_functions = 'pl'`.execute(tx);
    const calls = async () => (await sql<{ calls: number }>`select calls::int from pg_stat_xact_user_functions
      where funcname = 'br_kb_docs_search_columns'`.execute(tx)).rows.at(0)?.calls ?? 0;
    await sql`update kb_docs set declared_level = 'public', data_level = 'public', path = path || '.md', rev = rev + 1, updated_at = now()
      where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
    assert.equal(await calls(), 0, 'a level, a path and a version do not run the trigger');
    await sql`update kb_docs set body = 'FAKE Pelican' where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
    assert.equal(await calls(), 1, 'a text does, so the count counts');

    // Something else in the columns shows whether they are worked out again.
    await sql`set local session_replication_role = replica`.execute(tx);
    await sql`update kb_docs set search_text = 'as it was', grams = '{as}' where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
    await sql`set local session_replication_role = origin`.execute(tx);
    const same = (await sql`update kb_docs set title = title, body = body where tenant_id = ${tenantId} and id = ${id}
      returning search_text, grams`.execute(tx)).rows;
    assert.deepEqual(same, [{ search_text: 'as it was', grams: ['as'] }], 'the same title and text again');
  });
});

// UPDATE OF goes by the columns that a statement names. A trigger that changes the title or the text on its own, before
// the one of 219, would leave the columns behind. Say here for every new one that it does not.
void test('no trigger before a document is written changes its title or its text', async () => {
  const { rows } = await sql<{ name: string; writes: boolean }>`select t.tgname::text as name, p.prosrc ~* '\\mnew\\.(title|body)\\s*:?=[^=]' as writes
    from pg_trigger t join pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'kb_docs'::regclass and not t.tgisinternal and t.tgtype & 2 = 2 order by t.tgname collate "C"`.execute(admin);
  assert.deepEqual(rows, [
    'kb_docs_departed_rev_insert', 'kb_docs_departed_rev_update', // 201: refuse, or leave the row as it is
    'kb_docs_hold_insert', 'kb_docs_hold_update', // 198: held and held_since
    'kb_docs_move_channel_guard', // 210: refuses, or leaves the row as it is
    'kb_docs_organize_guard', // 098: trashed_at and trashed_by
    'kb_docs_search_insert', 'kb_docs_search_update', // 219: the two columns; after all the others
  ].map((name) => ({ name, writes: false })));
});

void test('documents have the index of their folder and their key, and none of letter pairs', async () => {
  const { rows } = await sql<{ name: string }>`select indexname::text as name from pg_indexes
    where schemaname = 'public' and tablename = 'kb_docs' order by indexname collate "C"`.execute(admin);
  const names = rows.map((row) => row.name);
  assert.deepEqual(['kb_docs_grams', 'kb_docs_pkey', 'kb_docs_space'].filter((name) => names.includes(name)), ['kb_docs_pkey', 'kb_docs_space']);
});

// ---- A database from before 219 -------------------------------------------------------------------------------------
const migration = '219-kb-search-columns.sql';
const directory = new URL('../migrations/', import.meta.url);
const migrationText = (file: string) => readFile(new URL(file, directory), 'utf8');

/** A database of its own with the migrations before 219 and one document. */
async function beforeThis(run: (old: Kysely<Database>, oldUrl: string) => Promise<void>) {
  const name = 'kbsearch_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
  assert.ok(adminUrl);
  const oldUrl = new URL(adminUrl);
  oldUrl.pathname = '/' + name;
  await sql.raw('create database ' + name).execute(admin);
  const old = openDb(oldUrl.toString());
  try {
    const files = (await readdir(directory)).filter((file) => file.endsWith('.sql') && file < '219').sort();
    await old.transaction().execute(async (tx) => {
      await sql`create table brain_ripple_migrations (name text primary key)`.execute(tx);
      for (const file of files) {
        await sql.raw(await migrationText(file)).execute(tx);
        await sql`insert into brain_ripple_migrations (name) values (${file})`.execute(tx);
      }
      const space = 'ksp_' + 'a'.repeat(24);
      await sql`insert into tenants (id, name) values ('tnt_old', 'FAKE')`.execute(tx);
      await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
        values ('kbs_old', 'tnt_old', 'FAKE', 'example/fake', 'main', 'usr_old', 60, 'usr_old')`.execute(tx);
      await sql`insert into kb_spaces (id, tenant_id, source_id, folder, awaiting_setup) values (${space}, 'tnt_old', 'kbs_old', 'FAKE', true)`
        .execute(tx);
      await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
        values ('kbd_old', 'tnt_old', 'kbs_old', ${space}, 'FAKE/old.md', 'Walrus 海象', 'FAKE Text', 'internal', 'internal', ${'a'.repeat(40)})`
        .execute(tx);
    });
    await run(old, oldUrl.toString());
  } finally {
    await old.destroy();
    await sql.raw('drop database if exists ' + name + ' with (force)').execute(admin);
  }
}
const stateOf = async (old: Kysely<Database>) => ({
  kept: (await sql`select search_text, grams from kb_docs where id = 'kbd_old'`.execute(old)).rows,
  rows: (await sql<{ file: string }>`select pg_relation_filenode('kb_docs')::text as file`.execute(old)).rows[0].file,
  computed: (await sql<{ name: string }>`select attname::text as name from pg_attribute where attrelid = 'kb_docs'::regclass
    and attgenerated = 's' order by attname`.execute(old)).rows.map((row) => row.name),
  index: (await sql<{ there: boolean }>`select to_regclass('public.kb_docs_grams') is not null as there`.execute(old)).rows[0].there,
  migrations: (await sql<{ count: number }>`select count(*)::int as count from brain_ripple_migrations`.execute(old)).rows[0].count,
});

void test('documents from before keep their columns, and the migrations after it have no limit of it', () => beforeThis(async (old) => {
  const was = await stateOf(old);
  assert.deepEqual([was.computed, was.index], [['grams', 'search_text'], true]);
  await old.transaction().execute(async (tx) => {
    await sql.raw(await migrationText(migration)).execute(tx);
    const { rows } = await sql<{ wait: string }>`select current_setting('lock_timeout') as wait`.execute(tx);
    assert.deepEqual(rows, [{ wait: '0' }], 'no limit is left');
    assert.deepEqual(await stateOf(tx), { ...was, computed: [], index: false }, 'the same values in the same file of the table');
  });
}));

void test('a migration that does not get the documents gives up and leaves the database as it was', { timeout: 90_000 }, () =>
  beforeThis(async (old, oldUrl) => {
    const was = await stateOf(old);
    const letGo = new AbortController();
    let locked!: (pid: number) => void;
    const lockedBy = new Promise<number>((resolve) => { locked = resolve; });
    const holding = old.transaction().execute(async (tx) => {
      // When this process ends, the server lets go by itself.
      await sql`set local idle_in_transaction_session_timeout = '60s'`.execute(tx);
      await sql`lock table kb_docs in access share mode`.execute(tx);
      locked((await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid);
      await new Promise<void>((resolve) => { letGo.signal.addEventListener('abort', () => { resolve(); }, { once: true }); });
    });
    const pid = await Promise.race([lockedBy, holding.then(() => 0)]);
    // Not spawnSync: this process has to go on, to let go of the table.
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/db-cli.ts', 'migrate'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, DATABASE_MIGRATION_URL: oldUrl },
    });
    let said = '', waited = false;
    const over = new AbortController();
    child.stderr.on('data', (chunk) => { said += String(chunk); });
    const exit = new Promise<number | null>((resolve) => {
      child.on('close', (code) => {
        over.abort();
        resolve(code);
      });
    });
    let outcome: number | null | 'still waiting';
    try {
      for (let i = 0; i < 1500 && !waited && !over.signal.aborted; i++) {
        waited = (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(old)).rows.length > 0;
        if (!waited) await delay(20);
      }
      outcome = await Promise.race([exit, delay(20_000, 'still waiting' as const, { ref: false })]);
    } finally {
      letGo.abort();
      await holding;
      const stop = setTimeout(() => child.kill(), 20_000);
      await exit;
      clearTimeout(stop);
    }
    assert.ok(waited, 'the migration never waited for the documents: ' + said);
    assert.notEqual(outcome, 'still waiting', 'the migration did not fail while the documents were held');
    assert.notEqual(outcome, 0);
    assert.match(said, /55P03|lock timeout/);
    assert.deepEqual(await stateOf(old), was);
  }));
