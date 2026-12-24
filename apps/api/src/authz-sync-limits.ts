import { sql } from 'kysely';
import { defaultConnectionWaitMs, defaultStatementTimeoutMs } from './db-timeouts.ts';
import type { DbTransaction, openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;

/** In milliseconds. */
export interface SyncLimits {
  /** The most a transaction waits for a connection of its pool. */
  connectionWaitMs: number;
  /** The most one statement may take, waiting for locks included. */
  statementMs: number;
  /** The same for the statements with which the rebuild at the start marks the objects of a tenant. */
  markStatementMs: number;
  /** The most `stop` waits for what is under way. */
  stopWaitMs: number;
}

/**
 * The first two are the defaults of the request pool, on which the same rows are marked and read. The rebuild runs only at
 * the start, so its marks may wait longer for a large change that holds the same rows, still well below the ten minutes
 * after which on-call is told. A stop waits longer than a segment of a round (5 s) with one question to the permission
 * service (2.5 s); a push asks two, so a slow one can still be under way then.
 */
export const defaultSyncLimits: SyncLimits = {
  connectionWaitMs: defaultConnectionWaitMs,
  statementMs: defaultStatementTimeoutMs,
  markStatementMs: 5 * 60_000,
  stopWaitMs: 8000,
};

/** From here to the end of the transaction a statement is cut off after `ms`; the transaction is then rolled back. */
export const limitStatements = (tx: DbTransaction, ms: number) =>
  sql`select set_config('statement_timeout', ${String(ms)}, true)`.execute(tx);

/**
 * `db` with limits on a transaction that runs as `transaction().execute(…)`. One that is opened in another way, or whose
 * access mode or isolation level is set first, has none of them; neither has a statement outside a transaction. The pool
 * stays as it is for whoever else uses it.
 */
export function withLimits(db: Db, { connectionWaitMs, statementMs }: SyncLimits): Db {
  const transaction = () => {
    const builder = db.transaction();
    const execute = builder.execute.bind(builder);
    const limited: typeof builder.execute = (operation) => new Promise((resolve, reject) => {
      let hasGivenUp = false;
      const timer = setTimeout(() => {
        hasGivenUp = true;
        reject(new Error('no database connection within ' + String(connectionWaitMs) + ' ms'));
      }, connectionWaitMs);
      execute(async (tx) => {
        clearTimeout(timer);
        // The caller has gone on without it: its turn in the queue of the pool ends here.
        if (hasGivenUp) throw new Error('given up');
        await limitStatements(tx, statementMs);
        return operation(tx);
      }).finally(() => { clearTimeout(timer); }).then(resolve, reject);
    });
    return Object.assign(builder, { execute: limited });
  };
  return new Proxy(db, {
    get(target, name) {
      if (name === 'transaction') return transaction;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) as unknown : value;
    },
  });
}

/**
 * Work that runs one piece at a time. At most one piece waits for its turn: another that comes meanwhile is not added,
 * because the one that waits reads what there is to do only when it starts.
 */
export class Turns {
  private last = Promise.resolve();
  private isWaiting = false;

  /** Adds `work`. With `failed`, which is how `await` calls it, `work` is told once all that was added so far has ended. */
  then(work: (value: undefined) => unknown, failed?: (reason: unknown) => unknown): this {
    if (failed) {
      void this.last.then(() => work(undefined), failed);
      return this;
    }
    if (this.isWaiting) return this;
    this.isWaiting = true;
    this.last = this.last.then(async () => {
      this.isWaiting = false;
      await work(undefined);
    });
    return this;
  }

  /** Tells `failed` what the work added so far has thrown; work that is added after this runs all the same. */
  catch(failed: (reason: unknown) => unknown): this {
    this.last = this.last.catch(async (reason: unknown) => { await failed(reason); });
    return this;
  }
}

/** Whether `work` ends within `ms`. What it throws until then is thrown. */
export async function endsWithin(work: () => Promise<void>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(resolve, ms, false); });
  try {
    return await Promise.race([work().then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}
