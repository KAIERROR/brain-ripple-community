import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import type { DbTransaction } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { TestAuthzSync } from './fga-test.ts';
import { admin, alreadyFailed, attempts, catchUp, cleanUp, db, doc, during, folder, newSource, people, save, setUp, tearDown,
  tenantId } from './kb-link-repairs-world.ts';
import type { Who } from './kb-link-repairs-world.ts';
import { previewingMemoryAuthz } from './kb-space-fixture.ts';

// Documents whose links are still those of an earlier text (094 links_rev): what a person sees of them, and that nobody
// waits for them. The permission service allows every document of the company here; the database still says who reads it.
const authz = Object.assign(previewingMemoryAuthz(), { listReadableKbDocs: async (tenant: string) =>
  (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenant}`.execute(admin)).rows.map((row) => row.id) });
const logged: string[] = [];
const kb = new KbService(db, new TestAuthzSync(db, authz, () => undefined, { retry: { off: 'nothing here is pushed to the permission service' } }),
  (message) => { logged.push(message); });

let source: string;
before(setUp);
beforeEach(async () => {
  source = await newSource();
  logged.length = 0;
});
afterEach(cleanUp);
after(tearDown);

const session = (who: Who) => ({ tenantId: people[who].tenant, userId: people[who].id });
const nothing = () => Promise.resolve();
/** What the page of a document says about its links. */
async function open(id: string) {
  const page = await kb.detail(session('bob'), 'person', id);
  assert.ok(page, 'the document is shown');
  return { body: page.body, links: page.links.map((link) => link.doc_id), backlinks: page.backlinks.map((one) => one.id),
    pending: page.links_pending };
}
const linksRev = async (id: string) => (await sql<{ links_rev: number }>`select links_rev from kb_docs
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0].links_rev;

/** 'First' and 'Second', and a document that linked to the first and names the second one since its last version. */
async function changed() {
  const place = await folder(source, 'tenant');
  const first = await doc(place, { name: 'First', caughtUp: true });
  const second = await doc(place, { name: 'Second', caughtUp: true });
  const linking = await doc(place, { name: 'Linking', body: 'FAKE [[First]]' });
  await catchUp(linking, [{ key: 'first', to: first }]);
  await save(linking, 'FAKE [[Second]]');
  return { place, first, second, linking };
}

/** Somebody else holds what `lock` takes while `request` runs. A request that would wait for good fails the test. */
const whileHeld = <T>(lock: (tx: DbTransaction) => Promise<unknown>, request: () => Promise<T>) => admin.transaction().execute(async (tx) => {
  await lock(tx);
  return Promise.race([request(), new Promise<never>((_resolve, reject) => {
    setTimeout(() => { reject(new Error('fixture: it still waits for the lock')); }, 12_000).unref();
  })]);
});
const lockSource = (tx: DbTransaction) => sql`select from kb_sources where tenant_id = ${tenantId} and id = ${source}
  for no key update`.execute(tx);
const lockDoc = (id: string) => (tx: DbTransaction) => sql`select from kb_docs where tenant_id = ${tenantId} and id = ${id} for update`.execute(tx);

void test('a document opens at once while somebody else has its source or itself, with its new text and no old link', async () => {
  const { second, linking } = await changed();
  await alreadyFailed(linking, 1);
  const failures = await attempts([linking]);
  for (const [what, lock] of [['the source', lockSource], ['the document', lockDoc(linking)]] as const) {
    const took = await whileHeld(lock, async () => {
      const from = performance.now();
      const page = await open(linking);
      assert.deepEqual(page, { body: 'FAKE [[Second]]', links: [], backlinks: [], pending: true }, what);
      return performance.now() - from;
    });
    assert.ok(took < 1000, what + ': ' + String(took) + ' ms');
    assert.deepEqual(await attempts([linking]), failures, what + ': nobody failed');
  }
  assert.deepEqual(logged, [], 'somebody else at work is no failure');
  assert.deepEqual(await open(linking), { body: 'FAKE [[Second]]', links: [second], backlinks: [], pending: false });
});

void test('a document that is behind is not said to link anywhere', async () => {
  const { first, second, linking } = await changed();
  assert.deepEqual([(await open(first)).backlinks, (await open(second)).backlinks], [[], []]);
  await open(linking);
  assert.deepEqual([(await open(first)).backlinks, (await open(second)).backlinks], [[], [linking]]);
});

void test('a document whose links cannot be worked out opens without them', async () => {
  const { linking } = await changed();
  const fault = 'kb_links_fault_' + linking.slice(-12);
  await sql.raw(`create function ${fault}() returns trigger language plpgsql as $f$ begin raise exception 'FAKE fault'; end $f$;
    create trigger ${fault} before insert on kb_links for each row when (new.from_doc_id = '${linking}') execute function ${fault}()`)
    .execute(admin);
  try {
    assert.deepEqual(await open(linking), { body: 'FAKE [[Second]]', links: [], backlinks: [], pending: true });
    assert.deepEqual(logged, ['[kb] rebuilding the links on opening a document failed; the next read of this document rebuilds them']);
  } finally {
    await sql.raw(`drop trigger ${fault} on kb_links; drop function ${fault}()`).execute(admin);
  }
});

void test('a save does not wait for the source, and leaves the links behind', async () => {
  const { linking } = await changed();
  await open(linking);
  const saved = await whileHeld(lockSource, () => kb.saveDoc(session('bob'), linking, { base_rev: 3, body: 'FAKE [[First]]' }, nothing));
  assert.deepEqual(saved, { status: 'saved', rev: 4, changed: true, origin: 'edit' });
  assert.equal(await linksRev(linking), 3);
});

void test('a document that comes out of the archive has its links, and is among the backlinks again', async () => {
  const { second, linking } = await changed();
  await open(linking);
  for (const [at, action] of (['archive', 'unarchive'] as const).entries()) {
    assert.deepEqual(await kb.organizeDoc(session('boss'), linking, { base_rev: 3 + at, action }, nothing),
      { status: 'saved', rev: 4 + at, changed: true });
    assert.equal(await linksRev(linking), 4 + at, action);
  }
  assert.deepEqual((await open(second)).backlinks, [linking]);
});

void test('a share to the company waits for the source of the company, and only then takes a document', async () => {
  const mine = await doc(await folder(source, 'personal', ['bob']), { name: 'Mine', body: 'FAKE mine', caughtUp: true });
  const company = await folder(source, 'tenant');
  const share = () => kb.shareToCompany(session('bob'), mine, { space_id: company.space, data_level: 'internal' }, nothing);
  /** Has the source until the other one waits for it, and can then still lock the document. */
  const other = <T>(operation: (tx: DbTransaction) => Promise<T>) => admin.transaction().execute(async (tx) => {
    const result = await operation(tx);
    await sql`select from kb_docs where tenant_id = ${tenantId} and id = ${mine} for update nowait`.execute(tx);
    return result;
  });
  const { answer, waited } = await during(other, lockSource, share);
  assert.equal(waited, true, 'it takes its turn after a rename in that source');
  assert.equal(answer.status, 'shared');
});
