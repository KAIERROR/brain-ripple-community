import { sql } from 'kysely';
import type { DbTransaction } from './db.ts';

/** What the two functions answer; each value is only trusted when it is there. */
interface Stops { asked: boolean | null; stopped: boolean | null; newest: string | null }

/**
 * Whether an emergency stop that ends the signed-in person's work came after they asked for their plan. Both are audit
 * records, so their order is their number (seq), never a clock. br_audit_stop_since_asked reads back to the plan's
 * staff_plan.created record; 'unknown' when it does not find it, or when the plan is not theirs. Only an answer that says
 * there is no stop counts as none. `newest` is the last number read: stoppedAfter takes it from there.
 */
export async function stopSinceAsked(tx: DbTransaction, planId: string): Promise<{ newest: string } | 'stopped' | 'unknown'> {
  const found = (await sql<Stops>`select asked, stopped, newest::text as newest
    from br_audit_stop_since_asked(${planId})`.execute(tx)).rows.at(0);
  if (!found?.newest) return 'unknown';
  if (found.stopped !== false) return 'stopped';
  if (found.asked !== true) return 'unknown';
  return { newest: found.newest };
}

/**
 * Such a stop among the records after number `newest`; anything but a clear no counts as one. Only final while the caller
 * holds the workspace's audit lock, taken in a statement before this one.
 */
export async function stoppedAfter(tx: DbTransaction, planId: string, newest: string) {
  const found = (await sql<Pick<Stops, 'stopped'>>`select stopped
    from br_audit_stopped_after(${planId}, ${newest}::bigint)`.execute(tx)).rows.at(0);
  return found?.stopped !== false;
}

