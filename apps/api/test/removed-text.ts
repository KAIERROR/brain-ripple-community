import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import type { DbTransaction, openDb } from '../src/db.ts';

type Db = ReturnType<typeof openDb> | DbTransaction;

/** The tables with a row of this company that has the text, whatever the table: a copy nobody thought of is found too. */
export async function tablesWith(from: Db, tenantId: string, text: string) {
  const tables = (await sql<{ name: string }>`select c.table_name as name from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
    where c.table_schema = 'public' and c.column_name = 'tenant_id' order by 1`.execute(from)).rows;
  assert.ok(tables.length > 30, 'the scan sees the tables');
  const found: string[] = [];
  for (const { name } of tables) {
    const hit = (await sql<{ hit: boolean }>`select exists (select from ${sql.table(name)} t
      where t.tenant_id = ${tenantId} and strpos(t::text, ${text}) > 0) as hit`.execute(from)).rows.at(0)?.hit;
    if (hit) found.push(name);
  }
  return found;
}

const migration = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
const body = (text: string) => {
  const found = /^CREATE (?:OR REPLACE )?FUNCTION br_remove_task_output\(p_task text\)[\s\S]*?^ {2}END \$\$;$/m.exec(text)?.[0];
  assert.ok(found, 'the removal function');
  return found.replace(/^CREATE FUNCTION/, 'CREATE OR REPLACE FUNCTION');
};

/**
 * Runs `work` in one transaction that is always rolled back, as the owner of the database: the older removal function it
 * puts back is never seen by anyone else.
 */
export async function rolledBack(admin: ReturnType<typeof openDb>, work: (tx: DbTransaction) => Promise<void>) {
  const done = new Error('rolled back on purpose');
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await work(tx);
    throw done;
  }), (error) => {
    if (error !== done) throw error;
    return true;
  });
}

/** Removes a task's output as it was done before dispatch cards and plans were cleared too. */
export async function removeAsBefore(tx: DbTransaction, session: { tenantId: string; userId: string }, taskId: string) {
  await sql.raw(body(migration('132-task-output-removal.sql'))).execute(tx);
  await sql`select set_config('app.tenant_id', ${session.tenantId}, true), set_config('app.user_id', ${session.userId}, true)`.execute(tx);
  const answer = (await sql<{ outcome: string }>`select br_remove_task_output(${taskId})->>'outcome' as outcome`.execute(tx)).rows.at(0);
  assert.equal(answer?.outcome, 'removed');
  // A migration runs without a session.
  await sql`select set_config('app.tenant_id', '', true), set_config('app.user_id', '', true)`.execute(tx);
}

/** The last part of a migration, as it runs on a database that has removed outputs already. */
export async function clearAlreadyRemoved(tx: DbTransaction, name = '169-dispatch-text-removal.sql') {
  const block = /^DO \$\$[\s\S]*?^END \$\$;$/m.exec(migration(name))?.[0];
  assert.ok(block, 'the migration clears what was removed before it');
  await sql.raw(block).execute(tx);
}
