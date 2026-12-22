import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { sql } from 'kysely';
import type { DbTransaction } from '../src/db.ts';
import { withSession } from '../src/db.ts';
import { withKb, withKbSync } from '../src/kb.ts';
import {
  admin, apply, applyingInDatabase, applyInDatabase, as, channel, db, everyone, hex, itemsOf, listsEveryone, moveTo, people, preview,
  putBack, readLists, sees, sourceWith, stateOf, tenantId, tierRow, waiting,
} from './kb-import-preview-world.ts';
import type { Source, Who } from './kb-import-preview-world.ts';

/** What the database itself refuses about source lists, previews and the first setting, whatever the server asks. */
const denied = (error: unknown) => (error as { code?: string }).code === '42501';
/** Refused by the trigger, not by a missing grant or a policy. */
const refusedFirstSetting = { code: '42501', message: /a first setting needs a preview applied by the same person in the same transaction/ };
const asMember = <T>(who: Who, operation: (tx: DbTransaction) => Promise<T>) => withSession(db, as(who), operation);
const idsIn = async (table: 'kb_source_acls' | 'kb_doc_source_acls', source: Source) => (await sql<{ acl_id: string }>`
  select distinct acl_id from (select a.id as acl_id, a.source_id, 'kb_source_acls' as name from kb_source_acls a
    union all select l.acl_id, d.source_id, 'kb_doc_source_acls' from kb_doc_source_acls l join kb_docs d on d.id = l.doc_id) found
  where source_id = ${source.id} and name = ${table}`.execute(admin)).rows.map(({ acl_id: id }) => id);

// ---- Source lists ----------------------------------------------------------------------------------------------------
void test('the app role cannot write or read a source list', async () => {
  const source = await sourceWith([{}]);
  const [{ id: docId }] = source.folders[0].docs;
  const [aclId] = await idsIn('kb_source_acls', source);
  const statements = {
    'read lists': sql`select from kb_source_acls`,
    'read documents of lists': sql`select from kb_doc_source_acls`,
    'add a list': sql`insert into kb_source_acls (tenant_id, id, source_id, complete, entries, acl_hash)
      values (${tenantId}, ${'kba_' + hex(32)}, ${source.id}, true, '[]'::jsonb, ${'0'.repeat(64)})`,
    'put a document on a list': sql`insert into kb_doc_source_acls (tenant_id, doc_id, acl_id) values (${tenantId}, ${docId}, ${aclId})`,
    'change a list': sql`update kb_source_acls set complete = true`,
    'delete a list': sql`delete from kb_source_acls`,
    'take a document off a list': sql`delete from kb_doc_source_acls`,
  };
  for (const who of ['boss', 'alice', 'bob'] as const) {
    for (const [name, statement] of Object.entries(statements)) {
      await assert.rejects(asMember(who, (tx) => statement.execute(tx)), denied, who + ': ' + name);
    }
  }
  // In the role of the knowledge tables a person has the sync's grants, and the policy still knows that it is no sync.
  await withKb(db, as('boss'), async (tx) => {
    assert.equal((await statements['read lists'].execute(tx)).rows.length, 0);
    assert.equal((await statements['read documents of lists'].execute(tx)).rows.length, 0);
    assert.equal((await statements['delete a list'].execute(tx)).numAffectedRows, 0n);
  });
  await assert.rejects(withKb(db, as('boss'), (tx) => statements['add a list'].execute(tx)), denied);
  assert.deepEqual(await idsIn('kb_source_acls', source), [aclId]);
});

void test('a re-sync replaces the whole source list, and a list no document uses is deleted with the last one', async () => {
  const source = await sourceWith([{ docs: [{ list: listsEveryone }, { list: null }, { list: null }] }]);
  const [first, second, third] = source.folders[0].docs;
  const before = await idsIn('kb_source_acls', source);
  assert.equal(before.length, 1);
  first.list = null;
  second.list = { entries: [sees('alice')] };
  third.list = second.list;
  await readLists(source);
  const now = await idsIn('kb_source_acls', source);
  assert.equal(now.length, 1, 'the old list is gone');
  assert.notDeepEqual(now, before);
  assert.deepEqual(await idsIn('kb_doc_source_acls', source), now);

  const remove = (id: string) => withKbSync(db, tenantId, (tx) => sql`delete from kb_docs where tenant_id = ${tenantId}
    and id = ${id}`.execute(tx));
  await remove(second.id);
  assert.deepEqual(await idsIn('kb_source_acls', source), now, 'the other document still has it');
  await remove(third.id);
  assert.deepEqual(await idsIn('kb_source_acls', source), []);
});

// ---- The questions a preview asks ------------------------------------------------------------------------------------
void test('the preview documents function answers core members only, with counts only', async () => {
  const closed = await channel(['alice']);
  const source = await sourceWith([{ docs: [{ title: '薪資' }, {}, { level: 'public', shares: [{ subject: 'channel', subject_id: closed }],
    list: null }] }]);
  const [folder] = source.folders;
  const docs = (who: Who) => asMember(who, async (tx) => (await sql<Record<string, unknown>>`
    select * from br_kb_setup_preview_docs(${source.id}, ${folder.name})`.execute(tx)).rows);
  const lists = (who: Who) => asMember(who, async (tx) => (await sql<Record<string, unknown>>`
    select * from br_kb_setup_preview_acls(${source.id}, ${folder.name})`.execute(tx)).rows);
  const peopleOf = (who: Who) => asMember(who, async (tx) => (await sql<{ people: string | null }>`
    select br_kb_setup_preview_people(${source.id}, ${folder.name}, ${closed}, null) as people`.execute(tx)).rows.map((row) => row.people));
  const [aclId] = await idsIn('kb_source_acls', source);
  for (const who of ['boss', 'alice'] as const) {
    assert.deepEqual(await docs(who), [
      { declared_level: 'internal', shares: [], acl_id: aclId, doc_count: '2', sensitive_count: '1' },
      { declared_level: 'public', shares: [{ subject: 'channel', subject_id: closed }], acl_id: null, doc_count: '1', sensitive_count: '0' }]);
    assert.deepEqual((await lists(who)).map((list) => Object.keys(list).sort()), [['acl_hash', 'acl_id', 'complete', 'domains', 'folder_groups',
      'group_count', 'link_anyone', 'owner_only', 'users']]);
    assert.match(String((await peopleOf(who))[0]), /^[0-9a-f]{64}$/);
  }
  for (const who of ['bob', 'carol', 'gina'] as const) {
    assert.deepEqual(await docs(who), [], who);
    assert.deepEqual(await lists(who), [], who);
    assert.deepEqual((await peopleOf(who)).filter((hash) => hash !== null), [], who);
    for (const lock of [false, true]) {
      await assert.rejects(asMember(who, (tx) => sql`select * from br_kb_preview_authz_mark(${lock})`.execute(tx)), denied, who);
    }
  }
  // Once the folder is set up, its documents are its readers' business and no preview's.
  assert.equal((await apply(source, await preview(source))).status, 200);
  assert.deepEqual(await docs('alice'), []);
  assert.deepEqual(await lists('alice'), []);
});

void test('the preview documents function takes no word list, and no role but a migration can change the words', async () => {
  const { rows } = await sql<{ args: string }>`select pg_get_function_identity_arguments(oid) as args from pg_proc
    where proname = 'br_kb_setup_preview_docs'`.execute(admin);
  assert.deepEqual(rows, [{ args: 'p_source text, p_folder text' }]);
  const roles = (await sql<{ rolname: string; may: boolean }>`select r.rolname,
      has_table_privilege(r.oid, c.oid, 'select, insert, update, delete, truncate, references, trigger') as may
    from pg_roles r cross join pg_class c where c.oid = 'kb_sensitive_name_words'::regclass
      and starts_with(r.rolname, 'brain_ripple_') and not r.rolsuper and r.oid <> c.relowner`.execute(admin)).rows;
  for (const name of ['brain_ripple_app', 'brain_ripple_knowledge', 'brain_ripple_sync']) {
    assert.ok(roles.some(({ rolname }) => rolname === name), name);
  }
  assert.deepEqual(roles.filter(({ may }) => may), []);
  await assert.rejects(asMember('boss', (tx) => sql`insert into kb_sensitive_name_words (word) values ('標題')`.execute(tx)), denied);
  await assert.rejects(withKb(db, as('boss'), (tx) => sql`select from kb_sensitive_name_words`.execute(tx)), denied);
});

// ---- The previews ----------------------------------------------------------------------------------------------------
void test('a preview row is readable by who made it only, and written by functions only', async () => {
  const source = await sourceWith([{}]);
  const made = await preview(source);
  const reads = (who: Who) => asMember(who, async (tx) =>
    (await sql`select from kb_import_previews where id = ${made.preview_id}`.execute(tx)).rows.length);
  assert.equal(await reads('alice'), 1);
  for (const who of everyone.filter((one) => one !== 'alice')) assert.equal(await reads(who), 0, who);
  const statements = {
    insert: sql`insert into kb_import_previews (tenant_id, id, source_id, created_by, version, folders, required_items)
      values (${tenantId}, ${'kip_' + hex(32)}, ${source.id}, ${people.alice.id}, ${'0'.repeat(64)}, '[]'::jsonb, '{}')`,
    update: sql`update kb_import_previews set required_items = '{}' where id = ${made.preview_id}`,
    delete: sql`delete from kb_import_previews where id = ${made.preview_id}`,
  };
  for (const [name, statement] of Object.entries(statements)) {
    await assert.rejects(asMember('alice', (tx) => statement.execute(tx)), denied, name);
    await assert.rejects(withKb(db, as('alice'), (tx) => statement.execute(tx)), denied, name + ' in the role of the knowledge tables');
  }
  try {
    await moveTo('alice', 'inner');
    assert.equal(await reads('alice'), 0, 'not after being moved down');
  } finally {
    await putBack();
  }
});

void test('the database applies no preview that is not the caller\'s, open, in time, at this version and fully confirmed', async () => {
  try {
    const source = await sourceWith([{ docs: [{ list: { entries: [sees('alice')] } }] }]);
    const made = await preview(source);
    assert.equal(itemsOf(made).length, 1);
    const applies = (who: Who, input?: Parameters<typeof applyInDatabase>[2]) => asMember(who, (tx) => applyInDatabase(tx, made, input));
    const shift = (hours: number) => sql`update kb_import_previews set expires_at = expires_at + make_interval(hours => ${hours})
      where tenant_id = ${tenantId} and id = ${made.preview_id}`.execute(admin);
    assert.equal(await applies('boss'), false, 'of somebody else');
    assert.equal(await applies('alice', { version: '0'.repeat(64) }), false, 'another version');
    assert.equal(await applies('alice', { confirmed: [] }), false, 'one not confirmed');
    assert.equal(await applies('alice', { confirmed: [...itemsOf(made), 'another'] }), false, 'one too many');
    await shift(-24);
    assert.equal(await applies('alice'), false, 'past its time');
    await shift(24);
    await admin.transaction().execute(tierRow('alice', 'inner'));
    assert.equal(await applies('alice'), false, 'not core any more');
    await assert.rejects(asMember('alice', (tx) => sql`select br_kb_create_import_preview(${'kip_' + hex(32)}, ${source.id},
      ${'0'.repeat(64)}, '[]'::jsonb, '{}')`.execute(tx)), { code: '42501', message: /import preview: core tier only/ });
    await admin.transaction().execute(tierRow('alice', 'core'));
    const closes = (who: Who) => asMember(who, async (tx) => (await sql<{ ok: boolean }>`
      select br_kb_close_import_preview(${made.preview_id}, 'stale') as ok`.execute(tx)).rows[0].ok);
    assert.equal(await closes('boss'), false, 'nor is it closed by somebody else');
    assert.equal(await stateOf(made), 'open');
    assert.equal(await applies('alice'), true);
    assert.equal(await applies('alice'), false, 'once only');
    assert.equal(await closes('alice'), false);
    assert.equal(await stateOf(made), 'applied');
  } finally {
    await putBack();
  }
});

// ---- The first setting -----------------------------------------------------------------------------------------------
/** What a server that forgot the preview would do, in the role it changes folders with. */
const clears = (spaceId: string) => (tx: DbTransaction) =>
  sql`update kb_spaces set awaiting_setup = false where tenant_id = ${tenantId} and id = ${spaceId}`.execute(tx);

void test('the database refuses to clear awaiting_setup without a preview applied by the same person in the same transaction', async () => {
  const source = await sourceWith([{}, {}]);
  const [first, second] = source.folders;
  const ofFirst: Source = { ...source, folders: [first] };
  const refused = (name: string, attempt: Promise<unknown>) => assert.rejects(attempt, refusedFirstSetting, name);

  await refused('no preview', withKb(db, as('alice'), clears(first.spaceId)));
  await refused('the sync', withKbSync(db, tenantId, clears(first.spaceId)));
  await refused('the owner of the tables', admin.transaction().execute(clears(first.spaceId)));
  const open = await preview(ofFirst);
  await refused('one that is open', withKb(db, as('alice'), clears(first.spaceId)));
  await refused('one of somebody else', applyingInDatabase('boss', await preview(ofFirst, [], 'boss'), async (tx) => {
    await sql`select set_config('app.user_id', ${people.alice.id}, true)`.execute(tx);
    await clears(first.spaceId)(tx);
  }));
  await applyingInDatabase('alice', open, () => Promise.resolve());
  assert.equal(await stateOf(open), 'applied');
  await refused('one applied in an earlier transaction', withKb(db, as('alice'), clears(first.spaceId)));
  await refused('one without the folder', applyingInDatabase('alice', await preview(ofFirst), clears(second.spaceId)));
  const other = await sourceWith([{}]);
  const namesake = other.folders[0].spaceId;
  await sql`update kb_spaces set folder = ${first.name} where tenant_id = ${tenantId} and id = ${namesake}`.execute(admin);
  await refused('a folder of the same name in another source', applyingInDatabase('alice', await preview(ofFirst), clears(namesake)));
  await refused('renamed while it is set up', applyingInDatabase('alice', await preview(ofFirst), (tx) =>
    sql`update kb_spaces set awaiting_setup = false, folder = folder || '-2' where tenant_id = ${tenantId} and id = ${first.spaceId}`.execute(tx)));
  assert.deepEqual([await waiting(source), await waiting(other)], [[true, true], [true]]);

  await applyingInDatabase('alice', await preview(ofFirst), clears(first.spaceId));
  assert.deepEqual(await waiting(source), [false, true]);
  // A folder that is set up already is changed without one.
  await withKb(db, as('alice'), (tx) => sql`update kb_spaces set classification = 'confidential' where tenant_id = ${tenantId}
    and id = ${first.spaceId}`.execute(tx));
});

void test('a folder cannot be created already set up', async () => {
  const source = await sourceWith([]);
  const creates = (awaiting: boolean | undefined) => (tx: DbTransaction) => awaiting === undefined
    ? sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification)
        values (${'ksp_' + hex(24)}, ${tenantId}, ${source.id}, ${hex(8)}, 'tenant', 'internal')`.execute(tx)
    : sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
        values (${'ksp_' + hex(24)}, ${tenantId}, ${source.id}, ${hex(8)}, 'tenant', 'secret', ${awaiting})`.execute(tx);
  const refused = { code: '42501', message: /a knowledge folder starts waiting for its first setting/ };
  for (const awaiting of [false, undefined]) {
    await assert.rejects(admin.transaction().execute(creates(awaiting)), refused, 'the owner of the tables');
    await assert.rejects(withKbSync(db, tenantId, creates(awaiting)), refused, 'the sync');
    await assert.rejects(withKb(db, as('alice'), creates(awaiting)), refused, 'a core member');
  }
  await withKbSync(db, tenantId, creates(true));
  const { count } = (await sql<{ count: string }>`select count(*) as count from kb_spaces where tenant_id = ${tenantId}
    and source_id = ${source.id}`.execute(admin)).rows[0];
  assert.equal(count, '1');
});

// ---- The functions ---------------------------------------------------------------------------------------------------
void test('every new definer function has no PUBLIC execute and a fixed search_path', async () => {
  const migration = await readFile(new URL('../migrations/175-kb-import-preview.sql', import.meta.url), 'utf8');
  const names = [...migration.matchAll(/^CREATE FUNCTION (\w+)\(/gm)].map(([, name]) => name).sort();
  assert.equal(names.length, 14);
  const { rows } = await sql<{ name: string; definer: boolean; config: string[] | null; grantees: string[] }>`
    select p.proname as name, p.prosecdef as definer, p.proconfig as config,
      array(select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee)::text end
        from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1) as grantees
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any(${names}::text[]) order by p.proname`.execute(admin);
  assert.deepEqual(rows.map(({ name }) => name).sort(), names, 'one of each');
  const owners = ['br_kb_import_previews_member_left', 'br_kb_source_acls_unused', 'br_kb_spaces_first_setup_guard'];
  for (const { name, definer, config, grantees } of rows) {
    assert.equal(definer, true, name);
    assert.deepEqual(config, ['search_path=pg_catalog, public, pg_temp'], name);
    assert.deepEqual(grantees, owners.includes(name) ? []
      : [name === 'br_kb_import_preview_tenants' ? 'brain_ripple_sync' : 'brain_ripple_app'], name);
  }
});
