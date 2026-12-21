import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { admin, alreadyFailed, as, asWriter, attempts, begin, catchUp, cleanUp, doc, during, end, failed, failedIn, folder, newSource,
  notTheRunner, recover, renameIn, repairs, runner, save, saveIn, second, setUp, tearDown, tenantId } from './kb-link-repairs-world.ts';
import type { Folder } from './kb-link-repairs-world.ts';

// Counting the failures in a row of one document (193), for work that may stop at any point.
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
  await second.release();
  await cleanUp();
});
after(tearDown);

const documents = async (count: number) => (await Promise.all(Array.from({ length: count }, () => doc(place)))).sort();
const row = (id: string, failures: number, mark: string | null, rev = 2) => ({ doc_id: id, kind: 'link', rev, failures, mark });

void test('a batch that is cut off counts for none of its documents, and they are tried one at a time from then on', async () => {
  const batch = await documents(3);
  const later = await doc(place);
  assert.deepEqual(await begin(source, batch), batch.map((id) => ({ doc: id, single: false })));
  assert.deepEqual(await attempts(batch), batch.map((id) => row(id, 0, 'batch')), 'the start is written down before the work');

  await runner.restart();
  await recover(source);
  assert.deepEqual(await attempts(batch), batch.map((id) => row(id, 0, 'alone')), 'nobody is counted for the batch');
  assert.deepEqual(await begin(source, [...batch, later]), [{ doc: batch[0], single: true }], 'one document, not the batch again');
});

void test('only the document that stops the work each time it is tried is given up', async () => {
  const batch = await documents(3);
  const bad = batch[1];
  await begin(source, batch);
  await runner.restart();
  await recover(source);

  const stopped: number[] = [];
  for (let tries = 0; tries < 12; tries++) {
    const started = await begin(source, batch);
    if (!started.length) break;
    assert.equal(started.length, 1);
    assert.equal(started[0].single, true);
    if (started[0].doc === bad) {
      stopped.push(tries);
      await runner.restart();
      await recover(source);
    } else await catchUp(started[0].doc);
  }
  assert.equal(stopped.length, 3, 'it is tried three times and then left alone');
  assert.deepEqual(await attempts(batch), [row(bad, 3, 'alone')], 'the two others were done and nothing is held against them');
  const next = await doc(place);
  assert.deepEqual(await begin(source, [bad, next]), [{ doc: next, single: false }], 'the work goes on without it');
});

void test('cleaning up twice counts a cut off document once', async () => {
  const [only] = await documents(1);
  await begin(source, [only]);
  await recover(source);
  await begin(source, [only]);
  await recover(source);
  await recover(source);
  assert.deepEqual(await attempts([only]), [row(only, 1, 'alone')]);
});

void test('while one process is at work, a second one neither starts nor takes its marks for left behind', async () => {
  const batch = await documents(2);
  await begin(source, batch);
  assert.equal(await second.take(), false, 'the lock is taken');
  await assert.rejects(recover(source, 'link', second.open), notTheRunner);
  assert.deepEqual(await attempts(batch), batch.map((id) => row(id, 0, 'batch')), 'the marks are those of the running process');
  await end(source);
  await runner.release();
  assert.equal(await second.take(), true, 'the next one can go on once the first has stopped');
});

void test('without the lock nothing is started, counted or cleaned up', async () => {
  const [marked, other] = await documents(2);
  await begin(source, [marked]);
  for (const call of [() => begin(source, [other], 'link', second.open), () => end(source, 'link', second.open),
    () => recover(source, 'link', second.open), () => failed(marked, 2, 'link', undefined, second.open)]) {
    await assert.rejects(call(), notTheRunner);
  }
  assert.deepEqual(await attempts([marked, other]), [row(marked, 0, 'batch')]);
});

void test('the lock is given back at once, however often it was asked for', async () => {
  assert.equal(await runner.take(), true);
  assert.equal(await runner.take(), true);
  await runner.release();
  assert.equal(await second.take(), true);
});

void test('a batch that stops by itself takes no count away and adds none', async () => {
  const [untried, before] = await documents(2);
  assert.equal(await failed(before, 2), 1);
  await begin(source, [untried, before]);
  await end(source);
  assert.deepEqual(await attempts([untried, before]), [row(before, 1, null)]);
});

void test('a document that was tried alone and only stopped waits alone again', async () => {
  const [only] = await documents(1);
  await begin(source, [only]);
  await recover(source);
  assert.deepEqual(await begin(source, []), [{ doc: only, single: true }]);
  await end(source);
  assert.deepEqual(await attempts([only]), [row(only, 0, 'alone')]);
});

void test('failures go on counting after the first and the second restart, and stop at three', async () => {
  const [only] = await documents(1);
  const seen: (number | null)[] = [];
  for (let i = 0; i < 4; i++) {
    seen.push(await failed(only, 2));
    await runner.restart();
    await recover(source);
  }
  assert.deepEqual(seen, [1, 2, 3, 3]);
  assert.deepEqual(await attempts([only]), [row(only, 3, null)]);
});

void test('the links and the search index of a document are counted apart', async () => {
  const [only] = await documents(1);
  assert.equal(await failed(only, 2, 'index'), 1);
  assert.equal(await failed(only, 2, 'index'), 2);
  assert.equal(await failed(only, 2, 'link'), 1);
});

void test('a failure of a text that has been replaced is not counted', async () => {
  const [only] = await documents(1);
  await save(only);
  assert.equal(await failed(only, 2), null);
  assert.deepEqual(await attempts([only]), []);
});

void test('a failure that comes after the links were brought up to date is not counted', async () => {
  const [only] = await documents(1);
  await catchUp(only);
  assert.equal(await failed(only, 2), null);
  assert.deepEqual(await attempts([only]), []);
  assert.equal(await failed(only, 2, 'index'), 1, 'the search index has its own state');
});

void test('a new text starts from none', async () => {
  const [only] = await documents(1);
  await alreadyFailed(only);
  await save(only);
  assert.equal(await failed(only, 3), 1);
  assert.deepEqual(await attempts([only]), [row(only, 1, null, 3)]);
});

void test('a document that was given up is not started again, and is once its text changes', async () => {
  const [given, other] = await documents(2);
  await alreadyFailed(given);
  assert.deepEqual(await begin(source, [given, other]), [{ doc: other, single: false }]);
  await end(source);
  await save(given);
  assert.deepEqual(await begin(source, [given]), [{ doc: given, single: false }]);
  assert.deepEqual(await attempts([given]), [row(given, 0, 'batch', 3)]);
});

void test('a document is not tried before its time after a failure', async () => {
  const [waiting, other] = await documents(2);
  assert.equal(await failed(waiting, 2, 'link', ['1 hour', '2 hours']), 1);
  assert.deepEqual(await begin(source, [waiting, other]), [{ doc: other, single: false }]);
});

void test('the wait after the second failure is the second one, and after the third there is none', async () => {
  const [only] = await documents(1);
  const minutes = async () => (await sql<{ minutes: number | null }>`select round(extract(epoch from next_try_at - updated_at) / 60)::int
    as minutes from kb_link_attempts where tenant_id = ${tenantId} and doc_id = ${only}`.execute(admin)).rows[0].minutes;
  const waits: (number | null)[] = [];
  for (let i = 0; i < 3; i++) {
    await failed(only, 2, 'link', ['5 minutes', '30 minutes']);
    waits.push(await minutes());
  }
  assert.deepEqual(waits, [5, 30, null]);
});

void test('what was started before has to be cleaned up before anything else starts', async () => {
  const [first, other] = await documents(2);
  await begin(source, [first]);
  await assert.rejects(begin(source, [other]), notTheRunner);
  assert.deepEqual(await attempts([first, other]), [row(first, 0, 'batch')]);
});

void test('links that caught up take their failures along, whoever did it, and leave those of the search index', async () => {
  const [only] = await documents(1);
  await alreadyFailed(only);
  await alreadyFailed(only, 2, 'index');
  await catchUp(only);
  assert.deepEqual(await attempts([only]), [{ ...row(only, 2, null), kind: 'index' }]);
});

void test('a failure waits for a save of the same document and then does not count for the old text', async () => {
  const [only] = await documents(1);
  const { answer, waited } = await during((operation) => admin.transaction().execute(operation), (tx) => saveIn(tx, only),
    () => failed(only, 2));
  assert.equal(waited, true, 'the document is locked before its version is looked at');
  assert.equal(answer, null);
  assert.deepEqual(await attempts([only]), []);
});

void test('a rename that comes with the third failure waits for it, and lists the document', async () => {
  const target = await doc(place, { name: 'Old name' });
  const linker = await doc(place, { body: 'FAKE see [[Old name]]' });
  await alreadyFailed(linker, 2);
  const { waited } = await during(runner.open, async (tx) => { assert.equal(await failedIn(tx, linker, 2), 3); },
    () => as('alice')((tx) => renameIn(tx, 'alice', target, 'New name')));
  assert.equal(waited, true);
  assert.deepEqual(await attempts([linker]), [row(linker, 3, null)], 'one failure, once');
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [linker], 'the rename saw the third failure');
});

void test('a failure that comes during a rename waits for it, and counts once', async () => {
  const target = await doc(place, { name: 'Old name' });
  const linker = await doc(place, { body: 'FAKE see [[Old name]]' });
  await alreadyFailed(linker, 1);
  const { answer, waited } = await during(as('alice'), (tx) => renameIn(tx, 'alice', target, 'New name'), () => failed(linker, 2));
  assert.equal(waited, true);
  assert.equal(answer, 2);
  assert.deepEqual(await attempts([linker]), [row(linker, 2, null)]);
  assert.deepEqual(await repairs(source), [], 'it had not been given up when the document was renamed');
});

void test('deleting a document or its source for good takes the counts along', async () => {
  const [one, two] = await documents(2);
  await alreadyFailed(one);
  await alreadyFailed(two, 1);
  await assert.doesNotReject(asWriter((tx) => sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${one}`.execute(tx)),
    'a count does not hold a document back');
  assert.deepEqual(await attempts([one, two]), [row(two, 1, null)]);
  await assert.doesNotReject(cleanUp(), 'nor a whole source');
  assert.deepEqual(await attempts([one, two]), []);
});
