// Who is there to answer. One check for every request that only the person who gave the work may answer: a password, a
// one-time code, a payment (its card and each check before it is filled or sent) and a page handed over.
import { sql } from 'kysely';
import type { WorkOrigin } from '@brain-ripple/contracts/memory';
import { asUser } from './db.ts';
import type { DbSession, DbTransaction } from './db.ts';
import type { TaskRow } from './orchestration.ts';

/**
 * Work a person gave an Agent themselves. An allow list, as memoryOrigins is: any other origin, `unknown` and later
 * additions included, is refused. Not here: `schedule` and `webhook` (nobody is watching), `handoff` and `a2a` (the
 * instructions are another Agent's, even when every Agent on the chain is the person's own).
 */
const attendedOrigins: readonly WorkOrigin[] = ['agent_dm', 'channel', 'work_item', 'staff'];

/** The task was opened for a dispatch card. Its row and its handoff both say so; either one is enough. */
const forDispatchCard = (task: Pick<TaskRow, 'dispatch_card_id' | 'handoff'>) =>
  task.dispatch_card_id !== null || task.handoff.entry?.kind === 'dispatch';

/**
 * One of the tasks an AI plan of the staff assistant was split into, sent at once or after its card was confirmed: the AI
 * wrote its instructions. Its row says no more than a task the rules sent with the person's own words, so the plan of its
 * request is asked (there is at most one); a plan that fell back to the rules sent the person's own words. The plan's
 * status says it, not its items, which need not be kept. A plan is readable only by the person it belongs to, who is
 * also its tasks' asker, so it is read as the asker whoever's session this is. An error is not caught: nothing is asked then.
 */
async function fromStaffPlan(tx: DbTransaction, session: DbSession, task: Pick<TaskRow, 'request_id' | 'origin_user_id'>) {
  return asUser(tx, task.origin_user_id, async () => (await sql`select 1 from staff_plans
    where tenant_id = ${session.tenantId} and request_id = ${task.request_id} and status in ('dispatched', 'confirmed')`
    .execute(tx)).rows.length > 0);
}

/**
 * True only when a person started the run and gave this very task to the Agent. Both are needed: a handoff keeps its
 * parent's `origin` ('person'), and the staff assistant's planning run has work_origin `staff` but nobody's own request.
 * Two kinds of task look like a person's own and are refused: a dispatch card's (origin `person`, work_origin `work_item`,
 * although an Agent may have written the card), whoever sent the card, and a staff plan's.
 * Fail closed: a missing field is false.
 */
export async function attended(tx: DbTransaction, session: DbSession,
  task: Pick<TaskRow, 'request_id' | 'origin_user_id' | 'origin' | 'work_origin' | 'dispatch_card_id' | 'handoff'>) {
  if (task.origin !== 'person' || task.work_origin === undefined || !attendedOrigins.includes(task.work_origin)) return false;
  if (forDispatchCard(task)) return false;
  return task.work_origin !== 'staff' || !await fromStaffPlan(tx, session, task);
}

/**
 * True only when the asker gave this task to their own staff agent themselves, in the private conversation of the two, for
 * the change drafts (change-drafts.ts). An allow list as well, and narrower than `attended`: only that one origin, only
 * the first task of the request, and only when the agent is the asker's own staff agent now. Everything else is refused: a
 * dispatch card, a handoff, a schedule, a webhook, another company's agent, one task of a split plan, a channel, and
 * whatever is added later. Fail closed: a missing field is false.
 */
export async function askedOwnStaff(tx: DbTransaction, session: DbSession, task: Pick<TaskRow, 'request_id' | 'origin_user_id'
  | 'origin' | 'work_origin' | 'dispatch_card_id' | 'handoff' | 'agent_id'>) {
  if (task.origin !== 'person' || task.work_origin !== 'staff' || task.origin_user_id !== session.userId) return false;
  const { hop, parent_task_id: parent, entry, context } = task.handoff;
  if (hop !== 1 || parent !== null || entry !== undefined || context.channel_id !== undefined) return false;
  if (forDispatchCard(task)) return false;
  const own = (await sql`select 1 from agents where tenant_id = ${session.tenantId} and id = ${task.agent_id}
    and kind = 'staff' and owner_id = ${session.userId}`.execute(tx)).rows.length > 0;
  return own && !await fromStaffPlan(tx, session, task);
}

