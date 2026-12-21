import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'kysely';
import { KbVectors } from '../src/kb-vectors.ts';
import type { KbEmbedder } from '../src/kb-vectors.ts';
import {
  db, admin, sync, tenantId, calls, fakeEmbedder, exclusions, jobLog, vectors, sourceId,
  call, syncOnce, nextJob, pendingJobs, paths, docId, chunkCount,
} from './kb-vectors-world.ts';
import { openSpaces, saveSpace } from './kb-space-fixture.ts';

const notice = '公開/公告.md';
const quote = '專案/報價.md';
const setUp = async (folder: string) => {
  const answer = await saveSpace((path, body, method) => call('alice', path, body, method), sourceId,
    { folder, kind: 'tenant', classification: null });
  assert.equal(answer.status, 200, answer.text);
};
const setWaiting = async (folder: string, waiting: boolean) => {
  const space = (await sql<{ id: string }>`select id from kb_spaces where tenant_id = ${tenantId}
    and source_id = ${sourceId} and folder = ${folder}`.execute(admin)).rows;
  assert.equal(space.length, 1);
  if (waiting) await sql`update kb_spaces set awaiting_setup = true where tenant_id = ${tenantId} and id = ${space[0]?.id}`.execute(admin);
  else await openSpaces(admin, tenantId, space.map(({ id }) => id));
};

void test('the text of a waiting folder never reaches the embedder; once it is set up the folder is indexed', async () => {
  const synced = jobLog.length;
  await syncOnce();
  await nextJob(synced);
  assert.ok(await docId(notice) && await docId(quote), 'the documents themselves are synced');
  assert.ok(jobLog.slice(synced).includes('[kb-vectors] queued 0 docs'), jobLog.slice(synced).join('\n'));
  // The same without the queue, which has already left them out.
  assert.equal((await vectors.reindex(tenantId, sourceId)).docs, 0);
  assert.equal(calls.passageTexts, 0, 'the embedder got no text');
  assert.deepEqual([await chunkCount(notice), await chunkCount(quote)], [0, 0]);

  const opened = jobLog.length;
  await setUp('公開');
  await nextJob(opened);
  assert.ok(await chunkCount(notice) > 0, 'indexed without another sync');
  assert.equal((await paths('carol', '下午茶在哪裡'))[0], notice);
  assert.equal(await chunkCount(quote), 0, 'the other folder still waits');
  await setUp('公開');
  assert.equal(await pendingJobs(), 0, 'a later change of the setting indexes nothing again');
});

void test('vectors still stored for a waiting folder are removed by the next index run, without the embedder', async () => {
  assert.ok(await chunkCount(notice) > 0);
  await setWaiting('公開', true);
  const texts = calls.passageTexts;
  const seen = jobLog.length;
  assert.equal(await vectors.enqueue(tenantId, sourceId), true);
  assert.match(await nextJob(seen), /indexed 0 docs: 0 embedded, 0 reused, [1-9]\d* removed/);
  assert.equal(await chunkCount(notice), 0);
  assert.equal(calls.passageTexts, texts);
});

void test('a folder that waits by the time its vectors are ready gets none stored', async () => {
  const id = await docId(notice);
  assert.ok(id);
  await setWaiting('公開', false);
  let embedded = 0;
  const late: KbEmbedder = {
    model: fakeEmbedder().model,
    async embed(texts, kind) {
      embedded += texts.length;
      await setWaiting('公開', true);
      return fakeEmbedder().embed(texts, kind);
    },
  };
  const indexer = new KbVectors(db, sync, late, { exclusions, log: () => undefined });
  assert.equal((await indexer.reindex(tenantId, sourceId, id)).embedded, 0);
  assert.ok(embedded > 0, 'the folder was open when the text was taken');
  assert.equal(await chunkCount(notice), 0);
});
