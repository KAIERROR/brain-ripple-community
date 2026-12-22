import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { audit } from '@brain-ripple/audit';
import { RawNode, sql } from 'kysely';
import type { QueryId } from 'kysely';
import type { DbTransaction } from '../src/db.ts';
import { sharedSyncDb } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { LinkBackfill } from '../src/kb-link-backfill.ts';
import { KbPersonalRetention } from '../src/kb-retention.ts';
import { TestAuthzSync } from './fga-test.ts';
import { admin, alreadyFailed, attempts, begin, bodyOf, catchUp, cleanUp, db, doc, during, folder, leaveLongAgo, newSource, people, recover,
  repairs, runner, save, setUp, tearDown, tenantId, trash } from './kb-link-repairs-world.ts';
import type { Folder, Who } from './kb-link-repairs-world.ts';
import { previewingMemoryAuthz } from './kb-space-fixture.ts';

// The work that brings the links of documents up to their texts (193), against the database: what it writes, what it counts
// as a failure, and what happens when somebody else is at the same documents.
const authz = Object.assign(previewingMemoryAuthz(), { listReadableKbDocs: async (tenant: string) =>
  (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenant}`.execute(admin)).rows.map((row) => row.id) });
const sync = new TestAuthzSync(db, authz, () => undefined, { retry: { off: 'nothing here waits for the permission service' } });
const kb = new KbService(db, sync);

const logged: string[] = [];
const log = (message: string) => { logged.push(message); };
const work = (own = db, options: { batchMs?: number } = {}) => new LinkBackfill(own, sharedSyncDb(), log, options);

let source: string;
let place: Folder;
let target: string;
before(setUp);
beforeEach(async () => {
  source = await newSource();
  place = await folder(source, 'tenant');
  target = await doc(place, { name: 'Old name', caughtUp: true });
  logged.length = 0;
});
afterEach(cleanUp);
after(tearDown);

const session = (who: Who) => ({ tenantId: people[who].tenant, userId: people[who].id });
const nothing = () => Promise.resolve();
const rename = (name: string, service = kb, base_rev = 2) =>
  service.renameDoc(session('bob'), target, { base_rev, path: place.name + '/' + name + '.md' }, nothing);
/** Documents whose links are not worked out yet, in the order in which the work takes them. */
const behind = async (count: number, body = 'FAKE [[Old name]]', where = place) =>
  (await Promise.all(Array.from({ length: count }, () => doc(where, { body })))).toSorted();
/** What is there of each of these: its version, that of its links, and where they lead. */
const state = async (ids: readonly string[]) => (await sql<{ rev: number; links_rev: number; links: string[] }>`select d.rev, d.links_rev,
    array(select l.target_key || ' > ' || coalesce(l.to_doc_id, 'nowhere') from kb_links l where l.tenant_id = d.tenant_id
      and l.from_doc_id = d.id order by l.ord) as links
  from kb_docs d where d.tenant_id = ${tenantId} and d.id = any(${[...ids]}::text[]) order by d.id`.execute(admin)).rows;
const waiting = { rev: 2, links_rev: 1, links: [] };
const worked = (rev = 2, name = 'old name') => ({ rev, links_rev: rev, links: [name + ' > ' + target] });
/** The failures of a document, and how long it is left alone after the last one. */
const failures = async (id: string) => (await sql<{ rev: number; failures: number; error_code: string | null;
  wait: number | null }>`select rev, failures, error_code, round(extract(epoch from next_try_at - updated_at))::int as wait from kb_link_attempts
  where tenant_id = ${tenantId} and doc_id = ${id}`.execute(admin)).rows;
const waitIsOver = (id: string) => sql`update kb_link_attempts set next_try_at = now() - interval '1 second'
  where tenant_id = ${tenantId} and doc_id = ${id}`.execute(admin);
/** A database on which the documents of each batch that is begun (193 br_kb_link_begin) are written down, and how many of
 *  those batches had any of `ids`. Not the xmin of the links: each document is written under a savepoint of its own, which
 *  gives its rows an id of their own, so that counts documents and not batches. */
function batches() {
  const begun: string[][] = [];
  const asked = new Set<QueryId>();
  const own = db.withPlugin({
    transformQuery: ({ node, queryId }) => {
      if (RawNode.is(node) && node.sqlFragments.some((part) => part.includes('br_kb_link_begin'))) asked.add(queryId);
      return node;
    },
    transformResult: ({ result, queryId }) => {
      if (asked.delete(queryId)) begun.push((result.rows as { doc: string }[]).map((row) => row.doc));
      return Promise.resolve(result);
    },
  });
  return { own, of: (ids: readonly string[]) => begun.filter((docs) => docs.some((doc) => ids.includes(doc))).length };
}

/** While `run` runs, the links of these documents cannot be written; with `late`, that shows only at the commit. */
async function withFault(ids: readonly string[], run: () => Promise<unknown>, { code = 'P0001', late = false } = {}) {
  const fault = 'kb_backfill_fault_' + ids[0].slice(-12);
  await sql.raw(`create function ${fault}() returns trigger language plpgsql as $f$ begin
      raise exception 'FAKE fault in [[Old name]]' using errcode = '${code}'; end $f$;
    create ${late ? 'constraint trigger' : 'trigger'} ${fault} ${late ? 'after' : 'before'} insert on kb_links
      ${late ? 'deferrable initially deferred' : ''} for each row when (new.from_doc_id = any ('{${ids.join(',')}}'::text[]))
      execute function ${fault}()`).execute(admin);
  try {
    await run();
  } finally {
    await sql.raw(`drop trigger ${fault} on kb_links; drop function ${fault}()`).execute(admin);
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
/** Something that would take for ever fails the test. */
const inTime = <T>(answer: Promise<T>) => Promise.race([answer, new Promise<never>((_resolve, reject) => {
  setTimeout(() => { reject(new Error('fixture: it still waits')); }, 12_000).unref();
})]);
/** A database on which somebody stands still after a statement with the last of `steps`, once those before it came, until
 *  `goOn`. */
function haltingAt(...steps: string[]) {
  let at: QueryId | undefined;
  let arrive = () => { /* set below */ }, goOn = () => { /* set below */ };
  const there = new Promise<void>((resolve) => { arrive = resolve; }), on = new Promise<void>((resolve) => { goOn = resolve; });
  const own = db.withPlugin({
    transformQuery: ({ node, queryId }) => {
      if (steps.length > 0 && RawNode.is(node) && node.sqlFragments.some((part) => part.includes(steps[0]))) {
        steps.shift();
        if (steps.length === 0) at = queryId;
      }
      return node;
    },
    transformResult: async ({ result, queryId }) => {
      if (queryId === at) {
        arrive();
        // A test that failed meanwhile keeps no connection.
        setTimeout(() => { goOn(); }, 15_000).unref();
        await on;
      }
      return result;
    },
  });
  return { own, there: inTime(there), goOn: () => { goOn(); } };
}
/** After it is written down what a batch begins, and before that batch has the lock on its source. */
const begun = ['br_kb_link_begin', "set_config('lock_timeout'"];
const somebodyWaits = async () => {
  for (let i = 0; i < 250; i++) {
    if ((await sql`select from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`
      .execute(admin)).rows.length > 0) return true;
    await pause(20);
  }
  return false;
};
const lockSource = (tx: DbTransaction, id = source) => sql`select from kb_sources where tenant_id = ${tenantId} and id = ${id}
  for no key update`.execute(tx);
const asAdmin = <T>(operation: (tx: DbTransaction) => Promise<T>) => admin.transaction().execute(operation);

void test('texts get their links, documents in the trash wait, and the lock of the only process is given back', async () => {
  const late = await behind(3), [thrown] = await behind(1);
  await trash('boss', thrown, true);
  const batch = batches();
  await work(batch.own).round();
  assert.deepEqual([await state(late), await state([thrown])], [[worked(), worked(), worked()], [waiting]]);
  assert.equal(batch.of(late), 1, 'small documents are one batch');
  assert.deepEqual([await attempts([...late, thrown]), logged], [[], []]);
  assert.equal(await runner.take(), true, 'another process can go on');
  await runner.release();
});

void test('while another process is at it, nothing is done and nothing it has begun is counted', async () => {
  const late = await behind(2);
  assert.equal(await runner.take(), true);
  try {
    await begin(source, late);
    const was = await attempts(late);
    await work().round();
    assert.deepEqual([await state(late), await attempts(late), logged], [[waiting, waiting], was, []]);
  } finally {
    await runner.close();
  }
});

/** Another process begins these and is gone without a word. */
async function abandoned(ids: string[]) {
  const single = (await begin(source, ids)).map((row) => row.single);
  await runner.restart();
  await runner.release();
  return single;
}

void test('what a process that is gone had begun is tried one by one, and counts as no failure', async () => {
  const late = await behind(2);
  await runner.take();
  assert.deepEqual(await abandoned(late), [false, false]);
  const batch = batches();
  await work(batch.own).round();
  assert.deepEqual([await state(late), await attempts(late), logged], [[worked(), worked()], [], []]);
  assert.equal(batch.of(late), 2, 'each one by itself');
});

void test('a document that took a process down while it was tried alone is a failure, and the others go on without it', async () => {
  const [bad, good] = await behind(2);
  await runner.take();
  await abandoned([bad]);
  await runner.take();
  await recover(source);
  assert.deepEqual(await abandoned([]), [true]);
  await work().round();
  assert.deepEqual(await state([bad, good]), [waiting, worked()]);
  assert.deepEqual(await failures(bad), [{ rev: 2, failures: 1, error_code: 'interrupted', wait: 30 }]);
  await waitIsOver(bad);
  await work().round();
  assert.deepEqual([await state([bad]), await attempts([bad])], [[worked()], []]);
});

void test('one document that fails keeps no other from its links, and is tried three times with a wait in between', async () => {
  const [bad, good] = await behind(2);
  const line = (times: number) => '[kb] links of ' + bad + ' version 2 failed ' + String(times) + ' of 3 times (write_failed, P0001)';
  await withFault([bad], async () => {
    for (const [times, wait] of [[1, 30], [2, 120], [3, null]] as const) {
      // Each time as after a restart, and once more before the wait is over.
      await work().round();
      await work().round();
      assert.deepEqual(await failures(bad), [{ rev: 2, failures: times, error_code: 'write_failed', wait }]);
      assert.deepEqual(await state([bad, good]), [waiting, worked()]);
      if (times < 3) await waitIsOver(bad);
    }
    await work().round();
  });
  assert.deepEqual(logged, [1, 2, 3].map(line), 'ids, version and codes, and neither a name nor what the database said');
  await work().round();
  assert.deepEqual(await state([bad]), [waiting], 'after three times it is left alone');
  await save(bad, 'FAKE again [[Old name]]');
  await work().round();
  assert.deepEqual([await state([bad]), await attempts([bad])], [[worked(3)], []], 'a new text is tried again');
});

void test('an error that takes the whole batch along is counted for each document', async () => {
  const late = await behind(2);
  await withFault(late, async () => { await work().round(); }, { late: true });
  assert.deepEqual(await state(late), [waiting, waiting]);
  for (const id of late) assert.deepEqual(await failures(id), [{ rev: 2, failures: 1, error_code: 'write_failed', wait: 30 }]);
  assert.deepEqual(logged.toSorted(), late.map((id) => '[kb] links of ' + id + ' version 2 failed 1 of 3 times (write_failed, P0001)'));
});

void test('a statement that takes too long is told apart, and a lock of somebody else is no failure', async () => {
  const [bad] = await behind(1);
  await withFault([bad], async () => { await work().round(); }, { code: '55P03' });
  assert.deepEqual([await state([bad]), await attempts([bad]), logged], [[waiting], [], []]);
  await withFault([bad], async () => { await work().round(); }, { code: '57014' });
  assert.deepEqual((await failures(bad)).map((row) => row.error_code), ['timeout']);
});

void test('a batch ends when its time is over but not before one document, and a round goes on until all are done', async () => {
  const late = await behind(3);
  const batch = batches();
  await work(batch.own, { batchMs: 0 }).round();
  assert.deepEqual(await state(late), [worked(), worked(), worked()]);
  assert.equal(batch.of(late), 3);
});

void test('a batch ends before a million bytes of text, but a longer document gets its turn', async () => {
  const text = (length: number) => 'FAKE [[Old name]] ' + 'x'.repeat(length);
  const long = [...await behind(2, text(600_000)), ...await behind(1, text(1_100_000))];
  const batch = batches();
  await work(batch.own, { batchMs: 60_000 }).round();
  assert.deepEqual(await state(long), [worked(), worked(), worked()]);
  assert.equal(batch.of(long), 3);
});

void test('a stop lets the document at hand be finished, and what is left counts as no failure', async () => {
  const late = await behind(3);
  const { own, there, goOn } = haltingAt('savepoint one_document');
  const backfill = work(own);
  backfill.start(5);
  await there;
  let over = false;
  const stopped = backfill.stop().then(() => { over = true; });
  await pause(100);
  assert.equal(over, false, 'the end waits for the document');
  goOn();
  await stopped;
  assert.deepEqual([await state(late), await attempts(late), logged], [[worked(), waiting, waiting], [], []]);
  assert.equal(await runner.take(), true, 'the next process can go on');
  await runner.release();
});

void test('a document that somebody has open for a change is left for later, without a failure', async () => {
  const late = await behind(3), [held] = late;
  const { own, there, goOn } = haltingAt(...begun);
  const round = work(own).round();
  await there;
  await asAdmin(async (tx) => {
    await sql`select from kb_docs where tenant_id = ${tenantId} and id = ${held} for update`.execute(tx);
    goOn();
    await inTime(round);
  });
  assert.deepEqual([await state(late), await attempts(late), logged], [[waiting, worked(), worked()], [], []]);
});

void test('a source that somebody has for long is left for later, and another one gets its links', async () => {
  const [held] = await behind(1);
  const elsewhere = await folder(await newSource(), 'tenant');
  const [free] = await behind(1, 'FAKE [[Nobody]]', elsewhere);
  await asAdmin(async (tx) => {
    await lockSource(tx);
    await inTime(work().round());
  });
  assert.deepEqual(await state([held]), [waiting]);
  assert.deepEqual(await state([free]), [{ rev: 2, links_rev: 2, links: ['nobody > nowhere'] }]);
  assert.deepEqual([await attempts([held]), logged], [[], []]);
});

void test('a batch waits for a change in its source and reads the files after it', async () => {
  const [late] = await behind(1, 'FAKE [[New name]]');
  const { own, there, goOn } = haltingAt(...begun);
  const round = work(own).round();
  await there;
  const { waited } = await during(asAdmin, async (tx) => {
    await lockSource(tx);
    await sql`update kb_docs set path = ${place.name + '/New name.md'} where tenant_id = ${tenantId} and id = ${target}`.execute(tx);
  }, () => { goOn(); return round; });
  assert.equal(waited, true);
  assert.deepEqual(await state([late]), [worked(2, 'new name')]);
});

void test('a new name that comes while links are worked out waits for them and then changes every text', async () => {
  const late = await behind(3);
  await alreadyFailed(late[1], 2);
  const { own, there, goOn } = haltingAt('savepoint one_document');
  const round = work(own, { batchMs: 60_000 }).round();
  await there;
  const renamed = rename('New name');
  assert.equal(await somebodyWaits(), true);
  goOn();
  const [answer] = await inTime(Promise.all([renamed, round]));
  assert.deepEqual(answer.status === 'saved' && [answer.updated.toSorted(), answer.not_updated], [late, []]);
  for (const id of late) assert.equal(await bodyOf(id), 'FAKE [[New name]]');
  await work().round();
  assert.deepEqual(await state(late), late.map(() => worked(3, 'new name')));
  assert.deepEqual([await attempts([...late, target]), await repairs(source), logged], [[], [], []]);
});

void test('links that are worked out while a new name comes wait for it and are those of the new texts', async () => {
  // The renamed document itself is behind, and it had failed before. The others are not, so the new name need not wait.
  const linking = await behind(2);
  for (const id of linking) await catchUp(id, [{ key: 'old name', to: target }]);
  await save(target, 'FAKE about [[Old name]]');
  await alreadyFailed(target, 2);
  const atWork = haltingAt(...begun), renaming = haltingAt('br_kb_link_lock(');
  const round = work(atWork.own).round();
  await atWork.there;
  const renamed = rename('New name', new KbService(renaming.own, sync), 3);
  await renaming.there;
  atWork.goOn();
  assert.equal(await somebodyWaits(), true);
  renaming.goOn();
  const [answer] = await inTime(Promise.all([renamed, round]));
  assert.deepEqual(answer.status === 'saved' && [answer.updated.toSorted(), answer.not_updated], [linking, []]);
  await work().round();
  assert.deepEqual([await state(linking), await state([target])], [linking.map(() => worked(3, 'new name')), [worked(4, 'new name')]]);
  assert.deepEqual([await attempts([...linking, target]), await repairs(source), logged], [[], [], []]);
});

void test('new names and links at the same time come to an end, whoever is first', async () => {
  const late = await behind(6);
  for (const [at, name] of ['Second name', 'Third name', 'Fourth name', 'Fifth name'].entries()) {
    const [first] = await inTime(Promise.all([rename(name, kb, 2 + at), work().round(), work().round()]));
    await work().round();
    // One that came too early comes again, and then nothing is in its way.
    if (first.status !== 'saved') {
      assert.deepEqual(first, { status: 'conflict', reason: 'links_pending', rev: -1 });
      assert.equal((await rename(name, kb, 2 + at)).status, 'saved');
      await work().round();
    }
    assert.deepEqual(await state(late), late.map(() => worked(3 + at, name.toLowerCase())));
  }
  assert.deepEqual([await attempts([...late, target]), await repairs(source), logged], [[], [], []]);
});

void test('a document that failed three times stays on the list after a new name until its links are right', async () => {
  const [bad] = await behind(1);
  await withFault([bad], async () => {
    for (let times = 0; times < 3; times++) {
      await work().round();
      if (times < 2) await waitIsOver(bad);
    }
  });
  assert.equal((await rename('New name')).status, 'saved');
  const listed = [{ doc_id: bad, target_id: target, target_rev_before: 2, target_rev_after: 3, status: 'retryable' }];
  await work().round();
  assert.deepEqual([await repairs(source), await state([bad])], [listed, [waiting]]);
  await save(bad, 'FAKE again [[Old name]]');
  await work().round();
  assert.deepEqual([await repairs(source), await state([bad])], [listed, [{ rev: 3, links_rev: 3, links: ['old name > nowhere'] }]],
    'its links are worked out, but they still have the old name');
  await save(bad, 'FAKE again [[New name]]');
  await work().round();
  assert.deepEqual([await repairs(source), await state([bad])], [[], [worked(4, 'new name')]]);
});

// ---- What deletes documents for good --------------------------------------------------------------------------------
/** Has the source until the other one waits for it, and can then still lock the document: that one has locked nothing. */
const beforeTheDocument = (id: string) => <T>(operation: (tx: DbTransaction) => Promise<T>) => asAdmin(async (tx) => {
  const result = await operation(tx);
  await sql`select from kb_docs where tenant_id = ${tenantId} and id = ${id} for update nowait`.execute(tx);
  return result;
});

void test('deleting a document for good waits for the links of its source before it locks the document', async () => {
  await trash('boss', target, true);
  const { answer, waited } = await during(beforeTheDocument(target), lockSource, () => kb.purgeDoc(session('boss'), target, nothing));
  assert.equal(waited, true);
  assert.deepEqual(answer, { status: 'purged', revision_count: 2 });
});

void test('emptying the folder of somebody who left waits for the links of its source before it locks a document', async () => {
  const theirs = await doc(await folder(source, 'personal', ['erin']), { name: 'Theirs' });
  await leaveLongAgo('erin');
  const retention = new KbPersonalRetention(db, audit, nothing, log);
  const { waited } = await during(beforeTheDocument(theirs), lockSource, () => retention.sweep());
  assert.equal(waited, true);
  assert.deepEqual(await state([theirs]), []);
});
