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

const mcpActionStart = '^(mcp[.]|claude[.]mcp__)';
const mcpAction = new RegExp(mcpActionStart, 'i');
export const isMcpAction = (action: string) => mcpAction.test(action);
/** An approval `a` a takeover holds back and makes void: a Computer Use step's or an MCP call's. */
export const heldByTakeover = sql<boolean>`(a.kind = 'computer_use' or a.action ~* ${mcpActionStart})`;

/**
 * Such an approval after a takeover: a 「請你接手」 card of its person, for any of their tasks, ended after it was given.
 * What they did meanwhile may have changed what it acts on, so it lets nothing through. Every query that uses up or
 * names an approved card asks this: the Bridge that asked, another Bridge that took the task over, a resubmitted card.
 */
export const voidedByTakeover = sql<boolean>`(${heldByTakeover} and a.status = 'approved' and exists (select from takeovers k
  where k.tenant_id = a.tenant_id and k.origin_user_id = a.origin_user_id and least(k.resolved_at, k.expires_at) > a.decided_at))`;

export async function takeoverWaiting(tx: DbTransaction, session: DbSession, taskId: string) {
  return (await sql<{ stops: boolean }>`select ${takeoverStops(session, sql`${taskId}`)} as stops`.execute(tx)).rows[0].stops;
}
