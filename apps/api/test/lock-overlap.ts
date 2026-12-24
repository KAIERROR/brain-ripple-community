import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import type { DbTransaction, openDb } from '../src/db.ts';

/** True once a statement containing `text` waits for a lock that the session `holder` has; false after 10 s without one. */
async function waitsFor(admin: ReturnType<typeof openDb>, holder: number, text: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const waiting = (await sql`select from pg_stat_activity where ${holder}::int = any(pg_blocking_pids(pid))
      and query like ${'%' + text + '%'}`.execute(admin)).rows.length > 0;
    if (waiting) return true;
    await sleep(20);
  }
  return false;
}

/**
 * Two transactions in a known order: `first` runs in the transaction `open` starts, which stays open until the statement
 * of `second` (the one containing `text`) waits for it, and commits then. Returns both results. Fails when `second` never
 * waited: such a run says nothing about the order. Both have ended when this returns or throws.
 */
export async function overlap<A, B>(admin: ReturnType<typeof openDb>, first: (tx: DbTransaction) => Promise<A>,
  open: (work: (tx: DbTransaction) => Promise<A>) => Promise<A>, second: () => Promise<B>, text: string): Promise<[A, B]> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let ready!: (pid: number) => void;
  const held = new Promise<number>((resolve) => { ready = resolve; });
  const one = open(async (tx) => {
    const result = await first(tx);
    ready((await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid);
    await gate;
    return result;
  });
  // `one` only ends before the gate opens when it failed: then its error is thrown here.
  const holder = await Promise.race([held, one.then(() => undefined)]);
  assert.ok(holder, 'the first transaction is open');
  const two = second();
  const ended = Promise.allSettled([one, two]);
  let waited: boolean;
  try {
    waited = await waitsFor(admin, holder, text);
  } finally {
    release();
    await ended;
  }
  const results = await Promise.all([one, two]);
  assert.ok(waited, 'the second transaction waited for the first: ' + text);
  return results;
}
