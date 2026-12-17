import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import {
  a2aAgentDailyLimit, a2aAskerPairDailyLimit, a2aAskerPairHourlyLimit, a2aOwnerDailyLimit, a2aOwnerHourlyLimit,
  a2aThreadRoundTrips,
} from '@brain-ripple/contracts/policy';
import type { Audit, AuditInput } from './audit-port.ts';
import type { DbTransaction } from './db.ts';

export const limitTimeZone = 'Asia/Taipei';

const limits = {
  a2a_agent_daily: a2aAgentDailyLimit,
  a2a_owner_daily: a2aOwnerDailyLimit,
  a2a_owner_hourly: a2aOwnerHourlyLimit,
  a2a_asker_pair_daily: a2aAskerPairDailyLimit,
  a2a_asker_pair_hourly: a2aAskerPairHourlyLimit,
  a2a_thread_round_trips: a2aThreadRoundTrips,
} as const;
export type LimitName = keyof typeof limits;

export function limitOf(name: LimitName): number {
  return limits[name];
}

/** Start of today's Asia/Taipei day (timestamptz), the same expression as br_count_agent_usage (119). */
export const dayStart = sql<Date>`(date_trunc('day', now() at time zone 'Asia/Taipei') at time zone 'Asia/Taipei')`;
/** Start of this hour (timestamptz). Whole hours are the same in UTC and Asia/Taipei (+08:00, no daylight time). */
export const hourStart = sql<Date>`(date_trunc('hour', now() at time zone 'UTC') at time zone 'UTC')`;
/** The Asia/Taipei date (date) of a timestamptz expression. */
export const limitDate = (at: RawBuilder<unknown>) => sql<string>`((${at}) at time zone 'Asia/Taipei')::date`;
/** Today's Asia/Taipei date as YYYY-MM-DD, read from the database clock (the one the counters use). */
export async function limitToday(tx: DbTransaction): Promise<string> {
  const row = (await sql<{ today: string }>`select to_char(${limitDate(sql`now()`)}, 'YYYY-MM-DD') as today`.execute(tx))
    .rows.at(0);
  if (!row) throw new Error('No database clock');
  return row.today;
}

export type LimitWindow = 'daily_limit' | 'hourly_limit';

/**
 * Runs a counting statement that takes its counter rows under a lock and raises program_limit_exceeded (54000) with
 * DETAIL daily_limit or hourly_limit past a limit (br_count_agent_usage). It runs inside a savepoint: a refusal
 * rolls back that statement's counts only and returns the window, so the caller can still write its refusal and
 * commit; any other error is thrown. null: counted.
 */
export async function countUnderLock(tx: DbTransaction, statement: RawBuilder<unknown>): Promise<LimitWindow | null> {
  await sql`savepoint br_limit_count`.execute(tx);
  try {
    await statement.execute(tx);
  } catch (error) {
    const { code, detail } = error as { code?: unknown; detail?: unknown };
    if (code === '54000' && (detail === 'daily_limit' || detail === 'hourly_limit')) {
      await sql`rollback to savepoint br_limit_count`.execute(tx);
      await sql`release savepoint br_limit_count`.execute(tx);
      return detail;
    }
    throw error;
  }
  await sql`release savepoint br_limit_count`.execute(tx);
  return null;
}

export async function recordLimitRefusal(tx: DbTransaction, audit: Audit, input: AuditInput) {
  await audit.record(tx, input);
}
