import { type RawBuilder, sql } from 'kysely';
import type { DbSession, DbTransaction } from './db.ts';

/** Audit records read at a time, newest first, along the (tenant_id, seq) key. */
const auditPage = 500;

/** The emergency stops that end this person's work: one for the whole workspace, or one they pressed for their own. */
const endsMine = (session: DbSession) => sql`action = 'agent.emergency_stop'
  and (metadata ->> 'scope' = 'tenant' or actor_id = ${session.userId})`;

interface AuditPage { newest: string | null; oldest: string | null; asked: boolean; stopped: boolean; too_old: boolean | null }

/**
 * Whether an emergency stop that ends this person's work came after they asked for the plan. Both are audit records,
 * so their order is their number (seq), never a clock. Reads back to the plan's staff_plan.created record, at most
 * `lookbackMs`; 'unknown' when it is not there. `newest` is the last number read: stoppedAfter takes it from there.
 */
export async function stopSinceAsked(tx: DbTransaction, session: DbSession, planId: string, lookbackMs: number)
  : Promise<{ newest: string } | 'stopped' | 'unknown'> {
  let newest: string | null = null;
  let before: string | null = null;
  do {
    const older: RawBuilder<unknown> = before === null ? sql`` : sql`and seq < ${before}::bigint`;
    const page: AuditPage | undefined = (await sql<AuditPage>`with page as materialized (
        select seq, action, object_id, actor_id, metadata, recorded_at from audit_records
        where tenant_id = ${session.tenantId} ${older} order by seq desc limit ${auditPage}),
      found as (select max(seq) as newest, min(seq) as oldest, min(recorded_at) as back_to,
        max(seq) filter (where action = 'staff_plan.created' and object_id = ${planId}) as asked,
        max(seq) filter (where ${endsMine(session)}) as stopped from page)
      select newest::text as newest, oldest::text as oldest, asked is not null as asked,
        stopped is not null and (asked is null or stopped > asked) as stopped,
        back_to < now() - make_interval(secs => ${lookbackMs / 1000}) as too_old from found`.execute(tx)).rows.at(0);
    if (!page?.newest) return 'unknown';
    newest ??= page.newest;
    if (page.stopped) return 'stopped';
    if (page.asked) return { newest };
    before = page.too_old ? null : page.oldest;
  } while (before !== null);
  return 'unknown';
}

/** Such a stop among the records after number `newest`. Only final while the caller holds the workspace's audit lock. */
export async function stoppedAfter(tx: DbTransaction, session: DbSession, newest: string) {
  const found = (await sql<{ stopped: boolean }>`select exists (select from audit_records
    where tenant_id = ${session.tenantId} and seq > ${newest}::bigint and ${endsMine(session)}) as stopped`.execute(tx)).rows.at(0);
  return found?.stopped !== false;
}

