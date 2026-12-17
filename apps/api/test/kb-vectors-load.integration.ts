import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { sql } from 'kysely';
import { docJobRetry, kbEmbedDocQueue, kbEmbedQueue, KbVectors, kbVectorDims } from '../src/kb-vectors.ts';
import type { KbEmbedder } from '../src/kb-vectors.ts';
import {
  db, admin, sync, suffix, tenantId, calls, fakeEmbedder, exclusions, scheduler, jobLog, waitFor, syncOnce,
  pendingJobs, nextJob, setUpFolders, startWorld,
} from './kb-vectors-world.ts';

// The source this test loads copies the row of 公開/公告.md: the fixture vault is synced and indexed first (in
// kb-vectors.integration.ts the earlier tests did that).
before(async () => {
  await startWorld();
  const seen = jobLog.length;
  await syncOnce();
  await nextJob(seen);
  const opened = jobLog.length;
  await setUpFolders();
  await nextJob(opened);
});

void test('a 10,000-chunk source finishes in per-document jobs, none past its expiry', { timeout: 300_000 }, async () => {
  // The source-wide job ran past pg-boss's 15 minutes at about 8,500 long chunks. Here a job may run 5 s while the
  // whole source takes far longer, which only per-document jobs can pass.
  await scheduler.boss.offWork(kbEmbedDocQueue);
  await scheduler.boss.offWork(kbEmbedQueue);
  const slow: KbEmbedder = {
    model: { name: 'fake-embed', version: '2', dims: kbVectorDims },
    async embed(texts, kind) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return fakeEmbedder('2').embed(texts, kind);
    },
  };
  const loaded = new KbVectors(db, sync, slow, { exclusions, log: (line) => { jobLog.push(line); }, jobExpireSeconds: 5 });
  await loaded.start(scheduler);
  const paragraphs = (doc: number) => Array.from({ length: 500 }, (_, index) => '第' + String(doc) + '-' + String(index) + '段：'
    + '負載測試的假資料內容'.repeat(39)).join('\n\n');
  for (let doc = 0; doc < 20; doc += 1) {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
      select ${'kbd_load_' + suffix + '_' + String(doc)}, tenant_id, source_id, space_id, ${'公開/負載' + String(doc) + '.md'},
        ${'負載' + String(doc)}, ${paragraphs(doc)}, declared_level, data_level, commit
      from kb_docs where tenant_id = ${tenantId} and path = '公開/公告.md'`.execute(admin);
  }
  const started = new Date();
  const seen = jobLog.length;
  assert.equal(await loaded.enqueue(tenantId), true);
  const summary = await nextJob(seen, 240_000);
  assert.ok(Date.now() - started.getTime() > 5000, 'the whole source takes longer than one job may run');
  const chunks = Number((await sql<{ n: string }>`select count(*) as n from kb_chunks c join kb_docs d on d.tenant_id = c.tenant_id
    and d.id = c.doc_id where c.tenant_id = ${tenantId} and d.path like '公開/負載%'`.execute(admin)).rows[0]?.n);
  assert.equal(chunks, 10_000, summary);
  const jobs = (await sql<{ state: string; n: string; longest: number | null }>`select state, count(*) as n,
      max(extract(epoch from completed_on - started_on))::float8 as longest
    from pgboss.job where name = ${kbEmbedDocQueue} and created_on >= ${started} group by state`.execute(admin)).rows;
  assert.deepEqual(jobs.map((row) => row.state), ['completed'], JSON.stringify(jobs));
  assert.ok(Number(jobs[0]?.n) >= 20 && (jobs[0]?.longest ?? 99) < 5, JSON.stringify(jobs));
  const policy = (await sql<{ policy: string }>`select policy from pgboss.queue where name = ${kbEmbedDocQueue}`.execute(admin)).rows
    .map((row) => row.policy);
  assert.deepEqual(policy, ['stately'], 'at most one waiting and one active job per document');
  const retry = (await sql<{ retry_delay: number; retry_backoff: boolean; retry_delay_max: number | null }>`select distinct
      retry_delay, retry_backoff, retry_delay_max from pgboss.job where name = ${kbEmbedDocQueue} and created_on >= ${started}`
    .execute(admin)).rows;
  assert.deepEqual(retry, [{ retry_delay: docJobRetry.retryDelay, retry_backoff: true, retry_delay_max: docJobRetry.retryDelayMax }],
    'a failed document job waits before it retries');

  // The same document queued twice while it waits: one job, one run.
  await scheduler.boss.offWork(kbEmbedDocQueue);
  const docId = 'kbd_load_' + suffix + '_0';
  await sql`update kb_docs set body = body || ${'\n\n排兩次的新段落。'} where tenant_id = ${tenantId} and id = ${docId}`.execute(admin);
  const key = tenantId + ':' + docId;
  const job = { data: { tenant_id: tenantId, doc_id: docId }, singletonKey: key };
  await scheduler.insert(kbEmbedDocQueue, [job]);
  await scheduler.insert(kbEmbedDocQueue, [job]);
  await scheduler.send(kbEmbedDocQueue, job.data, { singletonKey: key });
  const waiting = Number((await sql<{ n: string }>`select count(*) as n from pgboss.job where name = ${kbEmbedDocQueue}
    and singleton_key = ${key} and state = 'created'`.execute(admin)).rows[0]?.n);
  assert.equal(waiting, 1, 'queued three times, kept once');
  const before = calls.passageTexts;
  const once = jobLog.length;
  await loaded.start(scheduler);
  await waitFor(async () => await pendingJobs() === 0 ? true : undefined, 'the queued document');
  assert.deepEqual(jobLog.slice(once).filter((line) => line.startsWith('[kb-vectors] indexed ')),
    ['[kb-vectors] indexed 1 docs: 1 embedded, 499 reused, 0 removed, 0 failed']);
  assert.equal(calls.passageTexts - before, 1, 'only the new paragraph is embedded; the hash keeps the rest');
});
