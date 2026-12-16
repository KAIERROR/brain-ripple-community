import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb } from '../src/db.ts';
import { Scheduler } from '../src/scheduler.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

void test('pg-boss works a queue and keeps one cron entry per key, as the app role in its own schema', async () => {
  const logs: string[] = [];
  const scheduler = new Scheduler({ connectionString: url, log: (line) => logs.push(line), pollingIntervalSeconds: 0.5 });
  await scheduler.start();
  const queue = 's5a07a-' + randomUUID().slice(0, 8);
  try {
    const seen = new Promise<string>((resolve) => {
      void scheduler.work<{ id: string }>(queue, (job) => {
        resolve(job.data.id);
        return Promise.resolve();
      });
    });
    assert.ok(await scheduler.send(queue, { id: 'sch_s5a07a_job' }));
    const id = await Promise.race([seen,
      new Promise<string>((_, reject) => setTimeout(() => { reject(new Error('job not worked in 15 s')); }, 15_000))]);
    assert.equal(id, 'sch_s5a07a_job');
    await scheduler.schedule(queue, '0 9 * * 1', { id: 'sch_s5a07a_cron' }, 'sch_s5a07a_cron');
    await scheduler.schedule(queue, '0 10 * * 1', { id: 'sch_s5a07a_cron' }, 'sch_s5a07a_cron');
    const entries = await scheduler.boss.getSchedules(queue, 'sch_s5a07a_cron');
    assert.deepEqual(entries.map((entry) => [entry.cron, entry.timezone]), [['0 10 * * 1', 'Asia/Taipei']]);
    await scheduler.unschedule(queue, 'sch_s5a07a_cron');
    assert.equal((await scheduler.boss.getSchedules(queue, 'sch_s5a07a_cron')).length, 0);
  } finally {
    await scheduler.stop();
  }
  assert.equal(scheduler.running, false);
  assert.deepEqual(logs, []);
  const owners = (await sql<{ owner: string }>`select distinct tableowner as owner from pg_tables
    where schemaname = 'pgboss'`.execute(admin)).rows.map((row) => row.owner);
  assert.deepEqual(owners, ['brain_ripple_app']);
  await assert.rejects(sql`create table public.s5a07a_should_fail (id int)`.execute(db));
});
