import { sql } from 'kysely';
import { errorCode } from './attachment-retention.ts';
import type { Audit } from './audit-port.ts';
import { endGrants, grantsEnded } from './computer-use.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { auditDispatchStopped, auditWaitingStopped, cardsMayBeLeft, stopDispatched, stopWaitingCards } from './dispatch-stop.ts';
import type { WaitingCard } from './dispatch-stop.ts';
import type { DispatchTasks } from './dispatch-tasks.ts';
import { ApiError } from './http.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import type { Orchestrator } from './orchestration.ts';

type StopScope = 'mine' | 'tenant';
interface StoppedTask { task_id: string; origin_user_id: string; agent_id: string }
interface CancelledPlan { plan_id: string; owner_id: string }
interface Stopped { tasks: StoppedTask[]; plans: CancelledPlan[]; cards: WaitingCard[] }

/**
 * The most each of the two statements of cancelThenStop may take, waiting for locks included, and the most one batch of
 * the waiting cards may take. statement_timeout, not lock_timeout, which counts every lock on its own.
 */
const statementMs = 500;
/** The most they may take together: once before the stop is stored, and once for all the follow-ups after it. */
const togetherMs = 1000;
/** How often the plans and the waiting cards are tried again after the stop itself is stored. */
const followUps = 3;

const statementTimeout = (tx: DbTransaction, value: string) =>
  sql`select set_config('statement_timeout', ${value}::text, true)`.execute(tx);
const usualTimeout = async (tx: DbTransaction) =>
  (await sql<{ value: string }>`select current_setting('statement_timeout') as value`.execute(tx)).rows.at(0)?.value ?? '0';
/** Never 0, which is no limit. */
const limitOf = (ms: number) => String(Math.max(1, Math.floor(Math.min(statementMs, ms))));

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
  const left = () => limitOf(end - performance.now());
  const usual = await usualTimeout(tx);
  await statementTimeout(tx, left());
  const plans = await cancelPlans(tx, session, scope);
  await statementTimeout(tx, left());
  const tasks = await stopTasks(tx, scope);
  await statementTimeout(tx, usual);
  return { tasks, plans, cards: [] };
}

/**
 * One batch of the cards that have not started yet and would start by themselves, within `limitMs` and never longer than
 * statementMs. One per transaction: each batch locks its cards in id order, and a stored one is not undone by the next.
 * After the tasks: a task opened for one of them while the stop ran is found there, and stops with its card below.
 */
async function stopWaiting(tx: DbTransaction, scope: StopScope, limitMs: number) {
  const usual = await usualTimeout(tx);
  await statementTimeout(tx, limitOf(limitMs));
  const cards = await stopWaitingCards(tx, scope === 'tenant');
  await statementTimeout(tx, usual);
  return cards;
}

/** What a stop does besides the tasks and plans themselves: their cards, dispatches, Agents, grants, records and notices. */
async function settle(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession, scope: StopScope,
  { tasks, plans, cards: waiting }: Stopped) {
  const cards = await o.stopCards(tx, tasks.map((row) => row.task_id), scope === 'tenant');
  const dispatched = await stopDispatched(tx, session, o, tasks.map((row) => ({ id: row.task_id, origin_user_id: row.origin_user_id })));
  const agentIds = [...new Set(tasks.map((row) => row.agent_id))].sort();
  for (const agentId of agentIds) await sql`select br_refresh_agent_status(${agentId})`.execute(tx);
  const grants = await endGrants(tx, 'emergency_stop', { everyone: scope === 'tenant' });
  // Lock order: the workspace's audit lock comes with the first record, after every row lock above.
  await o.cardsStopped(tx, session, cards, 'emergency_stop');
  await auditDispatchStopped(audit, tx, session, dispatched);
  await auditWaitingStopped(audit, tx, session, waiting);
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

/**
 * The stop itself, in one transaction. The plans and the waiting cards are parts of it that may each fail without taking
 * the stop with them.
 */
function stopOnce(o: Orchestrator, audit: Audit, session: DbSession, scope: StopScope) {
  return o.run(session, async (tx) => {
    const core = (await sql<{ core: boolean }>`select br_is_admin() as core`.execute(tx)).rows.at(0)?.core === true;
    if (!core) throw new ApiError('FORBIDDEN');
    // Schedules first, then tasks: a firing locks its schedule row before it starts a task, so this order never waits
    // on it in a circle, and a task a firing committed just before is stopped below with the rest.
    const paused = await pauseSchedules(tx, scope);
    // Before the plans: a plan whose task is stopped here never becomes a card, one that ended before is a card by now.
    const stopped: Stopped = { tasks: await stopTasks(tx, scope), plans: [], cards: [] };
    let plansDone = true;
    await sql`savepoint open_plans`.execute(tx);
    try {
      const more = await cancelThenStop(tx, session, scope, togetherMs);
      stopped.tasks.push(...more.tasks);
      stopped.plans.push(...more.plans);
    } catch (error) {
      plansDone = false;
      await sql`rollback to savepoint open_plans`.execute(tx);
      o.log('[stop] open plans not cancelled with the stop (' + errorCode(error) + ')');
    }
    await sql`release savepoint open_plans`.execute(tx);
    // After every task of the stop, before what settle locks: cards are locked after tasks, as where a card's task opens.
    let cardsDone = true;
    await sql`savepoint waiting_cards`.execute(tx);
    try {
      stopped.cards.push(...await stopWaiting(tx, scope, statementMs));
    } catch (error) {
      cardsDone = false;
      await sql`rollback to savepoint waiting_cards`.execute(tx);
      o.log('[stop] waiting cards not stopped with the stop (' + errorCode(error) + ')');
    }
    await sql`release savepoint waiting_cards`.execute(tx);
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
    return { tasks: stopped.tasks, cards: stopped.cards, pausedCount: paused.length, plansDone,
      cardsDone: cardsDone && !cardsMayBeLeft(stopped.cards) };
  });
}

/**
 * POST /api/stop. A deadlock starts the whole stop again.
 *
 * The waiting cards stop in batches, each stored with its records: at most one with the stop itself, which has statementMs
 * of its own, and at most one in every follow-up while cards may be left. The follow-ups share togetherMs, the records of a
 * batch included, so a slow one leaves less for the next. A batch that fails does not undo the ones stored before it. When
 * cards may be left after the last of them `complete` is false.
 *
 * `complete` is also false when the open plans or the waiting cards could not be dealt with, also not afterwards, and when
 * a task of a stopped card did not end. In each of these cases the stop itself is stored and what was stopped stays
 * stopped, but work confirmed or opened at that moment may still run.
 */
export async function emergencyStop(o: Orchestrator, audit: Audit, dispatchTasks: DispatchTasks, session: DbSession, scope: StopScope) {
  const first = await retryDeadlockOnce(() => stopOnce(o, audit, session, scope));
  const tasks = [...first.tasks];
  const cards = [...first.cards];
  let { plansDone, cardsDone } = first;
  // Cloud work ends now, not after the follow-up.
  o.cloud.abort(first.tasks.map((row) => row.task_id));
  const end = performance.now() + togetherMs;
  for (let attempt = 1; !(plansDone && cardsDone) && attempt <= followUps; attempt += 1) {
    const plansLeft = !plansDone;
    const cardsLeft = !cardsDone;
    // Names the part that was left and failed in the record below.
    let part = plansLeft ? 'open plans not cancelled' : 'waiting cards not stopped';
    try {
      const more = await o.run(session, async (tx) => {
        // What is left of the time, shared out: a plan or card that stays locked does not use it up before the last attempt.
        const until = performance.now() + (end - performance.now()) / (followUps - attempt + 1);
        // Only the parts that failed, in the stop's order. Each may fail again without taking the other with it.
        let stopped: Stopped = { tasks: [], plans: [], cards: [] };
        let plansCancelled = true;
        if (plansLeft) {
          const left = until - performance.now();
          await sql`savepoint open_plans`.execute(tx);
          try {
            // Half of it when cards wait as well: a plan that stays locked leaves them time of their own.
            stopped = await cancelThenStop(tx, session, scope, cardsLeft ? left / 2 : left);
          } catch (error) {
            plansCancelled = false;
            await sql`rollback to savepoint open_plans`.execute(tx);
            o.log('[stop] ' + part + ' after the stop, attempt ' + String(attempt) + ' (' + errorCode(error) + ')');
          }
          await sql`release savepoint open_plans`.execute(tx);
        }
        let cardsStopped = true;
        if (cardsLeft) {
          part = 'waiting cards not stopped';
          // A card that is still held does not undo the plans cancelled just above.
          await sql`savepoint waiting_cards`.execute(tx);
          try {
            stopped.cards = await stopWaiting(tx, scope, until - performance.now());
          } catch (error) {
            cardsStopped = false;
            await sql`rollback to savepoint waiting_cards`.execute(tx);
            o.log('[stop] ' + part + ' after the stop, attempt ' + String(attempt) + ' (' + errorCode(error) + ')');
          }
          await sql`release savepoint waiting_cards`.execute(tx);
        }
        // Settled only when a part got through: an attempt that did nothing leaves approvals and grants made since the stop.
        if ((plansLeft && plansCancelled) || (cardsLeft && cardsStopped)) await settle(o, audit, tx, session, scope, stopped);
        return { ...stopped, plansCancelled, cardsStopped };
      });
      if (more.tasks.length > 0) o.cloud.abort(more.tasks.map((row) => row.task_id));
      tasks.push(...more.tasks);
      cards.push(...more.cards);
      plansDone = more.plansCancelled;
      cardsDone = more.cardsStopped && !cardsMayBeLeft(more.cards);
    } catch (error) {
      o.log('[stop] ' + part + ' after the stop, attempt ' + String(attempt) + ' (' + errorCode(error) + ')');
    }
  }
  // A task opened for a waiting card just before the stop locked it ends here, with the tasks below the stopped ones.
  const settled = await dispatchTasks.settleStopped(session.tenantId,
    [...tasks.map((row) => row.origin_user_id), ...cards.map((row) => row.origin_user_id)]);
  return { taskIds: tasks.map((row) => row.task_id), pausedCount: first.pausedCount, complete: plansDone && cardsDone && settled };
}

