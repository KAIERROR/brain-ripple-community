/**
 * Limits for the API's request pool (DATABASE_URL), read from the environment. Unset or empty: the default; 0: no limit.
 * The authz sync pool and the command-line tools get neither: their sweeps and migrations may run long statements.
 * The sign-in pool has the first one, and a shorter wait of its own (sign-in-db.ts).
 * - DATABASE_STATEMENT_TIMEOUT_MS, default 60 s: the most one statement may take, waiting for locks included. A request
 *   answers in well under a second; a long transaction (an import, a sync batch) is many statements, each counted alone.
 * - DATABASE_CONNECTION_WAIT_MS, default 30 s: the most a caller waits for a connection of the pool, a new one or one
 *   given back. Without it a caller queues for as long as all connections stay busy.
 */
export const defaultStatementTimeoutMs = 60_000;
export const defaultConnectionWaitMs = 30_000;

function milliseconds(name: string, value: string | undefined, fallback: number) {
  if (value === undefined || value.trim() === '') return fallback;
  if (!/^\d{1,9}$/.test(value.trim())) throw new Error(name + ' must be a whole number of milliseconds, 0 for no limit');
  return Number(value.trim());
}

export function serverDbTimeouts(env: NodeJS.ProcessEnv) {
  return {
    statementTimeoutMs: milliseconds('DATABASE_STATEMENT_TIMEOUT_MS', env.DATABASE_STATEMENT_TIMEOUT_MS, defaultStatementTimeoutMs),
    connectionWaitMs: milliseconds('DATABASE_CONNECTION_WAIT_MS', env.DATABASE_CONNECTION_WAIT_MS, defaultConnectionWaitMs),
  };
}

/** The openDb options of the server's two pools. Only the request pool has the limits. */
export function serverPoolOptions(env: NodeJS.ProcessEnv) {
  return { request: serverDbTimeouts(env), authzSync: { max: 2, name: 'authz sync pool' } };
}
