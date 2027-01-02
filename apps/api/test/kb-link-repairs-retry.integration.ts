import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { audit } from '@brain-ripple/audit';
import { kbMaxFileBytes } from '@brain-ripple/contracts/kb';
import { sql } from 'kysely';
import type { Audit } from '../src/audit-port.ts';
import type { DbTransaction } from '../src/db.ts';
import { KbService, rebuildLinks } from '../src/kb.ts';
import { retryLinkRepairs } from '../src/kb-link-repairs.ts';
import { TestAuthzSync } from './fga-test.ts';
import { admin, alreadyFailed, archive, as, asWriter, bodyOf, catchUp, cleanUp, db, doc, during, folder, givenUp, newSource, people,
  rebuild, rename, repairs, retry, setUp, share, tearDown, tenantId, trash } from './kb-link-repairs-world.ts';
import type { Folder, Who } from './kb-link-repairs-world.ts';
import { previewingMemoryAuthz } from './kb-space-fixture.ts';

// A person tries again to put the links of a document right that a rename passed over (193): the API writes the text, one
// new version for all of it. The permission service allows every document of the company here unless a test says otherwise,
// so what the database refuses is seen by itself.
const refused = new Set<string>();
const authz = Object.assign(previewingMemoryAuthz(), { listReadableKbDocs: async (tenant: string) =>
  (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenant}`.execute(admin)).rows
    .map((row) => row.id).filter((id) => !refused.has(id)) });
const logged: string[] = [];
const kb = new KbService(db, new TestAuthzSync(db, authz, () => undefined, { retry: { off: 'nothing here is pushed to the permission service' } }),
  (message) => { logged.push(message); });
/** The sources whose index was queued. */
const queued: string[] = [];
const queue = (_tenant: string, sourceId: string) => {
  queued.push(sourceId);
  return Promise.resolve();
};

let source: string;
before(setUp);
beforeEach(async () => {
  source = await newSource();
  refused.clear();
  logged.length = 0;
  queued.length = 0;
  kb.onSynced = queue;
});
afterEach(cleanUp);
after(tearDown);

const session = (who: Who) => ({ tenantId: people[who].tenant, userId: people[who].id });
const again = (who: Who, id: string, records: Audit = audit) => retryLinkRepairs(kb, records, session(who), id);
const nobodys = { status: 'not_found' };

/** All that trying again could change. */
const stateOf = async (id: string) => ({
  doc: (await sql<{ path: string; rev: number; links_rev: number }>`select path, rev, links_rev from kb_docs
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows,
  body: await bodyOf(id),
  versions: (await sql<{ rev: number; origin: string; author_id: string | null }>`select rev, origin, author_id from kb_revisions
    where tenant_id = ${tenantId} and doc_id = ${id} order by rev`.execute(admin)).rows,
  repairs: await repairs(source),
  records: (await sql<{ actor_id: string; metadata: unknown }>`select actor_id, metadata from audit_records where tenant_id = ${tenantId}
    and action = 'kb.link_repairs_written' and object_id = ${id} order by seq`.execute(admin)).rows,
  queued: [...queued],
});
const linksOf = async (id: string) => (await sql<{ target_key: string; to_doc_id: string | null }>`select target_key, to_doc_id from kb_links
  where tenant_id = ${tenantId} and from_doc_id = ${id} order by ord`.execute(admin)).rows;

/** A document of the whole company. */
const company = async (name: string) => doc(await folder(source, 'tenant'), { name, caughtUp: true });
/** A document of `place` that names 'Old name' and was passed over when that one was renamed to 'New name'. */
async function passedOver(place?: Folder, level: 'public' | 'internal' = 'internal') {
  const target = await company('Old name');
  const given = await givenUp(place ?? await folder(source, 'channel', ['bob']), ['Old name'], { level });
  await rename('boss', target, 'New name');
  assert.deepEqual((await repairs(source)).map((repair) => [repair.doc_id, repair.status]), [[given, 'retryable']]);
  return { given, target };
}

/** A request that would wait for good is given up here, so that the test fails and does not hang. */
const inTime = <T>(answer: Promise<T>) => Promise.race([answer, new Promise<never>((_resolve, reject) => {
  setTimeout(() => { reject(new Error('fixture: it still waits for the lock')); }, 12_000).unref();
})]);
/** A transaction of somebody else that holds what `lock` takes while `request` runs. */
const whileHeld = <T>(lock: (tx: DbTransaction) => Promise<unknown>, request: () => Promise<T>) => admin.transaction().execute(async (tx) => {
  await lock(tx);
  return inTime(request());
});
const lockSource = (tx: DbTransaction) => sql`select from kb_sources where tenant_id = ${tenantId} and id = ${source}
  for no key update`.execute(tx);
const lockDoc = (id: string) => (tx: DbTransaction) => sql`select from kb_docs where tenant_id = ${tenantId} and id = ${id} for update`.execute(tx);

// ---- What is written -----------------------------------------------------------------------------------------------
void test('the old name becomes the new one in one more version, and the document goes off the list', async () => {
  const { given, target } = await passedOver();
  const before = await stateOf(given);
  assert.deepEqual(await again('bob', given), { status: 'done', rev: 3, changed: true });
  assert.deepEqual(await stateOf(given), {
    doc: [{ path: before.doc[0].path, rev: 3, links_rev: 3 }],
    body: 'FAKE text [[New name]]',
    versions: [...before.versions, { rev: 3, origin: 'rename', author_id: people.bob.id }],
    repairs: [],
    records: [{ actor_id: people.bob.id, metadata: { rev: 3 } }],
    queued: [source],
  });
  assert.deepEqual(await linksOf(given), [{ target_key: 'new name', to_doc_id: target }]);
});

void test('with nothing left to write there is no other version, no record and no indexing', async () => {
  const { given } = await passedOver();
  await again('bob', given);
  const before = await stateOf(given);
  assert.deepEqual(await again('bob', given), { status: 'done', rev: 3, changed: false });
  assert.deepEqual(await stateOf(given), before);
});

void test('a document renamed twice is linked by the name it has now, from both of its old names', async () => {
  const target = await company('Old name');
  const place = await folder(source, 'channel', ['bob']);
  const [first, both] = [await givenUp(place, ['Old name']), await givenUp(place, ['Old name', 'Second name'])];
  await rename('boss', target, 'Second name');
  await rename('boss', target, 'Third name');
  assert.deepEqual(await again('bob', first), { status: 'done', rev: 3, changed: true });
  assert.equal(await bodyOf(first), 'FAKE text [[Third name]]');
  assert.deepEqual(await again('bob', both), { status: 'done', rev: 3, changed: true });
  assert.equal(await bodyOf(both), 'FAKE text [[Third name]] [[Third name]]');
  assert.deepEqual(await repairs(source), []);
});

void test('an old name in a version that the person may not read is put right all the same', async () => {
  const { given, target } = await passedOver();
  const elsewhere = await folder(source, 'channel', ['dave']);
  await sql`update kb_revisions set space_id = ${elsewhere.space} where tenant_id = ${tenantId} and doc_id = ${target} and rev = 2`.execute(admin);
  assert.deepEqual((await as('bob')((tx) => sql<{ rev: number }>`select rev from kb_revisions where tenant_id = ${tenantId}
    and doc_id = ${target} and rev = 2`.execute(tx))).rows, []);
  assert.deepEqual(await again('bob', given), { status: 'done', rev: 3, changed: true });
  assert.equal(await bodyOf(given), 'FAKE text [[New name]]');
});

// ---- What a person has to look at ----------------------------------------------------------------------------------
void test('what a person may not read stays as it is and is said to need a look, the rest is put right', async () => {
  const [hidden, open] = [await doc(await folder(source, 'channel', ['dave']), { name: 'Hidden name', caughtUp: true }), await company('Old name')];
  const given = await givenUp(await folder(source, 'personal', ['bob']), ['Hidden name', 'Old name']);
  await rename('dave', hidden, 'Its new name');
  await rename('boss', open, 'New name');
  assert.deepEqual(await again('bob', given), { status: 'manual', rev: 3, changed: true });
  assert.equal(await bodyOf(given), 'FAKE text [[Hidden name]] [[New name]]');
  assert.deepEqual((await repairs(source)).map((repair) => repair.target_id), [hidden]);
  assert.deepEqual(await again('bob', given), { status: 'manual', rev: 3, changed: false });
});

void test('a name that two documents had is left alone, as nobody can tell which one was meant', async () => {
  const first = await company('Old name');
  const given = await givenUp(await folder(source, 'channel', ['bob']), ['Old name']);
  await rename('boss', first, 'New name');
  const second = await company('Old name');
  await rename('boss', second, 'Another name');
  assert.equal((await retry('bob', given)).filter((row) => row.action === 'rename').length, 2, 'the database offers both');
  assert.deepEqual(await again('bob', given), { status: 'manual', rev: 2, changed: false });
  assert.equal(await bodyOf(given), 'FAKE text [[Old name]]');
});

void test('a name that a document they may not read once had is left alone, with the answer they get for one they may read', async () => {
  const answers: unknown[] = [];
  for (const [kind, who] of [['tenant', 'boss'], ['channel', 'dave']] as const) {
    source = await newSource();
    const other = await doc(await folder(source, kind, ['dave']), { name: 'Old name', caughtUp: true });
    // Before anything was passed over, so no repair names it.
    await rename(who, other, 'Another name');
    const { given } = await passedOver();
    assert.equal((await as('bob')((tx) => sql`select from kb_docs where tenant_id = ${tenantId} and id = ${other}`.execute(tx))).rows.length,
      kind === 'tenant' ? 1 : 0);
    answers.push(await again('bob', given));
    assert.equal(await bodyOf(given), 'FAKE text [[Old name]]');
    assert.equal((await repairs(source)).length, 1, 'it is still on the list');
  }
  assert.deepEqual(answers, [{ status: 'manual', rev: 2, changed: false }, { status: 'manual', rev: 2, changed: false }]);
});

void test('a longer name that has the old one in it is another name', async () => {
  await company('My Old name');
  const { given } = await passedOver();
  assert.deepEqual(await again('bob', given), { status: 'done', rev: 3, changed: true });
});

void test('a rename that comes between the two looks at the list waits for the next try', async () => {
  const target = await company('Old name');
  const given = await givenUp(await folder(source, 'channel', ['bob']), ['Old name', 'Second name']);
  await rename('boss', target, 'Second name');
  // The transactions of a try: what the person may read, the first look, the names before, and the second look that writes.
  let begun = 0;
  const between = { transaction: () => ({ execute: async <T>(operation: (tx: DbTransaction) => Promise<T>) => {
    if (++begun === 4) await rename('boss', target, 'Third name');
    return db.transaction().execute(operation);
  } }) } as unknown as typeof db;
  const other = new KbService(between, kb.sync, (message) => { logged.push(message); });
  assert.deepEqual(await retryLinkRepairs(other, audit, session('bob'), given), { status: 'manual', rev: 3, changed: true });
  assert.equal(await bodyOf(given), 'FAKE text [[Third name]] [[Second name]]');
  assert.deepEqual((await repairs(source)).map((repair) => repair.target_rev_before), [3]);
  assert.deepEqual(await again('bob', given), { status: 'done', rev: 4, changed: true });
  assert.equal(await bodyOf(given), 'FAKE text [[Third name]] [[Third name]]');
});

void test('a text that would get too long is not written, not even the part that would fit', async () => {
  const [shorter, longer] = [await company('Old name'), await company('Second name')];
  const links = ' [[Old name]] [[Second name]]';
  const body = 'x'.repeat(kbMaxFileBytes - links.length) + links;
  const given = await doc(await folder(source, 'channel', ['bob']), { body });
  await alreadyFailed(given);
  await rename('boss', shorter, 'New');
  await rename('boss', longer, 'A name that is a good deal longer');
  const before = await stateOf(given);
  assert.deepEqual(await again('bob', given), { status: 'too_large', rev: 2, changed: false });
  const { doc: [now], ...rest } = await stateOf(given);
  const { doc: [was], ...restBefore } = before;
  assert.deepEqual(now, { ...was, links_rev: 2 });
  assert.equal(rest.body === restBefore.body, true, 'the text is the same');
  assert.deepEqual({ ...rest, body: '' }, { ...restBefore, body: '' });
});

// ---- Who may try again ---------------------------------------------------------------------------------------------
void test('a document that is not theirs to repair is answered like one that is not there, whatever the reason', async () => {
  const { given: inChannel } = await passedOver(await folder(source, 'channel', ['bob', 'gina', 'alice']), 'public');
  const own = await givenUp(await folder(source, 'personal', ['alice']), ['Old name']);
  const shared = await givenUp(await folder(source, 'personal', ['alice']), ['Old name']);
  await share(shared, 'bob');
  const ofCompany = await givenUp(await folder(source, 'tenant'), ['Old name']);
  const refusals: [string, Who, string][] = [['not there', 'bob', 'kbd_kblink_none'], ['somebody elses', 'bob', own],
    ['shared to read', 'bob', shared], ['a guest who only reads', 'gina', inChannel], ['of the company, for the core', 'bob', ofCompany],
    ['another company', 'stranger', inChannel]];
  for (const [why, who, id] of refusals) {
    const before = id === 'kbd_kblink_none' ? null : await stateOf(id);
    assert.deepEqual(await again(who, id), nobodys, why);
    if (before) assert.deepEqual(await stateOf(id), before, why);
  }
  for (const [why, set] of [['archived', (on: boolean) => archive(inChannel, on)],
    ['in the trash', (on: boolean) => trash('alice', inChannel, on)]] as const) {
    await set(true);
    const before = await stateOf(inChannel);
    for (const who of ['alice', 'bob'] as const) assert.deepEqual(await again(who, inChannel), nobodys, why);
    assert.deepEqual(await stateOf(inChannel), before, why);
    await set(false);
  }
  assert.deepEqual(await again('bob', inChannel), { status: 'done', rev: 3, changed: true });
});

void test('a document that the permission service does not allow is answered the same', async () => {
  const { given } = await passedOver();
  refused.add(given);
  const before = await stateOf(given);
  assert.deepEqual(await again('bob', given), nobodys);
  assert.deepEqual(await stateOf(given), before);
});

void test('the new name of a document that the permission service does not allow is not written', async () => {
  const { given, target } = await passedOver();
  refused.add(target);
  assert.deepEqual(await again('bob', given), { status: 'manual', rev: 2, changed: false });
  assert.equal(await bodyOf(given), 'FAKE text [[Old name]]');
});

// ---- When something goes wrong -------------------------------------------------------------------------------------
void test('without its record nothing is written', async () => {
  const { given } = await passedOver();
  const before = await stateOf(given);
  await assert.rejects(again('bob', given, { record: () => Promise.reject(new Error('FAKE no record')) }), /FAKE no record/);
  assert.deepEqual(await stateOf(given), before);
});

void test('two transactions in each others way are tried once more, and leave one version and one record', async () => {
  const { given } = await passedOver();
  let tries = 0;
  const once: Audit = { record: (tx, input) => ++tries === 1
    ? Promise.reject(Object.assign(new Error('FAKE deadlock'), { code: '40P01' })) : audit.record(tx, input) };
  assert.deepEqual(await again('bob', given, once), { status: 'done', rev: 3, changed: true });
  const { versions, records } = await stateOf(given);
  assert.deepEqual([tries, versions.length, records.length], [2, 3, 1]);
});

void test('while somebody else works in the source or on a document it says busy and has changed nothing', async () => {
  const { given, target } = await passedOver();
  const before = await stateOf(given);
  for (const [what, lock] of [['the source', lockSource], ['the document', lockDoc(given)], ['its target', lockDoc(target)]] as const) {
    assert.deepEqual(await whileHeld(lock, () => again('bob', given)), { status: 'busy' }, what);
    assert.deepEqual(await stateOf(given), before, what);
  }
  assert.deepEqual(await again('bob', given), { status: 'done', rev: 3, changed: true });
});

void test('links that cannot be worked out right away are behind, and the next try finishes them', async () => {
  const { given } = await passedOver();
  await catchUp(given, [{ key: 'old name', to: null }]);
  const answer = await whileHeld((tx) => sql`select from kb_links where tenant_id = ${tenantId} and from_doc_id = ${given} for update`
    .execute(tx), () => again('bob', given));
  assert.deepEqual(answer, { status: 'behind', rev: 3, changed: true });
  assert.equal(await bodyOf(given), 'FAKE text [[New name]]');
  assert.deepEqual(logged, ['[kb] rebuilding the links after trying again failed; the next read of this document rebuilds them']);
  assert.deepEqual(await again('bob', given), { status: 'done', rev: 3, changed: false });
  assert.deepEqual(await repairs(source), []);
});

void test('a source that somebody takes right after the text was written does not make it busy', async () => {
  const { given } = await passedOver();
  let letGo: () => void = () => undefined;
  let holding: Promise<unknown> = Promise.resolve();
  // Called when the text is committed and before its links are worked out.
  kb.onSynced = () => new Promise<void>((taken, failed) => {
    holding = admin.transaction().execute(async (tx) => {
      await lockSource(tx);
      const over = new Promise<void>((resolve) => { letGo = resolve; });
      taken();
      await over;
    });
    holding.catch(failed);
  });
  try {
    assert.deepEqual(await inTime(again('bob', given)), { status: 'behind', rev: 3, changed: true });
  } finally {
    letGo();
    await holding;
  }
  kb.onSynced = queue;
  assert.deepEqual(await again('bob', given), { status: 'done', rev: 3, changed: false });
});

// ---- Working the links out -----------------------------------------------------------------------------------------
void test('the links of a document are worked out with its source locked, and before the document is', async () => {
  const { given, target } = await passedOver();
  /** Has the source until the other one waits for it, and can then still lock the document. */
  const other = <T>(operation: (tx: DbTransaction) => Promise<T>) => admin.transaction().execute(async (tx) => {
    const result = await operation(tx);
    await sql`select from kb_docs where tenant_id = ${tenantId} and id = ${given} for update nowait`.execute(tx);
    return result;
  });
  const { waited } = await during(other, lockSource, () => asWriter((tx) => rebuildLinks(tx, tenantId, given)));
  assert.equal(waited, true, 'it takes its turn after a rename in the source');
  assert.deepEqual(await linksOf(given), [{ target_key: 'old name', to_doc_id: null }]);
  assert.deepEqual((await stateOf(given)).doc.map(({ rev, links_rev }) => [rev, links_rev]), [[2, 2]]);
  assert.deepEqual(await retry('bob', given), [rebuild, { action: 'rename', target, rev_before: 2, rev_after: 3 }], 'the repair is still open');
});
