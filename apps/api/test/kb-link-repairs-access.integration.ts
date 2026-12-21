import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { admin, alreadyFailed, archive, as, asReader, asWriter, attempts, begin, bodyOf, byHand, cleanUp, confirm, counts, denied, details, doc,
  end, failed, finishSetup, folder, givenUp, look, newSource, outdated, people, rebuild, recover, rename, repairs, retry, retryIndex, rowsFor, seen,
  settle, setUp, share, tearDown, tenantId, trash } from './kb-link-repairs-world.ts';
import type { Folder, Who } from './kb-link-repairs-world.ts';

// Who is told about documents that a rename passed over (193), who may try them again, and what nobody is told.
let source: string;
before(setUp);
beforeEach(async () => { source = await newSource(); });
afterEach(cleanUp);
after(tearDown);

const nothing = { attempts: [], repairs: [] };
const unknown = 'kbd_kblink_none';
/** A document of `place` that failed three times and that the rename of a document of the whole company passed over. */
async function passedOver(place: Folder, level: 'public' | 'internal' = 'internal') {
  const target = await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  const given = await givenUp(place, ['Old name'], { level });
  await rename('boss', target, 'New name');
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [given]);
  return { given, target };
}
const shown = (given: string, target: string | null, change: { archived?: boolean; can_retry?: boolean } = {}) =>
  ['failed', target === null ? 'manual' : 'retryable'].map((status) => ({ doc: given, kind: 'link', status, target: status === 'failed' ? null : target,
    archived: false, can_retry: true, ...change }));
const told = async (who: Who) => (await details(who, source)).sort((a, b) => a.status.localeCompare(b.status));
const again = (target: string) => [rebuild, { action: 'rename', target, rev_before: 2, rev_after: 3 }];

// ---- Channels, projects and the whole company ----------------------------------------------------------------------
void test('in a channel, a member who may edit is told and may try again, and a guest who only reads is not', async () => {
  const { given, target } = await passedOver(await folder(source, 'channel', ['bob', 'gina']), 'public');
  assert.deepEqual(await told('bob'), shown(given, target));
  assert.deepEqual(await rowsFor(as('bob'), source), { attempts: [given], repairs: [given] });
  assert.deepEqual(await retry('bob', given), again(target));

  assert.equal((await as('gina')((tx) => sql`select from kb_docs where id = ${given}`.execute(tx))).rows.length, 1, 'they read the document');
  assert.deepEqual(await told('gina'), []);
  assert.deepEqual(await rowsFor(as('gina'), source), nothing);
});

void test('in a project, a member who may edit is told and may try again, and somebody outside is not', async () => {
  const { given, target } = await passedOver(await folder(source, 'unit', ['bob']));
  assert.deepEqual(await told('bob'), shown(given, target));
  assert.deepEqual(await retry('bob', given), again(target));
  assert.deepEqual(await told('dave'), []);
  assert.deepEqual(await rowsFor(as('dave'), source), nothing);
});

void test('trying again answers a guest who only reads like a document that is not there', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['bob', 'gina']), 'public');
  await alreadyFailed(given, 3, 'index');
  assert.deepEqual(await retry('gina', given), []);
  assert.deepEqual(await retry('gina', unknown), []);
  assert.equal(await retryIndex('gina', given), false);
  assert.equal(await retryIndex('gina', unknown), false);
  assert.deepEqual((await attempts([given])).map((row) => row.failures), [3, 3]);
});

void test('the core is told how many are in channels and projects it is not in, and not which', async () => {
  const channel = await folder(source, 'channel', ['bob', 'alice']);
  const project = await folder(source, 'unit', ['bob']);
  const read = await givenUp(channel, []);
  await givenUp(project, []);
  await givenUp(project, []);
  const everybody = await givenUp(await folder(source, 'tenant'), []);
  await alreadyFailed(everybody, 3, 'index');
  assert.deepEqual(await counts('alice', source), [{ kind: 'index', documents: 1, elsewhere: 0 }, { kind: 'link', documents: 4, elsewhere: 2 }]);
  assert.deepEqual((await told('alice')).filter((row) => row.kind === 'link').map((row) => row.doc).sort(), [read, everybody].sort());
  assert.deepEqual(await counts('bob', source), [], 'nobody else is given a number');
});

void test('a document of the whole company is a matter of the core, not of everybody who may edit it', async () => {
  const { given, target } = await passedOver(await folder(source, 'tenant'));
  assert.deepEqual(await told('alice'), shown(given, target));
  assert.deepEqual(await retry('alice', given), again(target));
  assert.equal((await as('bob')((tx) => sql<{ ok: boolean }>`select br_kb_can_edit(${tenantId}, ${given}) as ok`.execute(tx))).rows[0].ok, true);
  assert.deepEqual(await told('bob'), []);
  assert.deepEqual(await rowsFor(as('bob'), source), nothing);
  assert.deepEqual(await retry('bob', given), []);
  assert.equal(await retryIndex('bob', given), false);
});

// ---- Personal spaces -----------------------------------------------------------------------------------------------
void test('a personal document shared with the core shows its text there and not its repairs', async () => {
  const { given, target } = await passedOver(await folder(source, 'personal', ['bob']));
  await share(given, 'alice');
  assert.equal((await as('alice')((tx) => sql`select from kb_docs where id = ${given}`.execute(tx))).rows.length, 1, 'they read it');
  assert.deepEqual(await rowsFor(as('alice'), source), nothing);
  assert.deepEqual(await told('alice'), []);
  assert.deepEqual(await retry('alice', given), []);
  assert.equal(await retryIndex('alice', given), false);
  assert.deepEqual(await told('bob'), shown(given, target));
  assert.deepEqual(await retry('bob', given), again(target));
});

void test('no number says that somebody else has repairs in a personal space', async () => {
  const { given } = await passedOver(await folder(source, 'personal', ['bob']));
  await alreadyFailed(given, 3, 'index');
  const empty = await newSource();
  for (const who of ['alice', 'dave', 'bob'] as const) {
    assert.deepEqual(await counts(who, source), []);
    assert.deepEqual(await counts(who, source), await counts(who, empty));
  }
  for (const who of ['alice', 'dave'] as const) {
    assert.deepEqual(await details(who, source), await details(who, empty));
    assert.deepEqual(await rowsFor(as(who), source), await rowsFor(as(who), empty));
  }
});

void test('no yes or no says that somebody else has repairs in a personal space', async () => {
  await passedOver(await folder(source, 'personal', ['bob']));
  assert.equal(await outdated('alice', source), false);
  assert.equal(await outdated('dave', source), false);
  assert.equal(await outdated('bob', source), true, 'their owner is told');
});

void test('who reads some of a source is told that some links were not updated, without a number or a name', async () => {
  assert.equal(await outdated('dave', source), false);
  await passedOver(await folder(source, 'channel', ['bob']));
  assert.equal(await outdated('dave', source), true);
  assert.deepEqual(await told('dave'), []);
  assert.deepEqual(await counts('dave', source), []);
});

void test('who reads nothing of a source is told the same as when nothing is wrong with it', async () => {
  const channel = await folder(source, 'channel', ['bob']);
  const target = await doc(channel, { name: 'Old name', caughtUp: true });
  await givenUp(channel, ['Old name']);
  await rename('bob', target, 'New name');
  assert.equal(await outdated('dave', source), false);
  assert.equal(await outdated('bob', source), true);
  await doc(await folder(source, 'tenant'), { caughtUp: true });
  assert.equal(await outdated('dave', source), true, 'one document they read is enough');
});

void test('the core is told that some links were not updated without reading a document of the source', async () => {
  await givenUp(await folder(source, 'channel', ['bob']), []);
  assert.deepEqual((await as('alice')((tx) => sql`select from kb_docs where source_id = ${source}`.execute(tx))).rows, []);
  assert.equal(await outdated('alice', source), true);
});

void test('a document in the trash is not one that somebody reads of a source', async () => {
  await givenUp(await folder(source, 'channel', ['bob']), []);
  const only = await doc(await folder(source, 'channel', ['dave']), { caughtUp: true });
  assert.equal(await outdated('dave', source), true);
  await trash('dave', only, true);
  assert.equal(await outdated('dave', source), false);
});

void test('a target the owner may not read is another document to them', async () => {
  const hidden = await doc(await folder(source, 'channel', ['dave']), { name: 'Old name', caughtUp: true });
  const given = await givenUp(await folder(source, 'personal', ['bob']), ['Old name']);
  await rename('dave', hidden, 'New name');
  assert.deepEqual(await told('bob'), shown(given, null));
});

void test('trying again leaves a target the owner may not read to be put right by hand', async () => {
  const hidden = await doc(await folder(source, 'channel', ['dave']), { name: 'Old name', caughtUp: true });
  const given = await givenUp(await folder(source, 'personal', ['bob']), ['Old name']);
  const text = await bodyOf(given);
  await rename('dave', hidden, 'New name');
  assert.deepEqual(await retry('bob', given), [rebuild, byHand]);
  assert.equal(await bodyOf(given), text);
});

// ---- An old name that another document has now -----------------------------------------------------------------------
/** A document of a channel of bob and alice that names one of the whole company; that was renamed, and a document of
 *  `place` has its old name. */
async function nameTaken(place: Folder) {
  const target = await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  const holder = await doc(place, { name: 'Old name', caughtUp: true });
  const given = await givenUp(await folder(source, 'channel', ['bob', 'alice']), ['Old name']);
  await rename('boss', target, 'New name');
  assert.deepEqual((await repairs(source)).map((repair) => [repair.doc_id, repair.status]), [[given, 'name_reused']]);
  const reused = shown(given, target).map((row) => row.status === 'failed' ? row : { ...row, status: 'name_reused' });
  return { target, holder, given, reused };
}

void test('that another document has the old name is told only to somebody who may read one', async () => {
  const { target, given, reused } = await nameTaken(await folder(source, 'personal', ['bob']));
  assert.deepEqual(await told('bob'), reused);
  assert.deepEqual(await told('alice'), shown(given, null), 'the same as for a target they may not read');
  for (const who of ['bob', 'alice'] as const) assert.deepEqual(await retry(who, given), [rebuild, byHand], who);
  const before = await seen('alice', source);
  await asWriter((tx) => sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${target}`.execute(tx));
  assert.deepEqual(await seen('alice', source), before, 'nor does it change when the target is deleted');
});

void test('a document in the trash that has the old name is not told about, until it is back', async () => {
  const { holder, given, reused } = await nameTaken(await folder(source, 'channel', ['bob']));
  assert.deepEqual(await told('bob'), reused);
  await trash('bob', holder, true);
  assert.deepEqual(await told('bob'), shown(given, null));
  await trash('bob', holder, false);
  assert.deepEqual(await told('bob'), reused);
});

void test('an owner who left is told nothing, and is told again when they are back', async () => {
  const { given, target } = await passedOver(await folder(source, 'personal', ['bob']));
  await sql`insert into member_departures (tenant_id, user_id, left_at) values (${tenantId}, ${people.bob.id}, now())`.execute(admin);
  assert.deepEqual(await told('bob'), [], 'the folder is frozen before the session ends');
  assert.deepEqual(await retry('bob', given), []);
  assert.equal(await outdated('bob', source), false);
  await admin.transaction().execute(async (tx) => {
    await sql`delete from member_departures where tenant_id = ${tenantId} and user_id = ${people.bob.id}`.execute(tx);
    await sql`update kb_spaces set frozen_at = null where tenant_id = ${tenantId} and owner_id = ${people.bob.id}`.execute(tx);
  });
  assert.deepEqual(await told('bob'), shown(given, target));
});

// ---- Folders that wait for their setup, archive and trash ----------------------------------------------------------
void test('a document of a folder that waits for its setup is counted once the folder is set up', async () => {
  const waiting = await folder(source, 'tenant', [], true);
  const { given } = await passedOver(waiting);
  const listed = await repairs(source);
  assert.deepEqual(await counts('alice', source), []);
  assert.equal(await outdated('alice', source), false);
  await finishSetup(waiting);
  assert.deepEqual(await repairs(source), listed, 'the row is the one from before');
  assert.deepEqual(await counts('alice', source), [{ kind: 'link', documents: 1, elsewhere: 0 }]);
  assert.equal(await outdated('alice', source), true);
  assert.deepEqual((await told('alice')).map((row) => row.doc), [given, given]);
});

void test('an archived document is not counted, and is again once it is back', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['alice']));
  await archive(given, true);
  assert.deepEqual(await counts('alice', source), []);
  assert.equal(await outdated('alice', source), false);
  await archive(given, false);
  assert.deepEqual(await counts('alice', source), [{ kind: 'link', documents: 1, elsewhere: 0 }]);
  assert.equal(await outdated('alice', source), true);
});

void test('an archived document stays on the list and cannot be tried again until it is back', async () => {
  const { given, target } = await passedOver(await folder(source, 'channel', ['bob']));
  await alreadyFailed(given, 3, 'index');
  await archive(given, true);
  assert.deepEqual((await told('bob')).filter((row) => row.kind === 'link'), shown(given, target, { archived: true, can_retry: false }));
  assert.deepEqual(await retry('bob', given), []);
  assert.equal(await retryIndex('bob', given), false);
  assert.deepEqual((await attempts([given])).map((row) => row.failures), [3, 3]);
  await archive(given, false);
  assert.deepEqual(await retry('bob', given), again(target));
});

void test('a document in the trash is on the list of nobody, its managers included, until it is back', async () => {
  const { given, target } = await passedOver(await folder(source, 'channel', ['bob', 'alice']));
  await trash('bob', given, true);
  assert.equal((await as('bob')((tx) => sql`select from kb_docs where id = ${given}`.execute(tx))).rows.length, 1, 'the trash shows it');
  for (const who of ['bob', 'alice'] as const) {
    assert.deepEqual(await rowsFor(as(who), source), nothing);
    assert.deepEqual(await rowsFor(asReader(who), source), nothing);
    assert.deepEqual(await told(who), []);
  }
  assert.deepEqual(await rowsFor(asWriter, source), nothing);
  assert.deepEqual(await counts('alice', source), []);
  assert.equal(await outdated('bob', source), false);
  assert.deepEqual(await retry('bob', given), []);
  await trash('bob', given, false);
  assert.deepEqual(await told('bob'), shown(given, target));
});

// ---- The two roles, other companies and the functions --------------------------------------------------------------
void test('a person reads the rows through the API\'s role by the manage right, and none through the knowledge role', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['bob', 'gina']), 'public');
  const manage = as('bob')(async (tx) =>
    (await sql<{ ok: boolean }>`select br_kb_can_manage(${tenantId}, ${given}) as ok`.execute(tx)).rows);
  assert.deepEqual(await manage, [{ ok: true }]);
  assert.deepEqual(await rowsFor(as('bob'), source), { attempts: [given], repairs: [given] });
  assert.deepEqual(await rowsFor(as('gina'), source), nothing);
  assert.deepEqual(await rowsFor(as('alice'), source), nothing);
  // The knowledge role is not given the two rights that the API's role reads the rows by.
  for (const right of [sql`br_kb_can_manage`, sql`br_kb_link_place`]) {
    await assert.rejects(asReader('bob')((tx) => sql`select ${right}(${tenantId}, ${given})`.execute(tx)), denied);
  }
  for (const who of ['bob', 'gina', 'alice'] as const) assert.deepEqual(await rowsFor(asReader(who), source), nothing, who);
  assert.deepEqual(await rowsFor(asWriter, source), { attempts: [given], repairs: [given] }, 'the background work reads every row');
});

void test('neither role writes the two tables itself', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['bob']));
  const before = [await attempts([given]), await repairs(source)];
  for (const [name, open] of [['person', as('bob')], ['reader', asReader('bob')], ['background work', asWriter]] as const) {
    for (const statement of [
      sql`insert into kb_link_attempts (tenant_id, doc_id, kind, rev) values (${tenantId}, ${given}, 'index', 2)`,
      sql`update kb_link_attempts set failures = 0, error_code = null`, sql`delete from kb_link_attempts`,
      sql`insert into kb_link_repairs (tenant_id, source_id, doc_id, target_id, target_rev_after, status)
        values (${tenantId}, ${source}, ${given}, ${unknown}, 1, 'retryable')`,
      sql`update kb_link_repairs set status = 'target_gone'`, sql`delete from kb_link_repairs`,
    ]) await assert.rejects(open((tx) => statement.execute(tx)), denied, name);
  }
  assert.deepEqual([await attempts([given]), await repairs(source)], before);
});

void test('the target of a repair, what happened to it and the state of the work are read by no role', async () => {
  for (const open of [as('alice'), asReader('alice'), asWriter]) {
    for (const column of ['target_id', 'target_rev_before', 'target_rev_after', 'status', 'created_at', 'updated_at']) {
      await assert.rejects(open((tx) => sql`select ${sql.ref(column)} from kb_link_repairs`.execute(tx)), denied, column);
    }
    await assert.rejects(open((tx) => sql`select mark from kb_link_attempts`.execute(tx)), denied, 'mark');
  }
});

void test('the hash of an old name is read by no role and given out by no function', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['bob']));
  const { hash } = (await sql<{ hash: string }>`select old_name_hash as hash from kb_link_repairs
    where tenant_id = ${tenantId} and doc_id = ${given}`.execute(admin)).rows[0];
  assert.match(hash, /^[0-9a-f]{64}$/);
  for (const open of [as('bob'), asReader('bob'), asWriter]) {
    await assert.rejects(open((tx) => sql`select old_name_hash from kb_link_repairs`.execute(tx)), denied);
  }
  const answers = [await seen('bob', source), await retry('bob', given), await confirm('bob', given, await look('bob', source, given))];
  assert.equal(answers.every((rows) => rows.length > 0), true);
  assert.equal(JSON.stringify(answers).includes(hash), false);
});

void test('another company is told nothing about a source and its documents', async () => {
  const { given } = await passedOver(await folder(source, 'tenant'));
  assert.deepEqual(await counts('stranger', source), []);
  assert.equal(await outdated('stranger', source), false);
  assert.deepEqual(await told('stranger'), []);
  assert.deepEqual(await rowsFor(as('stranger'), source), nothing);
  assert.deepEqual(await rowsFor(asReader('stranger'), source), nothing);
  assert.deepEqual(await retry('stranger', given), []);
  assert.equal(await retryIndex('stranger', given), false);
  assert.deepEqual(await confirm('stranger', given, { rev: 2, seen_at: new Date() }), []);
});

void test('the background work is not for a person, not even for the core', async () => {
  const { given } = await passedOver(await folder(source, 'tenant'));
  const before = await attempts([given]);
  const open = asReader('alice');
  for (const call of [() => open((tx) => sql`select br_kb_link_runner_take()`.execute(tx)), () => begin(source, [given], 'link', open),
    () => end(source, 'link', open), () => recover(source, 'link', open), () => failed(given, 2, 'link', undefined, open)]) {
    await assert.rejects(call(), denied);
  }
  assert.deepEqual(await attempts([given]), before);
});

void test('a repair is not closed by somebody who may not try it again', async () => {
  const { given } = await passedOver(await folder(source, 'tenant'));
  await sql`update kb_docs set links_rev = rev where tenant_id = ${tenantId} and id = ${given}`.execute(admin);
  await settle(given, as('bob'));
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [given]);
  await settle(given, as('alice'));
  assert.deepEqual(await repairs(source), [], 'its text has no link with the old name');
});

void test('each function is for the role that needs it, and for nobody else', async () => {
  const allowed = async (role: string) => (await sql<{ name: string }>`select p.proname as name from pg_proc p
    where p.pronamespace = 'public'::regnamespace and (p.proname ~ '^br_kb_links?_' or p.proname = 'br_kb_index_retry')
      and exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where a.privilege_type = 'EXECUTE' and a.grantee = coalesce(to_regrole(${role})::oid, 0::oid))
    order by p.proname`.execute(admin)).rows.map((row) => row.name);
  assert.deepEqual(await allowed('public'), []);
  assert.deepEqual(await allowed('brain_ripple_app'), ['br_kb_index_retry', 'br_kb_link_confirm', 'br_kb_link_counts', 'br_kb_link_details',
    'br_kb_link_lock', 'br_kb_link_passed_over', 'br_kb_link_place', 'br_kb_link_retry', 'br_kb_link_settle', 'br_kb_links_outdated']);
  assert.deepEqual(await allowed('brain_ripple_knowledge'), ['br_kb_link_begin', 'br_kb_link_end', 'br_kb_link_failed', 'br_kb_link_lock',
    'br_kb_link_recover', 'br_kb_link_runner', 'br_kb_link_runner_release', 'br_kb_link_runner_take', 'br_kb_link_settle']);
});

void test('the two tables hold ids, versions, counts, codes, times and the hash of a name, and no text of a document or an error', async () => {
  const columns = (await sql<{ name: string }>`select table_name || '.' || column_name as name from information_schema.columns
    where table_schema = 'public' and table_name in ('kb_link_attempts', 'kb_link_repairs') order by table_name, ordinal_position`
    .execute(admin)).rows.map((row) => row.name);
  assert.deepEqual(columns, [
    ...['tenant_id', 'doc_id', 'kind', 'rev', 'failures', 'mark', 'error_code', 'next_try_at', 'updated_at'].map((name) => 'kb_link_attempts.' + name),
    ...['tenant_id', 'source_id', 'doc_id', 'target_id', 'target_rev_before', 'old_name_hash', 'target_rev_after', 'status', 'created_at', 'updated_at']
      .map((name) => 'kb_link_repairs.' + name),
  ]);
});
