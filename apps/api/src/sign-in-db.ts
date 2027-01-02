import { serverDbTimeouts } from './db-timeouts.ts';
import { openDb, withSystemTenant } from './db.ts';
import type { DbTransaction } from './db.ts';
import { ApiError } from './http.ts';

type Db = ReturnType<typeof openDb>;

/**
 * Sized for 12 people signing in while something else holds the membership lock: two rounds of 6, each waiting 2 seconds
 * at most. For more people, work these out again, with the number of connections the database allows.
 */
export const signInLimits = {
  connections: 6,
  /** How long a sign-in waits for one of the connections. */
  connectionWaitMs: 2100,
  /** From the request to its answer: 5 seconds, less some room to send it. */
  answerMs: 4800,
} as const;

/** What pg_stat_activity shows for these connections. Nothing but sign-ins may use it. */
export const signInApplication = 'brain_ripple_sign_in';

/** The openDb options of these connections: a shorter wait than the request pool's, and the same limit for one statement. */
export function signInPoolOptions(env: NodeJS.ProcessEnv) {
  return { max: signInLimits.connections, name: 'sign-in pool', applicationName: signInApplication,
    connectionWaitMs: signInLimits.connectionWaitMs, statementTimeoutMs: serverDbTimeouts(env).statementTimeoutMs };
}

/**
 * Connections only for the sign-in steps that can wait for the membership lock, so that those never use up the ones every
 * other request needs. Pass the main pool's URL: the role and the database's own settings stay the same.
 */
export function openSignInDb(connectionString: string, log?: (message: string) => void) {
  return openDb(connectionString, log, signInPoolOptions(process.env));
}

/** `startedAt` is a performance.now(): a change of the system clock does not move the end. */
export function signInTimeLeft(startedAt: number) {
  return Math.max(0, startedAt + signInLimits.answerMs - performance.now());
}

/**
 * Runs one sign-in in a transaction on `db`. No free connection in time, or no answer in time: a 503 that may be tried
 * again. A sign-in that has been answered like that never commits, however long its work still goes on.
 */
export async function signInTransaction<T>(
  db: Db, tenantId: string, startedAt: number, work: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  let connected = false;
  let committing = false;
  let answered = false;
  const signIn = withSystemTenant(db, tenantId, async (tx) => {
    connected = true;
    const result = await work(tx);
    if (answered || signInTimeLeft(startedAt) === 0) throw new ApiError('UNAVAILABLE');
    // From here on the answer is what the database says.
    committing = true;
    return result;
  }).catch((error: unknown) => {
    if (connected) throw error;
    throw new ApiError('UNAVAILABLE');
  });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (committing) return;
      answered = true;
      reject(new ApiError('UNAVAILABLE'));
    }, signInTimeLeft(startedAt));
  });
  try {
    return await Promise.race([signIn, late]);
  } finally {
    clearTimeout(timer);
  }
}
