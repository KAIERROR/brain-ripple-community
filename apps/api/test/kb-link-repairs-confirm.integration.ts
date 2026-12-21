import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { audit } from '@brain-ripple/audit';
import { sql } from 'kysely';
import type { DbTransaction } from '../src/db.ts';
import { confirmLinkRepairs } from '../src/kb-link-repairs.ts';
import { admin, archive, as, asWriter, bodyOf, byHand, catchUp, cleanUp, confirm, db, details, doc, during, folder, givenUp, look, newSource, people,
  rebuild, rename, renameIn, repairs, retry, save, saveIn, seen, setUp, share, tearDown, tenantId, trash } from './kb-link-repairs-world.ts';
import type { Folder, Who } from './kb-link-repairs-world.ts';

// A person says that a document a rename passed over is right as it is (193), and is told the same about every target
// they may not read.
let source: string;
before(setUp);
beforeEach(async () => { source = await newSource(); });
afterEach(cleanUp);
after(tearDown);

const unknown = 'kbd_kblink_none';
const openTargets = async () => (await repairs(source)).map((repair) => repair.target_id);

/** A document of the whole company that was renamed and whose old name another one has by now. */
async function takenName(name: string) {
  const target = await doc(await folder(source, 'tenant'), { name, caughtUp: true });
  const holder = await doc(await folder(source, 'tenant'), { name, caughtUp: true });
  return { target, holder, link: { key: name.toLowerCase(), to: holder } };
}
/** A document of `place` that names the other one, was passed over for it, and whose links are known again. */
async function meantTheOther(place: Folder, level: 'public' | 'internal' = 'internal') {
  const { target, link } = await takenName('Old name');
  const given = await givenUp(place, ['Old name'], { level });
  await rename('boss', target, 'New name');
  await catchUp(given, [link]);
  assert.deepEqual((await repairs(source)).map((repair) => [repair.doc_id, repair.status]), [[given, 'name_reused']]);
  return { given, target, link };
}

// ---- Who may confirm -----------------------------------------------------------------------------------------------
void test('what a person confirms goes off the list, and not a letter of the text changes', async () => {
  const { given, target } = await meantTheOther(await folder(source, 'channel', ['bob']));
  const text = await bodyOf(given);
  assert.deepEqual(await details('bob', source),
    [{ doc: given, kind: 'link', status: 'name_reused', target, archived: false, can_retry: true }]);
  const before = await look('bob', source, given);
  assert.deepEqual(await confirm('bob', given, before), [{ answer: 'confirmed', closed: 1 }]);
  assert.deepEqual(await repairs(source), []);
  assert.deepEqual(await details('bob', source), []);
  assert.equal(await bodyOf(given), text);
  assert.deepEqual((await sql<{ rev: number }>`select rev from kb_docs where tenant_id = ${tenantId} and id = ${given}`.execute(admin)).rows,
    [{ rev: before.rev }], 'there is no new version');
});

void test('who only reads cannot confirm, in a personal space neither, and is answered like for a document that is not there', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob', 'gina']), 'public');
  const inChannel = await look('bob', source, given);
  assert.deepEqual(await confirm('gina', given, inChannel), []);
  assert.deepEqual(await confirm('gina', unknown, inChannel), []);
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [given]);

  source = await newSource();
  const own = (await meantTheOther(await folder(source, 'personal', ['bob']))).given;
  await share(own, 'alice');
  const before = await look('bob', source, own);
  for (const who of ['alice', 'dave'] as const) {
    assert.deepEqual(await confirm(who, own, before), []);
    assert.deepEqual(await confirm(who, unknown, before), []);
  }
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [own]);
  assert.deepEqual(await confirm('bob', own, before), [{ answer: 'confirmed', closed: 1 }], 'their owner may');
});

void test('a document of the whole company is confirmed by the core, not by everybody who may edit it', async () => {
  const { given } = await meantTheOther(await folder(source, 'tenant'));
  const before = await look('alice', source, given);
  assert.equal((await as('bob')((tx) => sql<{ ok: boolean }>`select br_kb_can_edit(${tenantId}, ${given}) as ok`.execute(tx))).rows[0].ok, true);
  assert.deepEqual(await confirm('bob', given, before), []);
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [given]);
  assert.deepEqual(await confirm('alice', given, before), [{ answer: 'confirmed', closed: 1 }]);
});

void test('an archived document cannot be confirmed until it is back', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob']));
  const before = await look('bob', source, given);
  await archive(given, true);
  assert.deepEqual(await confirm('bob', given, before), []);
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [given]);
  await archive(given, false);
  assert.deepEqual(await confirm('bob', given, before), [{ answer: 'confirmed', closed: 1 }]);
});

// ---- What is closed ------------------------------------------------------------------------------------------------
void test('a repair that came after the person looked stays, also from a rename that had begun before', async () => {
  const [first, second] = [await takenName('Old name'), await takenName('Second name')];
  const given = await givenUp(await folder(source, 'tenant'), ['Old name', 'Second name']);
  const before = await as('alice')(async (tx) => {
    await rename('boss', second.target, 'Third name');
    const shown = await look('alice', source, given);
    await renameIn(tx, 'alice', first.target, 'New name');
    return shown;
  });
  await catchUp(given, [first.link, second.link]);
  assert.deepEqual((await openTargets()).sort(), [first.target, second.target].sort());
  assert.deepEqual(await confirm('alice', given, before), [{ answer: 'confirmed', closed: 1 }]);
  assert.deepEqual(await openTargets(), [first.target]);
  assert.deepEqual(await confirm('alice', given, await look('alice', source, given)), [{ answer: 'confirmed', closed: 1 }]);
  assert.deepEqual(await openTargets(), []);
});

void test('a rename that waits for another one writes a repair newer than anything seen while it waited', async () => {
  const { target, link } = await takenName('Old name');
  const given = await givenUp(await folder(source, 'channel', ['bob']), ['Old name']);
  let seenAt = new Date(0);
  /** Has the lock of the source until the rename waits for it, and then takes the time that a person could have seen. */
  const other = <T>(operation: (tx: DbTransaction) => Promise<T>) => admin.transaction().execute(async (tx) => {
    const result = await operation(tx);
    seenAt = (await sql<{ at: Date }>`select date_trunc('milliseconds', clock_timestamp()) as at`.execute(tx)).rows[0].at;
    await sql`select pg_sleep(0.005)`.execute(tx);
    return result;
  });
  const { waited } = await during(other, (tx) => sql`select from kb_sources where tenant_id = ${tenantId} and id = ${source}
    for no key update`.execute(tx), () => rename('boss', target, 'New name'));
  assert.equal(waited, true, 'the rename takes its turn');
  await catchUp(given, [link]);
  assert.deepEqual(await confirm('bob', given, { rev: 2, seen_at: seenAt }), [{ answer: 'confirmed', closed: 0 }]);
  assert.deepEqual(await openTargets(), [target]);
  assert.deepEqual(await confirm('bob', given, await look('bob', source, given)), [{ answer: 'confirmed', closed: 1 }]);
});

void test('a repair written after the clock was set back is still newer than what a person saw', async () => {
  const [first, second] = [await takenName('Old name'), await takenName('Second name')];
  const given = await givenUp(await folder(source, 'tenant'), ['Old name', 'Second name']);
  await rename('boss', second.target, 'Third name');
  await sql`update kb_link_repairs set created_at = created_at + interval '1 hour'
    where tenant_id = ${tenantId} and doc_id = ${given}`.execute(admin);
  const before = await look('alice', source, given);
  await rename('boss', first.target, 'New name');
  await catchUp(given, [first.link, second.link]);
  assert.deepEqual(await confirm('alice', given, before), [{ answer: 'confirmed', closed: 1 }]);
  assert.deepEqual(await openTargets(), [first.target]);
});

void test('a repair the program can still put right is not closed by a confirmation', async () => {
  const target = await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  const given = await givenUp(await folder(source, 'channel', ['bob']), ['Old name']);
  await rename('boss', target, 'New name');
  await catchUp(given, [{ key: 'old name', to: null }]);
  assert.deepEqual(await confirm('bob', given, await look('bob', source, given)), [{ answer: 'confirmed', closed: 0 }]);
  assert.deepEqual(await retry('bob', given), [rebuild, { action: 'rename', target, rev_before: 2, rev_after: 3 }]);
});

void test('a repair whose target is in the trash is closed, as it is told like one that is gone', async () => {
  const target = await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  const given = await givenUp(await folder(source, 'channel', ['alice']), ['Old name']);
  await rename('alice', target, 'New name');
  await catchUp(given, [{ key: 'old name', to: null }]);
  await trash('alice', target, true);
  assert.deepEqual((await repairs(source)).map((repair) => repair.status), ['retryable']);
  assert.equal((await as('alice')((tx) => sql`select from kb_docs where id = ${target}`.execute(tx))).rows.length, 1, 'who manages it still reads it');
  assert.deepEqual(await confirm('alice', given, await look('alice', source, given)), [{ answer: 'confirmed', closed: 1 }]);
});

void test('a confirmation of an earlier version closes nothing', async () => {
  const { given, link } = await meantTheOther(await folder(source, 'channel', ['bob']));
  const before = await look('bob', source, given);
  await save(given, 'FAKE another text [[Old name]]');
  await catchUp(given, [link]);
  assert.deepEqual(await confirm('bob', given, before), [{ answer: 'changed', closed: 0 }]);
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [given]);
  assert.deepEqual(await confirm('bob', given, await look('bob', source, given)), [{ answer: 'confirmed', closed: 1 }]);
});

void test('nothing is confirmed while the links are behind the text', async () => {
  const { target, link } = await takenName('Old name');
  const given = await givenUp(await folder(source, 'channel', ['bob']), ['Old name']);
  await rename('boss', target, 'New name');
  const before = await look('bob', source, given);
  assert.deepEqual(await confirm('bob', given, before), [{ answer: 'behind', closed: 0 }]);
  assert.deepEqual(await openTargets(), [target]);
  await catchUp(given, [link]);
  assert.deepEqual(await confirm('bob', given, before), [{ answer: 'confirmed', closed: 1 }]);
});

void test('confirming waits for a save that is under way, and then closes nothing', async () => {
  const { given, target } = await meantTheOther(await folder(source, 'channel', ['bob']));
  const before = await look('bob', source, given);
  const { answer, waited } = await during((operation) => admin.transaction().execute(operation), (tx) => saveIn(tx, given),
    () => confirm('bob', given, before));
  assert.equal(waited, true, 'the document is locked before its version is compared');
  assert.deepEqual(answer, [{ answer: 'changed', closed: 0 }]);
  assert.deepEqual(await openTargets(), [target]);
});

void test('confirming waits for a rename that is under way in the source', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob']));
  const other = await doc(await folder(source, 'tenant'), { name: 'Second name', caughtUp: true });
  const before = await look('bob', source, given);
  const { answer, waited } = await during(as('alice'), (tx) => renameIn(tx, 'alice', other, 'Third name'),
    () => confirm('bob', given, before));
  assert.equal(waited, true, 'the source is locked first, so no repair is written down in between');
  assert.deepEqual(answer, [{ answer: 'confirmed', closed: 1 }]);
});

// ---- The record of it ----------------------------------------------------------------------------------------------
const session = (who: Who) => ({ tenantId, userId: people[who].id });
const recorded = async (given: string) => (await sql<{ actor_id: string; metadata: unknown }>`select actor_id, metadata from audit_records
  where tenant_id = ${tenantId} and action = 'kb.link_repairs_confirmed' and object_id = ${given} order by seq`.execute(admin)).rows;

void test('who confirmed which document and how many repairs that closed is recorded once, and nothing else', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob', 'gina']), 'public');
  const { rev, seen_at: seenAt } = await look('bob', source, given);
  assert.deepEqual(await confirmLinkRepairs(db, audit, session('gina'), given, { rev, seenAt }), { status: 'not_found' });
  assert.deepEqual(await confirmLinkRepairs(db, audit, session('bob'), given, { rev: rev + 1, seenAt }), { status: 'changed' });
  assert.deepEqual(await recorded(given), []);
  assert.deepEqual(await confirmLinkRepairs(db, audit, session('bob'), given, { rev, seenAt }), { status: 'confirmed', closed: 1 });
  assert.deepEqual(await confirmLinkRepairs(db, audit, session('bob'), given, { rev, seenAt }), { status: 'confirmed', closed: 0 });
  assert.deepEqual(await recorded(given), [{ actor_id: people.bob.id, metadata: { closed_repair_count: 1 } }]);
});

void test('a confirmation that cannot be recorded closes nothing', async () => {
  const { given, target } = await meantTheOther(await folder(source, 'channel', ['bob']));
  const { rev, seen_at: seenAt } = await look('bob', source, given);
  const broken = { record: () => Promise.reject(new Error('FAKE no record')) };
  await assert.rejects(confirmLinkRepairs(db, broken, session('bob'), given, { rev, seenAt }), /FAKE no record/);
  assert.deepEqual(await openTargets(), [target]);
});

// ---- Targets a person may not read ---------------------------------------------------------------------------------
void test('whatever happened to a target somebody may not read, the list, trying again and confirming answer the same', async () => {
  const [home, hidden, beside] = [await folder(source, 'personal', ['bob']), await folder(source, 'channel', ['dave']),
    await folder(source, 'channel', ['dave'])];
  const readable = await doc(await folder(source, 'tenant'), { name: 'Company name', caughtUp: true });
  // The one without a known old name lists every document that failed three times, so it is made while there is one.
  const cases: { status: string; given: string; target: string }[] = [];
  for (const status of ['unconfirmed', 'retryable', 'name_reused', 'target_gone']) {
    const target = await doc(hidden, { name: 'Old ' + status, caughtUp: true });
    if (status === 'name_reused') await doc(beside, { name: 'Old ' + status, caughtUp: true });
    if (status === 'unconfirmed') await sql`delete from kb_revisions where tenant_id = ${tenantId} and doc_id = ${target}`.execute(admin);
    const given = await givenUp(home, ['Old ' + status, 'Company name']);
    await rename('dave', target, 'New ' + status);
    cases.push({ status, given, target });
  }
  await rename('boss', readable, 'Its new name');
  const told = await seen('bob', source);
  const gone = cases[3].target;
  await asWriter((tx) => sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${gone}`.execute(tx));
  const stored = await repairs(source);
  assert.deepEqual(cases.map(({ given, target }) => stored.find((row) => row.doc_id === given && row.target_id === target)?.status),
    cases.map(({ status }) => status), 'the four are not the same in the table');
  assert.deepEqual(await seen('bob', source), told, 'a deletion changes neither the rows nor their order or times');

  const same = { kind: 'link', archived: false, can_retry: true, rev: 2 };
  for (const { status, given } of cases) {
    const rows = told.filter((row) => row.doc === given);
    assert.deepEqual(rows.map(({ kind, archived, can_retry, rev, status: shown, target }) =>
      ({ kind, archived, can_retry, rev, status: shown, target })),
      [{ ...same, status: 'failed', target: null }, { ...same, status: 'retryable', target: readable },
        { ...same, status: 'manual', target: null }], status);
    assert.equal(new Set(rows.map((row) => row.seen_at?.getTime())).size, 1, status);
    assert.deepEqual(await retry('bob', given), [rebuild, { action: 'rename', target: readable, rev_before: 2, rev_after: 3 }, byHand], status);
  }
  assert.deepEqual(await seen('bob', source), told, 'trying again tells nothing either');
  for (const { status, given } of cases) {
    await catchUp(given, [{ key: 'company name', to: null }]);
    assert.deepEqual(await confirm('bob', given, await look('bob', source, given)), [{ answer: 'confirmed', closed: 1 }], status);
  }
  assert.deepEqual(new Set(await openTargets()), new Set([readable]), 'only what the program can still put right is left');
});
