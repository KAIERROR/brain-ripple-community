import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { asUser } from '../src/db.ts';
import { fileKey } from '../src/kb-links.ts';
import { parseDoc } from '../src/kb.ts';
import { admin, alreadyFailed, archive, as, asWriter, attempts, begin, bodyOf, byHand, catchUp, catchUpIn, cleanUp, confirm, counts,
  denied, details, doc, during, folder, givenUp, leaveLongAgo, look, newSource, notTheRunner, passOver, people, purge, rebuild, rename, renameIn,
  repairs, retry, retryIndex, runner, save, settle, setUp, tearDown, tenantId, trash, writeRename } from './kb-link-repairs-world.ts';
import type { Folder } from './kb-link-repairs-world.ts';

// The documents a rename or a move passed over because they had failed three times (193).
let source: string;
let place: Folder;
before(setUp);
beforeEach(async () => {
  source = await newSource();
  place = await folder(source, 'tenant');
  assert.equal(await runner.take(), true, 'the runner of this test has the lock');
});
afterEach(async () => {
  await runner.release();
  await cleanUp();
});
after(tearDown);

const listed = async () => (await repairs(source)).map((repair) => repair.doc_id);
const target = (name = 'Old name') => doc(place, { name, caughtUp: true });
const statusOf = async () => (await repairs(source)).map((repair) => repair.status);

// ---- What a rename lists -------------------------------------------------------------------------------------------
void test('a rename lists the documents that failed three times and nothing else, and leaves their texts alone', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name']);
  const text = await bodyOf(given);
  const twice = await doc(place, { body: 'FAKE [[Old name]]' });
  await alreadyFailed(twice, 2);
  await doc(place, { body: 'FAKE [[Old name]]' });
  const elsewhere = await folder(await newSource(), 'tenant');
  await givenUp(elsewhere, ['Old name']);

  await assert.rejects(as('alice')(async (tx) => {
    await renameIn(tx, 'alice', renamed, 'New name');
    throw new Error('FAKE undone');
  }), /FAKE undone/);
  assert.deepEqual(await repairs(source), [], 'a rename that is undone lists nobody');

  await rename('alice', renamed, 'New name');
  assert.deepEqual(await repairs(source),
    [{ doc_id: given, target_id: renamed, target_rev_before: 2, target_rev_after: 3, status: 'retryable' }]);
  assert.deepEqual(await repairs(elsewhere.source), []);
  assert.equal(await bodyOf(given), text);
});

void test('a document that failed three times and does not name the renamed one is not listed', async () => {
  const renamed = await target();
  await givenUp(place, ['Some other name']);
  const given = await givenUp(place, ['OLD NAME']);
  await rename('alice', renamed, 'New name');
  assert.deepEqual(await listed(), [given], 'names are compared as the links are, in lower case');
});

void test('a document that may name the renamed one in an escaped spelling is listed too', async () => {
  const renamed = await target();
  const given = await doc(place, { body: 'FAKE [text](Old%20name.md)' });
  await alreadyFailed(given);
  await rename('alice', renamed, 'New name');
  assert.deepEqual(await listed(), [given]);
});

void test('a file name has the same key in the database as in the API, whatever its letters are', async () => {
  const paths = ['notes/README.md', 'notes/Deep/ÀÉÎ Ñandú.MD', 'notes/İstanbul.md', 'notes/DİYARBAKIR ı I.md', 'notes/Große STRAẞE.md',
    'notes/ＦＵＬＬ　Ｗｉｄｔｈ　１２.md', 'notes/ΟΔΟΣ.md', 'notes/ΣΊΣΥΦΟΣ ΣΑΣ.md', 'notes/ΟΔΟΣ.v2.md', 'notes/會議 記錄.md', 'notes/two.md.md', 'no folder'];
  const keys = (await sql<{ key: string }>`select br_kb_link_key(path) as key
    from unnest(${paths}::text[]) with ordinality as given (path, at) order by at`.execute(admin)).rows.map((row) => row.key);
  assert.deepEqual(keys, paths.map(fileKey));
});

void test('a name that ends in a Greek sigma is found in a text that writes .md after it', async () => {
  const renamed = await target('ΟΔΟΣ');
  const plain = await givenUp(place, ['ΟΔΟΣ']);
  const withEnding = await givenUp(place, ['ΟΔΟΣ.md']);
  await rename('alice', renamed, 'New name');
  assert.deepEqual((await listed()).sort(), [plain, withEnding].sort());
});

void test('a move that keeps the name lists nobody', async () => {
  const moved = await target();
  await givenUp(place, ['Old name']);
  await as('alice')(async (tx) => {
    await writeRename(tx, 'alice', moved, 'Old name', 'move');
    await passOver(tx, moved);
  });
  assert.deepEqual(await repairs(source), []);
});

void test('a second rename adds its own row, and the name before the first one stays known', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name', 'Middle name']);
  await rename('alice', renamed, 'Middle name');
  await rename('alice', renamed, 'New name');
  assert.deepEqual((await repairs(source)).map((repair) => [repair.doc_id, repair.target_rev_before, repair.target_rev_after]),
    [[given, 2, 3], [given, 3, 4]]);
});

void test('a rename written earlier does not let anybody list documents', async () => {
  const renamed = await target();
  await givenUp(place, ['Old name']);
  await as('alice')((tx) => writeRename(tx, 'alice', renamed, 'New name'));
  await assert.rejects(as('alice')((tx) => passOver(tx, renamed)), denied);
  assert.deepEqual(await repairs(source), []);
});

void test('a rename that somebody else signed does not let anybody list documents', async () => {
  const renamed = await target();
  await givenUp(place, ['Old name']);
  await assert.rejects(as('alice')(async (tx) => {
    await writeRename(tx, 'alice', renamed, 'New name');
    await asUser(tx, people.bob.id, () => passOver(tx, renamed));
  }), denied);
  assert.deepEqual(await repairs(source), []);
});

void test('an edit does not let anybody list documents', async () => {
  const edited = await target();
  await givenUp(place, ['Old name']);
  await assert.rejects(as('alice')(async (tx) => {
    await writeRename(tx, 'alice', edited, 'Old name', 'edit');
    await passOver(tx, edited);
  }), denied);
  assert.deepEqual(await repairs(source), []);
});

void test('an old name that another document has by now is not rewritten, somebody has to look', async () => {
  const renamed = await target();
  const other = await folder(source, 'tenant');
  await doc(other, { name: 'old name', caughtUp: true });
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  assert.deepEqual(await statusOf(), ['name_reused']);
  assert.deepEqual(await retry('alice', given), [rebuild, byHand]);
});

void test('without the version that had the old name nothing is guessed', async () => {
  const renamed = await target();
  await sql`delete from kb_revisions where tenant_id = ${tenantId} and doc_id = ${renamed}`.execute(admin);
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  assert.deepEqual(await repairs(source),
    [{ doc_id: given, target_id: renamed, target_rev_before: null, target_rev_after: 3, status: 'unconfirmed' }]);
  assert.deepEqual(await retry('alice', given), [rebuild, byHand]);
});

// ---- When a repair is done -----------------------------------------------------------------------------------------
/** What a repair keeps of an old name, worked out here a second time: the company, the document, the target and the key. */
const hashOf = (given: string, renamed: string, key: string) =>
  createHash('sha256').update('[' + [tenantId, given, renamed, key].map((value) => JSON.stringify(value)).join(', ') + ']').digest('hex');
const hashes = async (given: string) => (await sql<{ target_id: string; hash: string | null }>`select target_id, old_name_hash as hash
  from kb_link_repairs where tenant_id = ${tenantId} and doc_id = ${given} order by target_rev_after, target_id`.execute(admin)).rows;

void test('a repair stays while the links are behind the text, and goes once the old name is out of them', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  await save(given, 'FAKE [[New name]]');
  await settle(given);
  assert.deepEqual(await listed(), [given], 'the text is right, its links are not known yet');
  await catchUp(given, [{ key: 'new name', to: renamed }]);
  assert.deepEqual(await listed(), [given], 'links that caught up close nothing by themselves');
  await settle(given);
  assert.deepEqual(await listed(), []);
});

void test('a repair stays while the text still has the old name', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  await catchUp(given, [{ key: 'old name', to: null }]);
  await settle(given);
  assert.deepEqual(await listed(), [given]);
});

void test('a repair is done when the renamed document has its old name back', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  await rename('alice', renamed, 'Old name');
  await catchUp(given, [{ key: 'old name', to: renamed }]);
  await settle(given);
  assert.deepEqual(await listed(), []);
});

void test('each rename leaves the hash of the name it took away, which closes its own row and not the other one', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name', 'Middle name']);
  await rename('alice', renamed, 'Middle name');
  await rename('alice', renamed, 'New name');
  assert.deepEqual((await hashes(given)).map((row) => row.hash), ['old name', 'middle name'].map((key) => hashOf(given, renamed, key)));
  await save(given, 'FAKE [[Middle name]]');
  await catchUp(given, [{ key: 'middle name', to: null }]);
  await settle(given);
  assert.deepEqual((await repairs(source)).map((repair) => [repair.target_rev_before, repair.target_rev_after]), [[3, 4]]);
});

void test('a repair has the hash of an old name exactly when it has the version with that name', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  const [row] = await hashes(given);
  assert.equal(row.hash, hashOf(given, renamed, 'old name'));
  for (const column of ['old_name_hash', 'target_rev_before']) await assert.rejects(sql`update kb_link_repairs
    set ${sql.ref(column)} = null where tenant_id = ${tenantId} and doc_id = ${given}`.execute(admin), { code: '23514' }, column);
  assert.deepEqual(await hashes(given), [row]);
});

/** A document of bob's own that names two others he may not read, both renamed since and one of them deleted for good. */
async function twoHidden() {
  const hidden = await folder(source, 'channel', ['dave']);
  const kept = await doc(hidden, { name: 'First name', caughtUp: true });
  const deleted = await doc(hidden, { name: 'Second name', caughtUp: true });
  const given = await givenUp(await folder(source, 'personal', ['bob']), ['First name', 'Second name', 'Other name']);
  await rename('dave', kept, 'New first name');
  await rename('dave', deleted, 'New second name');
  const before = await hashes(given);
  await asWriter((tx) => sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${deleted}`.execute(tx));
  assert.deepEqual(new Map((await repairs(source)).map((repair) => [repair.target_id, repair.status])),
    new Map([[kept, 'retryable'], [deleted, 'target_gone']]));
  assert.deepEqual(await hashes(given), before, 'a deletion neither changes nor empties the hash');
  return { given, both: [kept, deleted].sort() };
}
const openTargets = async () => (await repairs(source)).map((repair) => repair.target_id).sort();

void test('once a text has neither old name, both repairs are done, whether the target is there or deleted', async () => {
  const { given } = await twoHidden();
  await save(given, 'FAKE [[Other name]]');
  await catchUp(given, [{ key: 'other name', to: null }]);
  await settle(given, as('bob'));
  assert.deepEqual(await openTargets(), []);
});

void test('while a text has both old names, both repairs stay, whether the target is there or deleted', async () => {
  const { given, both } = await twoHidden();
  await save(given, 'FAKE [[First name]] [[Second name]]');
  await catchUp(given, [{ key: 'first name', to: null }, { key: 'second name', to: null }]);
  await settle(given, as('bob'));
  assert.deepEqual(await openTargets(), both);
});

/** A repair of a document whose text has [[Old name]], after a rename whose old name is not known any more. */
const withoutOldName = async () => {
  const renamed = await target();
  await sql`delete from kb_revisions where tenant_id = ${tenantId} and doc_id = ${renamed}`.execute(admin);
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  return { renamed, given };
};

void test('where the old name is not known, a new text whose links all find a document still needs a person', async () => {
  const { renamed, given } = await withoutOldName();
  await save(given, 'FAKE [[New name]]');
  await catchUp(given, [{ key: 'new name', to: renamed }]);
  await settle(given);
  assert.deepEqual(await listed(), [given], 'the link may find the wrong document');
  assert.deepEqual(await confirm('alice', given, await look('alice', source, given)), [{ answer: 'confirmed', closed: 1 }]);
  assert.deepEqual(await listed(), []);
});

void test('where the old name is not known, a repair is done once the author took every link out of the text', async () => {
  const { given } = await withoutOldName();
  await save(given, 'FAKE text (see the other one) [ ] and [x]');
  await settle(given);
  assert.deepEqual(await listed(), [given], 'its links are behind the text');
  await catchUp(given, []);
  await settle(given);
  assert.deepEqual(await listed(), []);
});

void test('where the old name is not known, a link that is not worked out keeps the repair as well', async () => {
  const { given } = await withoutOldName();
  for (const text of ['FAKE [text](Old%20name)', 'FAKE [text][1]\n\n[1]: Old%20name.md', 'FAKE <a HREF="Old%20name.md">text</a>',
    'FAKE https://example.test/Old%20name.md']) {
    assert.deepEqual(parseDoc('FAKE.md', text).links, [], text);
    await save(given, text);
    await catchUp(given, []);
    await settle(given);
    assert.deepEqual(await listed(), [given], text);
  }
});

void test('opening a document works its links out and closes no repair', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  await catchUp(given, [{ key: 'new name', to: renamed }]);
  await assert.rejects(settle(given, asWriter), notTheRunner);
  assert.deepEqual(await listed(), [given]);
});

void test('a repair is looked at only after a rename that is under way, and is not closed too early', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name']);
  const { waited } = await during(as('alice'), (tx) => renameIn(tx, 'alice', renamed, 'New name'), () => runner.open(async (tx) => {
    await sql`select br_kb_link_lock(${given})`.execute(tx);
    await catchUpIn(tx, given, [{ key: 'old name', to: null }]);
    await sql`select br_kb_link_settle(${given})`.execute(tx);
  }));
  assert.equal(waited, true, 'the work on the links takes its turn');
  assert.deepEqual(await listed(), [given], 'the text still has the old name');
});

void test('a rename that comes while the links are brought up to date finds nobody left to list', async () => {
  const renamed = await target();
  const given = await givenUp(place, ['Old name']);
  const { waited } = await during(runner.open, async (tx) => {
    await sql`select br_kb_link_lock(${given})`.execute(tx);
    await catchUpIn(tx, given, [{ key: 'old name', to: renamed }]);
  }, () => rename('alice', renamed, 'New name'));
  assert.equal(waited, true);
  assert.deepEqual(await attempts([given]), []);
  assert.deepEqual(await repairs(source), [], 'its links are known, so the rename itself changes the text');
});

// ---- Deleted targets and documents ---------------------------------------------------------------------------------
/** A document of the whole company that names one of `owner`'s personal folder, which was then renamed. */
async function passedOver(owner: 'bob' | 'dave' | null = null) {
  const home = owner ? await folder(source, 'personal', [owner]) : place;
  const renamed = await doc(home, { name: 'Old name', caughtUp: true });
  const given = await givenUp(place, ['Old name']);
  await rename(owner ?? 'alice', renamed, 'New name');
  assert.deepEqual(await statusOf(), ['retryable']);
  return { renamed, given, home };
}
const gone = (given: string) => [{ doc: given, kind: 'link', status: 'failed', target: null, archived: false, can_retry: true },
  { doc: given, kind: 'link', status: 'manual', target: null, archived: false, can_retry: true }];
const inOrder = async () => (await details('alice', source)).sort((a, b) => a.status.localeCompare(b.status));

void test('a target that a person deletes for good stays on the list as gone', async () => {
  const { renamed, given } = await passedOver();
  await trash('alice', renamed, true);
  assert.equal((await as('alice')((tx) => sql<{ ok: boolean }>`select br_kb_purge(${tenantId}, ${renamed}) as ok`.execute(tx))).rows[0].ok, true);
  assert.deepEqual(await statusOf(), ['target_gone']);
  assert.deepEqual(await inOrder(), gone(given));
  assert.deepEqual(await retry('alice', given), [rebuild, byHand]);
});

void test('a target that goes with the personal space of somebody who left stays on the list as gone', async () => {
  const { renamed, given, home } = await passedOver('dave');
  await leaveLongAgo('dave');
  assert.deepEqual(await purge(home), [renamed]);
  assert.deepEqual(await statusOf(), ['target_gone']);
  assert.deepEqual(await inOrder(), gone(given));
});

void test('a target that a sync deletes stays on the list as gone', async () => {
  const { renamed, given } = await passedOver();
  await asWriter((tx) => sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${renamed}`.execute(tx));
  assert.deepEqual(await statusOf(), ['target_gone']);
  assert.deepEqual(await inOrder(), gone(given));
});

void test('a target in the trash is left for a person, and is as before once it is back', async () => {
  const { renamed, given } = await passedOver();
  const before = await details('alice', source);
  const again = [rebuild, { action: 'rename', target: renamed, rev_before: 2, rev_after: 3 }];
  assert.deepEqual(await retry('alice', given), again);
  await trash('alice', renamed, true);
  assert.deepEqual(await statusOf(), ['retryable'], 'the trash is not the end of it');
  assert.deepEqual(await inOrder(), gone(given), 'it is told like one that is gone');
  assert.deepEqual(await retry('alice', given), [rebuild, byHand]);
  await trash('alice', renamed, false);
  assert.deepEqual(await details('alice', source), before);
  assert.deepEqual(await retry('alice', given), again);
});

void test('a document that is deleted for good takes its repairs along and is not held back', async () => {
  const { given } = await passedOver();
  await assert.doesNotReject(asWriter((tx) => sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${given}`.execute(tx)),
    'a repair does not hold its document back');
  assert.deepEqual(await repairs(source), []);
});

void test('the personal space of somebody who left takes the repairs and the counts in it along', async () => {
  const renamed = await target();
  const home = await folder(source, 'personal', ['erin']);
  const given = await givenUp(home, ['Old name']);
  await rename('alice', renamed, 'New name');
  assert.deepEqual(await listed(), [given]);
  await leaveLongAgo('erin');
  await assert.doesNotReject(async () => { assert.deepEqual(await purge(home), [given]); }, 'a count does not hold the folder back');
  assert.deepEqual(await repairs(source), []);
  assert.deepEqual(await attempts([given]), []);
});

void test('a source is deleted whole, with documents that wait for each other', async () => {
  const { renamed, given } = await passedOver();
  await save(renamed, 'FAKE [[Second name]]');
  await alreadyFailed(renamed);
  const other = await doc(place, { name: 'Second name', caughtUp: true });
  await rename('alice', other, 'Third name');
  assert.deepEqual((await listed()).sort(), [given, renamed].sort());
  await assert.doesNotReject(cleanUp(), 'neither the repairs nor the deleted targets hold the source back');
  assert.deepEqual(await repairs(source), []);
  assert.deepEqual(await attempts([given, renamed]), []);
});

// ---- Trying again --------------------------------------------------------------------------------------------------
void test('trying again takes no failure back, so a later rename does not wait for the document and lists it', async () => {
  const { given } = await passedOver();
  await save(given, 'FAKE [[Old name]] [[Second name]]');
  await sql`delete from kb_link_attempts where tenant_id = ${tenantId} and doc_id = ${given}`.execute(admin);
  await alreadyFailed(given);
  assert.equal((await retry('alice', given)).length, 2);
  assert.equal((await attempts([given]))[0]?.failures, 3);
  const other = await target('Second name');
  await rename('alice', other, 'Third name');
  assert.deepEqual(await listed(), [given, given]);
});

void test('a name that is free again can be put right again', async () => {
  const renamed = await target();
  const holder = await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  const given = await givenUp(place, ['Old name']);
  await rename('alice', renamed, 'New name');
  assert.deepEqual(await retry('alice', given), [rebuild, byHand]);
  await rename('alice', holder, 'Its own name');
  // The rename of the holder passed the document over too. The renames come in the order of the ids, which are random.
  const [first, ...renames] = await retry('alice', given);
  assert.deepEqual([first, renames.toSorted((a, b) => (String(a.target) < String(b.target) ? -1 : 1))],
    [rebuild, [renamed, holder].toSorted().map((target) => ({ action: 'rename', target, rev_before: 2, rev_after: 3 }))]);
});

void test('a name that was taken since is not put right by itself any more', async () => {
  const { given } = await passedOver();
  await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  assert.deepEqual(await retry('alice', given), [rebuild, byHand]);
  assert.deepEqual(await statusOf(), ['name_reused']);
});

void test('trying again waits for a change of the document, and is refused when that archives it', async () => {
  const { given } = await passedOver();
  const { answer, waited } = await during((operation) => admin.transaction().execute(operation),
    (tx) => sql`update kb_docs set archived = true where tenant_id = ${tenantId} and id = ${given}`.execute(tx),
    () => retry('alice', given));
  assert.equal(waited, true, 'the document is locked before the right to it is looked at');
  assert.deepEqual(answer, []);
  await archive(given, false);
  assert.equal((await retry('alice', given)).length, 2);
});

// ---- The search index ----------------------------------------------------------------------------------------------
void test('a document whose search index failed three times is no reason to pass it over', async () => {
  const renamed = await target();
  const linker = await doc(place, { body: 'FAKE [[Old name]]' });
  await alreadyFailed(linker, 3, 'index');
  await rename('alice', renamed, 'New name');
  assert.deepEqual(await repairs(source), []);
  assert.deepEqual(await details('alice', source),
    [{ doc: linker, kind: 'index', status: 'failed', target: null, archived: false, can_retry: true }]);
  assert.deepEqual(await counts('alice', source), [{ kind: 'index', documents: 1, elsewhere: 0 }]);
});

void test('trying a search index again starts from none and changes nothing about the links', async () => {
  const linker = await givenUp(place, ['Old name']);
  await alreadyFailed(linker, 3, 'index');
  assert.deepEqual(await begin(source, [linker], 'index'), []);
  assert.equal(await retryIndex('alice', linker), true);
  assert.deepEqual((await attempts([linker])).map((row) => [row.kind, row.failures]), [['index', 0], ['link', 3]]);
  assert.deepEqual(await begin(source, [linker], 'index'), [{ doc: linker, single: false }]);
});
