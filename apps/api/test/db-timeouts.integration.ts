import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb } from '../src/db.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const pools: ReturnType<typeof openDb>[] = [];
const open = (options: Parameters<typeof openDb>[2]) => {
  const db = openDb(url, () => undefined, options);
  pools.push(db);
  return db;
};
after(async () => { for (const db of pools) await db.destroy(); });

const code = (error: unknown) => (error as { code?: string }).code;

void test('a statement over the pool statement timeout is cancelled; a transaction of short statements is not', async () => {
  const db = open({ statementTimeoutMs: 300 });
  const setting = (await sql<{ value: string }>`select current_setting('statement_timeout') as value`.execute(db)).rows[0]?.value;
  assert.equal(setting, '300ms');
  await assert.rejects(sql`select pg_sleep(2)`.execute(db), (error) => code(error) === '57014');
  // Each statement is counted alone: four of 0.2 s in one transaction pass.
  await db.transaction().execute(async (tx) => {
    for (let i = 0; i < 4; i += 1) await sql`select pg_sleep(0.2)`.execute(tx);
  });
  // SET LOCAL still raises it for one transaction.
  await db.transaction().execute(async (tx) => {
    await sql`set local statement_timeout = '3s'`.execute(tx);
    await sql`select pg_sleep(0.5)`.execute(tx);
  });
  // Without the option the pool sets none: the database's own default stays.
  const plain = open({});
  assert.notEqual((await sql<{ value: string }>`select current_setting('statement_timeout') as value`.execute(plain)).rows[0]?.value, '300ms');
});

void test('a caller that waits for a busy pool longer than the connection wait is refused instead of queuing on', async () => {
  const db = open({ max: 1, connectionWaitMs: 300 });
  let release: () => void = () => undefined;
  const held = db.transaction().execute(async (tx) => {
    await sql`select 1`.execute(tx);
    await new Promise<void>((resolve) => { release = resolve; });
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = performance.now();
    const outcome = await Promise.race([
      sql`select 1`.execute(db).then(() => 'answered', (error: unknown) => String(error)),
      new Promise<string>((resolve) => setTimeout(() => { resolve('still waiting'); }, 3000)),
    ]);
    assert.match(outcome, /timeout/i);
    assert.ok(performance.now() - started < 2500);
  } finally {
    release();
    await held;
  }
  assert.equal((await sql<{ n: number }>`select 1 as n`.execute(db)).rows[0]?.n, 1);
});
