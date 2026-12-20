// Daily removal of expired sign-in sessions. A "session" row keeps the IP address and the browser (user agent) of a
// sign-in, so it goes once the sign-in has expired.
// - Only rows whose expiresAt passed more than an hour ago, by the database clock: Better Auth decides expiry by the
//   API host clock, and the two can differ by a few seconds. A session that is still valid is never touched.
// - In batches, each batch one statement (its own transaction), so the table is never locked for long.
// - The DELETE checks expiry again on the row it deletes: a session renewed after it was picked is kept.
// - Logs carry counts and error codes only: no IP, browser, user, session id or error message.
import { sql } from 'kysely';
import { errorCode } from './attachment-retention.ts';
import type { SweepScheduler } from './attachment-retention.ts';
import type { openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;

export const sessionRetentionQueue = 'session-retention';
/** Once a day, at a minute no other sweep uses. */
export const sessionRetentionCron = '29 4 * * *';
export const sessionRetentionBatch = 1000;

const expiredBefore = sql`now() - interval '1 hour'`;

export class SessionRetention {
  private readonly db: Db;
  private readonly log: Log;
  private readonly batchSize: number;

  constructor(db: Db, { log = (message) => { console.warn(message); }, batchSize = sessionRetentionBatch }: {
    log?: Log; batchSize?: number;
  } = {}) {
    if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('batchSize must be a positive integer');
    this.db = db;
    this.log = log;
    this.batchSize = batchSize;
  }

  async start(scheduler: SweepScheduler) {
    // A failed run ends as failed, so pg-boss shows it; the error it keeps names the code only.
    await scheduler.work(sessionRetentionQueue, async () => {
      try {
        await this.sweep();
      } catch (error) {
        const code = errorCode(error);
        this.log('[sessions] expired session cleanup failed (' + code + ')');
        // pg-boss stores the error; keep it to a code so no row or text lands in pgboss.job (no `cause` on purpose).
        // eslint-disable-next-line preserve-caught-error
        throw new Error('expired session cleanup failed (' + code + ')');
      }
    });
    await scheduler.schedule(sessionRetentionQueue, sessionRetentionCron, {}, 'sweep');
  }

  /** Deletes expired sessions batch by batch until a batch comes back short. */
  async sweep(): Promise<{ deleted: number }> {
    let deleted = 0;
    for (;;) {
      const result = await sql`with picked as (
          select id from "session" where "expiresAt" < ${expiredBefore} limit ${this.batchSize}
        )
        delete from "session" s using picked
        where s.id = picked.id and s."expiresAt" < ${expiredBefore}`.execute(this.db);
      const count = Number(result.numAffectedRows ?? 0n);
      deleted += count;
      if (count < this.batchSize) break;
    }
    if (deleted > 0) this.log('[sessions] removed ' + String(deleted) + ' expired sessions');
    return { deleted };
  }
}
