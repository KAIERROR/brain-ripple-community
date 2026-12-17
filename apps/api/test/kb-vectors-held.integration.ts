import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'kysely';
import { KbVectors } from '../src/kb-vectors.ts';
import type { KbEmbedder } from '../src/kb-vectors.ts';
import {
  db, admin, sync, tenantId, calls, fakeEmbedder, exclusions, jobLog, vectors, sourceId, kb,
  call, syncOnce, setUpFolders, nextJob, paths, docId, chunkCount,
} from './kb-vectors-world.ts';

const notice = '公開/公告.md';
const question = '下午茶在哪裡';
const setCeiling = async (level: 'confidential' | 'secret') => {
  const answer = await call('alice', '/kb/sources/' + sourceId + '/spaces/' + encodeURIComponent('公開'),
    { kind: 'tenant', classification: null, max_level: level }, 'PUT');
  assert.equal(answer.status, 200, answer.text);
};
/** What a sync does when the file declares another level; → whether the document is held now. */
const setLevel = async (level: 'internal' | 'secret') => (await sql<{ held: boolean }>`update kb_docs
  set declared_level = ${level}, data_level = ${level} where tenant_id = ${tenantId} and path = ${notice} returning held`.execute(admin)).rows[0].held;

void test('a held document loses its vectors at once and its text never reaches the embedder; released, it is indexed again', async () => {
  const synced = jobLog.length;
  await syncOnce();
  await nextJob(synced);
  const opened = jobLog.length;
  await setUpFolders();
  await nextJob(opened);
  await setCeiling('confidential');
  const id = await docId(notice);
  assert.ok(id);
  assert.ok(await chunkCount(notice) > 0);
  assert.equal((await paths('alice', question))[0], notice);

  assert.equal(await setLevel('secret'), true);
  assert.equal(await chunkCount(notice), 0, 'no index run is needed for that');
  assert.ok(!(await paths('alice', question)).includes(notice));
  const texts = calls.passageTexts;
  assert.equal((await vectors.reindex(tenantId, sourceId, id)).docs, 0);
  assert.equal(calls.passageTexts, texts, 'the embedder got no text');
  const others = Number((await sql<{ n: string }>`select count(*) as n from kb_docs where tenant_id = ${tenantId}
    and source_id = ${sourceId} and id <> ${id}`.execute(admin)).rows[0].n);
  const queued = jobLog.length;
  assert.equal(await vectors.enqueue(tenantId, sourceId), true);
  await nextJob(queued);
  assert.ok(jobLog.slice(queued).includes('[kb-vectors] queued ' + String(others) + ' docs'), jobLog.slice(queued).join('\n'));

  await setCeiling('secret');
  const released = jobLog.length;
  await kb.sweep(15);
  await nextJob(released);
  assert.ok(await chunkCount(notice) > 0, 'indexed without another sync');
  assert.equal((await paths('alice', question))[0], notice);
  const due = await sql`select from kb_docs where tenant_id = ${tenantId} and index_due_at is not null`.execute(admin);
  assert.equal(due.rows.length, 0, 'and not queued again by the next sweep');
});

void test('a document held by the time its vectors are ready gets none stored', async () => {
  const id = await docId(notice);
  assert.ok(id);
  assert.equal(await setLevel('internal'), false);
  await setCeiling('confidential');
  // Held and released: nothing is left that the index could use again without the embedder.
  assert.deepEqual([await setLevel('secret'), await setLevel('internal')], [true, false]);
  let embedded = 0;
  const late: KbEmbedder = {
    model: fakeEmbedder().model,
    async embed(texts, kind) {
      embedded += texts.length;
      assert.equal(await setLevel('secret'), true);
      return fakeEmbedder().embed(texts, kind);
    },
  };
  const indexer = new KbVectors(db, sync, late, { exclusions, log: () => undefined });
  assert.equal((await indexer.reindex(tenantId, sourceId, id)).embedded, 0);
  assert.ok(embedded > 0, 'the document was readable when the text was taken');
  assert.equal(await chunkCount(notice), 0);
});
