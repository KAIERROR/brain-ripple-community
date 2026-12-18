import { sql } from 'kysely';
import { errorCode } from './attachment-retention.ts';
import type { Audit } from './audit-port.ts';
import { endGrants, grantsEnded } from './computer-use.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { auditDispatchStopped, stopDispatched } from './dispatch-stop.ts';
import type { DispatchTasks } from './dispatch-tasks.ts';
import { ApiError } from './http.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import type { Orchestrator } from './orchestration.ts';

type StopScope = 'mine' | 'tenant';
interface StoppedTask { task_id: string; origin_user_id: string; agent_id: string }
interface CancelledPlan { plan_id: string; owner_id: string }
interface Stopped { tasks: StoppedTask[]; plans: CancelledPlan[] }

/**
 * The most each of the two statements of cancelThenStop may take, waiting for locks included. statement_timeout, not
 * lock_timeout, which counts every lock on its own.
 */
const statementMs = 500;
/** The most they may take together: once before the stop is stored, and once for all the follow-ups after it. */
const togetherMs = 1000;
/** How often the plans are tried again after the stop itself is stored. */
const followUps = 3;

const statementTimeout = (tx: DbTransaction, value: string) =>
  sql`select set_config('statement_timeout', ${value}::text, true)`.execute(tx);

/** Pauses the schedules in the stop's scope. Only the stop itself does this, never a follow-up. */
async function pauseSchedules(tx: DbTransaction, scope: StopScope) {
  return (await sql<{ schedule_id: string }>`select schedule_id from br_stop_schedules(${scope === 'tenant'})`
    .execute(tx)).rows.map((row) => row.schedule_id);
}

async function stopTasks(tx: DbTransaction, scope: StopScope) {
  return (await sql<StoppedTask>`select * from ${
    scope === 'tenant' ? sql`br_stop_tenant()` : sql`br_stop_mine()`}`.execute(tx)).rows;
}

/** The plans that wait for a confirmation: the caller's own under their row security, everyone's through the database. */
async function cancelPlans(tx: DbTransaction, session: DbSession, scope: StopScope) {
  if (scope === 'tenant') return (await sql<CancelledPlan>`select plan_id, owner_id from br_cancel_proposed_plans()`.execute(tx)).rows;
  return (await sql<CancelledPlan>`with open_cards as materialized (select id from staff_plans
      where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and status = 'proposed' order by id for update)
    update staff_plans p set status = 'cancelled', decided_at = now() from open_cards o
      where p.tenant_id = ${session.tenantId} and p.id = o.id returning p.id as plan_id, p.owner_id`.execute(tx)).rows;
}

/**
 * Cancels the open plans, then stops the tasks of a confirmation that got to its plan first: the cancel waits for that
 * confirmation to commit, so the second stop sees what it sent out. Both within `limitMs`.
 */
async function cancelThenStop(tx: DbTransaction, session: DbSession, scope: StopScope, limitMs: number): Promise<Stopped> {
  const end = performance.now() + limitMs;
  // Never 0, which is no limit.
  const left = () => String(Math.max(1, Math.floor(Math.min(statementMs, end - performance.now()))));
  const usual = (await sql<{ value: string }>`select current_setting('statement_timeout') as value`.execute(tx)).rows.at(0)?.value ?? '0';
  await statementTimeout(tx, left());
  const plans = await cancelPlans(tx, session, scope);
  await statementTimeout(tx, left());
  const tasks = await stopTasks(tx, scope);
  await statementTimeout(tx, usual);
  return { tasks, plans };
}

/** What a stop does besides the tasks and plans themselves: their cards, dispatches, Agents, grants, records and notices. */
async function settle(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession, scope: StopScope, { tasks, plans }: Stopped) {
  const cards = await o.stopCards(tx, tasks.map((row) => row.task_id), scope === 'tenant');
  const dispatched = await stopDispatched(tx, session, o, tasks.map((row) => ({ id: row.task_id, origin_user_id: row.origin_user_id })));
  const agentIds = [...new Set(tasks.map((row) => row.agent_id))].sort();
  for (const agentId of agentIds) await sql`select br_refresh_agent_status(${agentId})`.execute(tx);
  const grants = await endGrants(tx, 'emergency_stop', { everyone: scope === 'tenant' });
  // Lock order: the workspace's audit lock comes with the first record, after every row lock above.
  await o.cardsStopped(tx, session, cards, 'emergency_stop');
  await auditDispatchStopped(audit, tx, session, dispatched);
  await grantsEnded(tx, session, audit, grants);
  for (const plan of plans) {
    await o.auditStaffPlan(tx, session, 'staff_plan.cancelled', plan.plan_id, { from: 'proposed', to: 'cancelled', reason: 'emergency_stop' });
    await o.notice(tx, session, 'staff_plan.updated', plan.plan_id, plan.owner_id);
  }
  for (const row of tasks) {
    await audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'task.status_changed', objectId: row.task_id,
      metadata: { from: 'open', to: 'stopped' },
    });
    await o.notice(tx, session, 'task.updated', row.task_id, row.origin_user_id);
  }
  for (const agentId of agentIds) await o.notice(tx, session, 'agent.status', agentId, session.userId);
  await o.summarizeStopped(tx, session.tenantId, tasks);
}

/** The stop itself, in one transaction. The plans are a part of it that may fail without taking the stop with it. */
function stopOnce(o: Orchestrator, audit: Audit, session: DbSession, scope: StopScope) {
  return o.run(session, async (tx) => {
    const core = (await sql<{ core: boolean }>`select br_is_admin() as core`.execute(tx)).rows.at(0)?.core === true;
    if (!core) throw new ApiError('FORBIDDEN');
    // Schedules first, then tasks: a firing locks its schedule row before it starts a task, so this order never waits
    // on it in a circle, and a task a firing committed just before is stopped below with the rest.
    const paused = await pauseSchedules(tx, scope);
    // Before the plans: a plan whose task is stopped here never becomes a card, one that ended before is a card by now.
    const stopped: Stopped = { tasks: await stopTasks(tx, scope), plans: [] };
    let complete = true;
    await sql`savepoint open_plans`.execute(tx);
    try {
      const more = await cancelThenStop(tx, session, scope, togetherMs);
      stopped.tasks.push(...more.tasks);
      stopped.plans.push(...more.plans);
    } catch (error) {
      complete = false;
      await sql`rollback to savepoint open_plans`.execute(tx);
      o.log('[stop] open plans not cancelled with the stop (' + errorCode(error) + ')');
    }
    await sql`release savepoint open_plans`.execute(tx);
    await settle(o, audit, tx, session, scope, stopped);
    // Ids and the two changed fields only: no title, owner or instructions.
    for (const scheduleId of paused) {
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'schedule.updated', objectId: scheduleId,
        metadata: { fields: ['enabled', 'disabled_reason'] },
      });
    }
    // confirmStaffPlan looks for this record (stop-record.ts): it must be stored with the stop, whatever became of the plans.
    await audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'agent.emergency_stop',
      metadata: { scope, task_count: stopped.tasks.length, schedule_count: paused.length },
    });
    return { tasks: stopped.tasks, pausedCount: paused.length, complete };
  });
}

/**
 * POST /api/stop. A deadlock starts the whole stop again. `complete` is false when the open plans could not be dealt
 * with, also not afterwards: what was stopped stays stopped, but work confirmed at that moment may still run.
 */
export async function emergencyStop(o: Orchestrator, audit: Audit, dispatchTasks: DispatchTasks, session: DbSession, scope: StopScope) {
  const first = await retryDeadlockOnce(() => stopOnce(o, audit, session, scope));
  const tasks = [...first.tasks];
  let { complete } = first;
  // Cloud work ends now, not after the follow-up.
  o.cloud.abort(first.tasks.map((row) => row.task_id));
  const end = performance.now() + togetherMs;
  for (let attempt = 1; !complete && attempt <= followUps; attempt += 1) {
    try {
      const more = await o.run(session, async (tx) => {
        // What is left of the time, shared out: a plan that stays locked does not use it up before the last attempt.
        const stopped = await cancelThenStop(tx, session, scope, (end - performance.now()) / (followUps - attempt + 1));
        await settle(o, audit, tx, session, scope, stopped);
        return stopped.tasks;
      });
      o.cloud.abort(more.map((row) => row.task_id));
      tasks.push(...more);
      complete = true;
    } catch (error) {
      o.log('[stop] open plans not cancelled after the stop, attempt ' + String(attempt) + ' (' + errorCode(error) + ')');
    }
  }
  await dispatchTasks.settleStopped(session.tenantId, tasks.map((row) => row.origin_user_id));
  return { taskIds: tasks.map((row) => row.task_id), pausedCount: first.pausedCount, complete };
}
