import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import type { DbSession, DbTransaction } from './db.ts';

export async function lockTakeovers(tx: DbTransaction, session: DbSession, mode: 'open' | 'read') {
  const key = sql`hashtextextended(${'takeover:' + session.tenantId + ':' + session.userId}, 0)`;
  await (mode === 'open' ? sql`select pg_advisory_xact_lock(${key})` : sql`select pg_advisory_xact_lock_shared(${key})`).execute(tx);
}

/**
 * A card `k` that stops this task (`taskId`: a value or a column). Its own task's card counts until it is answered or
 * swept, also past its time (the task is about to wait for its owner); another task's only while it can be answered.
 */
export const takeoverStops = (session: DbSession, taskId: RawBuilder<unknown>) => sql<boolean>`exists (select from takeovers k
  where k.tenant_id = ${session.tenantId} and k.origin_user_id = ${session.userId} and k.state = 'waiting'
    and (k.task_id = ${taskId} or k.expires_at > clock_timestamp()))`;

export async function takeoverWaiting(tx: DbTransaction, session: DbSession, taskId: string) {
  return (await sql<{ stops: boolean }>`select ${takeoverStops(session, sql`${taskId}`)} as stops`.execute(tx)).rows[0].stops;
}
