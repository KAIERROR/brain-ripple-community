import { sql } from 'kysely';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { emergencyStopDeadlineMs } from '@brain-ripple/contracts/policy';
import type { DbSession, DbTransaction } from './db.ts';
import { ApiError } from './http.ts';

/** A Bridge is online while it was seen this recently. */
export const bridgeOnlineMs = 10_000;

/** How long a stopped run still counts: the stop deadline every Bridge has. The server allows no new step once the stop
 *  is written; this covers the step that was already under way on the Mac. */
const stoppedRunCountsMs = emergencyStopDeadlineMs;

/**
 * The caller has a run that may use Computer Use: every approve of theirs needs a desktop proof, and the changes below
 * wait. A cancelled or stopped one still counts for stoppedRunCountsMs (10 seconds).
 */
export async function computerUseMayRun(tx: DbTransaction, session: DbSession) {
  return (await sql<{ found: boolean }>`select exists (select from agent_tasks where tenant_id = ${session.tenantId}
    and origin_user_id = ${session.userId} and computer_use_seen and (status <> all(${finalTaskStatuses}::text[])
      or (status in ('cancelled', 'stopped') and finished_at > clock_timestamp() - make_interval(secs => ${stoppedRunCountsMs / 1000}))))
    as found`.execute(tx)).rows[0].found;
}

/** 400 while the caller's Computer Use may run. Call it before the first write of a change that opens access. */
export async function refuseWhileComputerUse(tx: DbTransaction, session: DbSession) {
  if (await computerUseMayRun(tx, session)) throw new ApiError('BAD_REQUEST', computerUseRunningText);
}

/**
 * What an Agent is told (its prompt, its skills, its notes) also steers its schedules, and a run above A0 acts
 * without asking. So 400 while the caller's Computer Use may run and one of these Agents has such a schedule, also a
 * switched-off one.
 * The caller may read them all (RLS): a personal Agent has only its owner's, a company Agent's are for the core tier.
 */
export async function refusePromptWhileComputerUse(tx: DbTransaction, session: DbSession, agentIds: readonly string[]) {
  const acting = agentIds.length > 0 && (await sql<{ found: boolean }>`select exists (select from schedules
    where tenant_id = ${session.tenantId} and agent_id = any(${[...agentIds]}::text[]) and action_level <> 'A0') as found`
    .execute(tx)).rows[0].found;
  if (acting) await refuseWhileComputerUse(tx, session);
}

