import { sql } from 'kysely';
import type { DbSession } from './db.ts';
import type { Orchestrator } from './orchestration.ts';

/** The most that writing the records of one answer may take, for all its tasks together. A Bridge is waiting for the answer. */
export const handoverRecordMs = 1000;
/** How much later than the database the server gives up: only for a wait the database does not end, like one for a connection. */
const graceMs = 100;

/**
 * Masks what a Bridge is handed and records that it was, one record for each task. The answer's own transaction is over and
 * marked the work as handed over, so nothing here may fail or hold it: a record not written in time is only logged.
 */
export async function handOver<T>(o: Orchestrator, session: DbSession, answer: T, bridgeToken?: string): Promise<T> {
  const { value, masked, failed } = o.maskHandedOver(answer, bridgeToken);
  if (failed.length > 0) o.log('[handover] replaced whole, masking failed: ' + [...new Set(failed)].join(', '));
  const until = Date.now() + handoverRecordMs;
  for (const [taskId, counts] of masked) {
    const written = await recordInTime(until, (left) => o.run(session, async (tx) => {
      const ms = left();
      if (ms < 1) throw new Error('no time left');
      await sql`select set_config('statement_timeout', ${String(ms)}::text, true)`.execute(tx);
      await o.secretMasked(tx, session, taskId, 'bridge_handover', counts);
    }));
    if (!written) o.log('[handover] the record that a text was masked was not written');
  }
  return value;
}

/** Whether `write` was done by then. One that is given up is told so by `left`, and its error is nobody's to handle. */
async function recordInTime(until: number, write: (left: () => number) => Promise<void>) {
  // Whole milliseconds, and less than one is none: 0 would be no limit for the database.
  const left = () => Math.floor(until - Date.now());
  if (left() < 1) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(false); }, left() + graceMs); });
  try {
    return await Promise.race([write(left).then(() => true, () => false), late]);
  } finally {
    clearTimeout(timer);
  }
}

