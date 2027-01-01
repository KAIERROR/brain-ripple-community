import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import type { DbTransaction } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { TestAuthzSync } from './fga-test.ts';
import { admin, alreadyFailed, attempts, bodyOf, catchUp, catchUpIn, cleanUp, db, doc, during, folder, newSource, people, repairs, save,
  setUp, tearDown, tenantId, trash } from './kb-link-repairs-world.ts';
import type { Folder, Who } from './kb-link-repairs-world.ts';
import { previewingMemoryAuthz } from './kb-space-fixture.ts';

// A new file name while the links of other documents are not worked out yet, or failed for good (193). The permission
// service allows every document of the company here; the database still says who reads and who edits it.
const authz = Object.assign(previewingMemoryAuthz(), { listReadableKbDocs: async (tenant: string) =>
  (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenant}`.execute(admin)).rows.map((row) => row.id) });
const kb = new KbService(db, new TestAuthzSync(db, authz, () => undefined, { retry: { off: 'nothing here waits for the permission service' } }));

let source: string;
let place: Folder;
let target: string;
before(setUp);
beforeEach(async () => {
  source = await newSource();
  place = await folder(source, 'tenant');
  target = await doc(place, { name: 'Old name', caughtUp: true });
});
afterEach(cleanUp);
after(tearDown);

const session = (who: Who) => ({ tenantId: people[who].tenant, userId: people[who].id });
const pathOf = (name: string) => place.name + '/' + name + '.md';
const nothing = () => Promise.resolve();
const rename = (name: string, base_rev = 2) => kb.renameDoc(session('bob'), target, { base_rev, path: pathOf(name) }, nothing);
const move = (name: string, base_rev = 2) =>
  kb.moveDoc(session('bob'), target, { base_rev, space_id: place.space, path: pathOf(name) }, nothing);
const pending = { status: 'conflict', reason: 'links_pending', rev: -1 };

/** A document of `where` that links to the target, with its links worked out. */
async function linking(where: Folder = place) {
  const id = await doc(where, { body: 'FAKE [[Old name]]' });
  await catchUp(id, [{ key: 'old name', to: target }]);
  return id;
}
/** One that got a new text since, so its links are behind. */
async function behind(where: Folder = place) {
  const id = await linking(where);
  await save(id, 'FAKE again [[Old name]]');
  return id;
}
const linksOf = async (id: string) => (await sql<{ target_key: string; to_doc_id: string | null }>`select target_key, to_doc_id from kb_links
  where tenant_id = ${tenantId} and from_doc_id = ${id} order by ord`.execute(admin)).rows;
/** All that a new name could change in this source. */
const everything = async () => ({
  docs: (await sql<{ doc: unknown }>`select to_jsonb(d) as doc from kb_docs d where tenant_id = ${tenantId} and source_id = ${source}
    order by id`.execute(admin)).rows,
  versions: (await sql<{ doc_id: string; rev: number }>`select r.doc_id, r.rev from kb_revisions r join kb_docs d on d.tenant_id = r.tenant_id
    and d.id = r.doc_id where d.tenant_id = ${tenantId} and d.source_id = ${source} order by r.doc_id, r.rev`.execute(admin)).rows,
  links: (await sql<{ link: unknown }>`select to_jsonb(l) as link from kb_links l join kb_docs d on d.tenant_id = l.tenant_id
    and d.id = l.from_doc_id where d.tenant_id = ${tenantId} and d.source_id = ${source} order by l.from_doc_id, l.ord`.execute(admin)).rows,
  repairs: await repairs(source),
});
const lockSource = (tx: DbTransaction) => sql`select from kb_sources where tenant_id = ${tenantId} and id = ${source}
  for no key update`.execute(tx);
const asAdmin = <T>(operation: (tx: DbTransaction) => Promise<T>) => admin.transaction().execute(operation);

void test('a new name waits until every link is worked out, also those of a document the person may not read', async () => {
  const right = await linking();
  for (const [what, where] of [['one they may edit', place], ['one of somebody else', await folder(source, 'personal', ['dave'])]] as const) {
    const late = await behind(where);
    for (const times of [1, 2]) {
      await alreadyFailed(late, times);
      const was = [await everything(), await attempts([late])];
      assert.deepEqual([await rename('New name'), await move('New name'), await move('sub/Old name')], [pending, pending, pending], what);
      assert.deepEqual([await everything(), await attempts([late])], was, what + ': nothing changed');
      await sql`delete from kb_link_attempts where tenant_id = ${tenantId} and doc_id = ${late}`.execute(admin);
    }
    await catchUp(late, [{ key: 'old name', to: target }]);
  }
  const done = await rename('New name');
  assert.ok(done.status === 'saved');
  assert.ok(done.updated.includes(right));
  assert.deepEqual([done.updated.length, done.not_updated], [2, []], 'both they may edit, and no word of the third one');
  assert.equal(await bodyOf(right), 'FAKE [[New name]]');
});

void test('a document in the trash and the renamed one itself keep no name waiting', async () => {
  const thrown = await behind();
  await trash('boss', thrown, true);
  await save(target, 'FAKE about [[Old name]]');
  const done = await rename('New name', 3);
  assert.equal(done.status, 'saved');
  assert.equal(await bodyOf(target), 'FAKE about [[New name]]');
  assert.equal(await bodyOf(thrown), 'FAKE again [[Old name]]');
});

void test('a document that failed three times is passed over and put on the list, and the answer does not tell', async () => {
  for (const [origin, name, give] of [['rename', 'New name', rename], ['move', 'Third name', move]] as const) {
    const old = origin === 'rename' ? 'Old name' : 'New name';
    const right = await doc(place, { body: 'FAKE [[' + old + ']]' });
    await catchUp(right, [{ key: old.toLowerCase(), to: target }]);
    const given: string[] = [];
    for (const where of [place, await folder(source, 'personal', ['dave'])]) {
      const id = await doc(where, { body: 'FAKE [[' + old + ']]' });
      await catchUp(id, [{ key: old.toLowerCase(), to: target }]);
      await save(id, 'FAKE again [[' + old + ']]');
      await alreadyFailed(id);
      given.push(id);
    }
    const rev = origin === 'rename' ? 2 : 3;
    const answer = await give(name, rev);
    assert.ok(answer.status === 'saved');
    assert.deepEqual([answer.rev, answer.updated?.includes(right), answer.not_updated], [rev + 1, true, []], origin);
    for (const id of given) {
      assert.ok(!answer.updated?.includes(id), origin);
      assert.equal(await bodyOf(id), 'FAKE again [[' + old + ']]', origin);
    }
    assert.deepEqual((await repairs(source)).filter((row) => row.target_rev_after === rev + 1)
      .map((row) => [row.doc_id, row.target_id, row.target_rev_before, row.status]),
    given.toSorted().map((id) => [id, target, rev, 'retryable']), origin);
    await sql`delete from kb_docs where tenant_id = ${tenantId} and id = any(${given}::text[])`.execute(admin);
  }
});

void test('a new name waits for a change of links in its source and then follows the links that came with it', async () => {
  const late = await doc(place, { body: 'FAKE [[Old name]]' });
  const { answer, waited } = await during(asAdmin, async (tx) => {
    await lockSource(tx);
    await catchUpIn(tx, late, [{ key: 'old name', to: target }]);
  }, () => rename('New name'));
  assert.equal(waited, true);
  assert.deepEqual(answer.status === 'saved' && [answer.updated, answer.not_updated], [[late], []]);
  assert.equal(await bodyOf(late), 'FAKE [[New name]]');
});

void test('a new name does not wait for good', { timeout: 30_000 }, async () => {
  const was = await everything();
  await asAdmin(async (tx) => {
    await lockSource(tx);
    for (const give of [rename, move]) {
      const answer = await Promise.race([give('New name'), new Promise((resolve) => {
        setTimeout(() => { resolve('it still waits'); }, 12_000).unref();
      })]);
      assert.deepEqual(answer, pending);
    }
  });
  assert.deepEqual(await everything(), was);
});

void test('links that nobody rewrote stop or start to lead to the document together with its new name', async () => {
  const theirs = await folder(source, 'channel', ['dave']);
  const [stops, starts] = [await linking(theirs), await doc(theirs, { body: 'FAKE [[New name]]' })];
  await catchUp(starts, [{ key: 'new name', to: null }]);
  await rename('New name');
  assert.deepEqual([await linksOf(stops), await linksOf(starts)],
    [[{ target_key: 'old name', to_doc_id: null }], [{ target_key: 'new name', to_doc_id: target }]]);
  const writers = (await sql<{ writer: string }>`select xmin::text as writer from kb_links
      where tenant_id = ${tenantId} and from_doc_id = any(${[stops, starts]}::text[])
    union select xmin::text from kb_revisions where tenant_id = ${tenantId} and doc_id = ${target} and rev = 3`.execute(admin)).rows;
  assert.equal(writers.length, 1, 'one transaction, so no other change of links comes in between');
});
