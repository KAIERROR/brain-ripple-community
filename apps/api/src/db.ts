import { Kysely, PostgresDialect, sql } from 'kysely';
import type { Generated, Transaction } from 'kysely';
import pg from 'pg';
import { syncDatabaseUrl } from './deployment-guard.ts';

type GraphFields = Partial<Record<
  'title' | 'description' | 'name' | 'owner_id' | 'space_id' | 'goal_id' | 'due_at'
  | 'work_item_id' | 'waiting_on_user_id' | 'external_description' | 'reason'
  | 'context' | 'decision' | 'decided_by' | 'superseded_by' | 'kind' | 'uri'
  | 'actor' | 'summary' | 'result' | 'status', string | null>> & { decided_at?: Date | null };
type GraphRow = GraphFields & {
  id: string;
  tenant_id: string;
  data_level?: string;
  created_by: string;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
};
type WorkItemRow = GraphRow & {
  claimed_by_user_id?: string | null;
  claimed_agent_id?: string | null;
  claimed_at?: Date | null;
  claim_source?: string | null;
};

export interface Database {
  member: { id: string; organizationId: string; userId: string; role: string; createdAt: Date };
  session: { id: string };
  user: {
    id: string; name: string; email: string; image: Generated<string | null>; emailVerified: boolean;
    createdAt: Generated<Date>; updatedAt: Generated<Date>;
  };

  goals: GraphRow;
  spaces: GraphRow;
  work_items: WorkItemRow;
  waits: GraphRow;
  decisions: GraphRow;
  sources: GraphRow;
  run_records: GraphRow;
  events: {
    id: string;
    tenant_id: string;
    object_type: string;
    object_id: string;
    type: 'created' | 'status_changed' | 'updated';
    actor_id: string;
    payload: unknown;
    occurred_at: Generated<Date>;
  };
}

export type DbTransaction = Transaction<Database>;

type Log = (message: string) => void;
const warn: Log = (message) => { console.warn(message); };

// An idle pooled connection that the server terminates (restart, pg_terminate_backend) emits 'error' on the
// pool. Without a listener Node exits; with one the pool drops that client and opens a new one on next use.
export function watchPool(pool: pg.Pool, name: string, log: Log = warn) {
  pool.on('error', (error: Error & { code?: string }) => {
    // Code only: messages can echo hosts or parameters.
    log('[db] ' + name + ' idle connection lost (' + (error.code ?? 'unknown') + '); it will reconnect on next use');
  });
  // A checked-out client (open transaction waiting between queries) can also lose its connection. Its next
  // query fails and the pool discards it; without this listener the 'error' event would end the process.
  pool.on('connect', (client) => {
    client.on('error', (error: Error & { code?: string }) => {
      log('[db] ' + name + ' connection in use lost (' + (error.code ?? 'unknown') + ')');
    });
  });
  return pool;
}

export function openDb(connectionString: string, log: Log = warn,
  options: { max?: number; name?: string; exitOnIdle?: boolean; applicationName?: string; connectionWaitMs?: number;
    statementTimeoutMs?: number } = {}) {
  const pool = watchPool(new pg.Pool({ connectionString, ...(options.max ? { max: options.max } : {}),
    ...(options.applicationName ? { application_name: options.applicationName } : {}),
    ...(options.exitOnIdle ? { allowExitOnIdle: true } : {}),
    // After this the pool takes the caller out of its queue and refuses it. Without it, a caller waits for as long as it takes.
    ...(options.connectionWaitMs ? { connectionTimeoutMillis: options.connectionWaitMs } : {}),
    // statement_timeout of every connection of the pool; SET LOCAL statement_timeout still overrides it for one transaction.
    ...(options.statementTimeoutMs ? { statement_timeout: options.statementTimeoutMs } : {}) }), options.name ?? 'pool', log);
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

let sharedSync: Kysely<Database> | undefined;
export function sharedSyncDb() {
  if (sharedSync) return sharedSync;
  const url = syncDatabaseUrl(process.env);
  if (!url) throw new Error('DATABASE_SYNC_URL is required outside local and CI');
  sharedSync = openDb(url, warn, { max: 2, name: 'authz sync pool', exitOnIdle: true });
  return sharedSync;
}

export interface DbSession { tenantId: string; userId: string }

// Request work: both the tenant and the signed-in user come from the session only.
export function withSession<T>(
  db: Kysely<Database>, session: DbSession, operation: (tx: DbTransaction) => Promise<T>,
) {
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${session.tenantId}, true), set_config('app.user_id', ${session.userId}, true)`.execute(tx);
    return operation(tx);
  });
}

// System work without a signed-in user (sign-in bootstrap, seed, audit tooling, tests).
// app.user_id stays unset, so user-scoped RLS (channels, direct messages, read positions) returns nothing.
export function withSystemTenant<T>(
  db: Kysely<Database>, tenantId: string, operation: (tx: DbTransaction) => Promise<T>,
) {
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
    return operation(tx);
  });
}

// Read-only request work, used by the realtime gateway to read as each recipient.
export function withSessionReadOnly<T>(
  db: Kysely<Database>, session: DbSession, operation: (tx: DbTransaction) => Promise<T>,
) {
  return db.transaction().setAccessMode('read only').execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${session.tenantId}, true), set_config('app.user_id', ${session.userId}, true)`.execute(tx);
    return operation(tx);
  });
}

/** Runs `work` signed in as `userId` inside this transaction, then puts the session's own user back. */
export async function asUser<T>(tx: DbTransaction, userId: string, work: () => Promise<T>): Promise<T> {
  const previous = (await sql<{ user_id: string | null }>`select nullif(current_setting('app.user_id', true), '') as user_id`
    .execute(tx)).rows[0]?.user_id ?? null;
  const restore = () => sql`select set_config('app.user_id', ${previous ?? ''}, true)`.execute(tx);
  await sql`select set_config('app.user_id', ${userId}, true)`.execute(tx);
  let done: T;
  try {
    done = await work();
  } catch (error) {
    // Postgres refused: the transaction takes nothing more until its rollback, which puts the user back too. Keep why.
    await restore().catch(() => undefined);
    throw error;
  }
  await restore();
  return done;
}
