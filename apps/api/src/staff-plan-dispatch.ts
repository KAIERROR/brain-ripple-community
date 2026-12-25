import { finalTaskStatuses, hiddenAgentId, hiddenTaskInstructions, staffPlanRecord } from '@brain-ripple/contracts/a2a';
import type { StaffPlanRecord } from '@brain-ripple/contracts/a2a';
import type { ActionLevel } from '@brain-ripple/contracts/policy';
import { actionLevelRank, defaultActionCeiling, maxFanOut, maxHops, maxTasksPerRequest, useAllows } from '@brain-ripple/contracts/policy';
import { sql } from 'kysely';
import { agentIdMention, agentRefs, redactAgents } from './agents.ts';
import type { AgentAccess } from './agents.ts';
import { lockChannels } from './chat.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { ApiError } from './http.ts';
import { readTaskRow } from './orchestration.ts';
import type { Orchestrator, TaskRow } from './orchestration.ts';
import { actionFor, dispatchTo } from './staff.ts';
import type { StaffOutcome } from './staff.ts';
import type { StaffPlanProposalHandler, StaffPlanRow } from './staff-plan.ts';
import { stoppedAfter, stopSinceAsked } from './stop-record.ts';

/** A card waits this long for the owner. */
export const staffPlanCardMs = 24 * 60 * 60 * 1000;
/** The staff assistant's line when a card ran out of time. */
export const staffPlanExpiredText = '這張確認卡過期了，要的話再跟我說一次';
/** The answer (409) to confirming a card that was cancelled, or that an emergency stop came after. */
export const staffPlanCancelledText = '這張確認卡已經取消，沒有派出任何工作。';
/** How far back confirming looks for the plan's first record: a card's life starts when the plan is done, a little after it. */
const askedWithinMs = staffPlanCardMs + 60 * 60 * 1000;
/** The plan task's own summary (never what the AI wrote). */
const planTaskSummary = '幕僚已拆好交辦。';

/** An item as stored in staff_plans.items: the record's fields, plus the task it became once sent out. */
interface PlanItem { agent_id: string; instructions: string; level: ActionLevel; task_id?: string }
type PlanRow = StaffPlanRow & {
  items: PlanItem[] | null; level: ActionLevel | null; summary: string | null; fallback_reason: StaffPlanRecord['fallback_reason'];
  created_at: Date; decided_at: Date | null;
};

const above = (a: ActionLevel, b: ActionLevel) => actionLevelRank[a] > actionLevelRank[b];
const lower = (a: ActionLevel, b: ActionLevel) => above(a, b) ? b : a;
const highest = (levels: readonly ActionLevel[]) => levels.reduce<ActionLevel>((top, level) => above(level, top) ? level : top, 'A0');

// ---- The re-check ---------------------------------------------------------------------------------------------------

/**
 * One agent of a plan, checked as the owner now. `cap`: the AI's level, or the card's. `confirmed`: tell "cannot
 * confirm right now" apart (confirmedLevelOf throws AuthzUnavailable → 503); otherwise unsure is no (levelOf).
 * Returns the agent and the level its task gets, or null when it is dropped.
 */
async function recheck(o: Orchestrator, tx: DbTransaction, session: DbSession, plan: Pick<StaffPlanRow, 'candidate_ids' | 'input'>,
  agentId: string, cap: ActionLevel | undefined, confirmed: boolean) {
  // Only the agents the AI was offered.
  if (!plan.candidate_ids.includes(agentId)) return null;
  const found = confirmed ? await o.access.confirmedLevelOf(tx, session, agentId) : await o.access.levelOf(tx, session, agentId);
  if (!found || found.row.kind === 'staff') return null;
  // A channel request: company Agents only (staff.ts). StaffPlanInput.channel is always false, but the input is read
  // back from jsonb, so the rule is kept.
  if ((plan.input.channel as boolean) && found.row.kind !== 'team') return null;
  if (found.level === 'ask') return null;
  const server = actionFor(plan.input.action_level ?? undefined, found.level);
  const level = cap ? lower(server, cap) : server;
  if (!useAllows(found.level, level)) return null;
  return { agent: { ...found.row, position: found.row.position_tier }, level };
}

type Checked = NonNullable<Awaited<ReturnType<typeof recheck>>>;

const dispatchHop = 2 as number;

/** How many more tasks the request may have (maxTasksPerRequest, the plan task and anything already sent included). */
async function room(tx: DbTransaction, session: DbSession, requestId: string) {
  const count = Number((await sql<{ n: string }>`select count(*) as n from agent_tasks where tenant_id = ${session.tenantId}
    and request_id = ${requestId}`.execute(tx)).rows[0]?.n ?? 0);
  // Every task sent from here is hop 2.
  return dispatchHop > maxHops ? 0 : Math.max(0, Math.min(maxFanOut, maxTasksPerRequest - count));
}

/** The staff assistant's line about agents dropped: a count only, never a name. */
const droppedLines = (dropped: number, over: number) => [
  ...(dropped > 0 ? ['有 ' + String(dropped) + ' 個對象沒派（你目前不能用）。'] : []),
  ...(over > 0 ? ['這次交辦已到上限，後面 ' + String(over) + ' 個沒有分派。'] : []),
];

/**
 * OrchestrationOptions.staffPlanProposal's default (staff-plan.ts StaffPlanProposalHandler). Runs in the transaction
 * of POST /api/bridge/tasks/:id/complete with the plan task, its channel and the plan row locked.
 */
export const dispatchStaffPlan: StaffPlanProposalHandler = async (o, tx, session, { plan, task, proposal, result }) => {
  const proposed = [...new Set(proposal.targets.map((target) => target.agentId))];
  const instructionsOf = new Map<string, string>();
  for (const target of proposal.targets) if (!instructionsOf.has(target.agentId)) instructionsOf.set(target.agentId, target.instructions);
  const considered = proposed.slice(0, maxFanOut);
  const kept: (Checked & { instructions: string })[] = [];
  for (const agentId of considered) {
    const checked = await recheck(o, tx, session, plan, agentId, proposal.level, false);
    if (checked) kept.push({ ...checked, instructions: instructionsOf.get(agentId) ?? '' });
  }
  if (kept.length === 0) return { fallback: 'no_target' };
  const space = await room(tx, session, plan.request_id);
  const sent = kept.slice(0, space);
  if (sent.length === 0) return { fallback: 'no_target' };
  const dropped = considered.length - kept.length;
  const over = kept.length - sent.length + proposed.length - considered.length;
  const level = highest(sent.map((entry) => entry.level));
  const card = above(level, 'A1');
  // Lock order: the plan task's cards and the staff Agent, and the agents that get a task, before the first audit record.
  await o.lockDependents(tx, session, [task.id], card ? [] : sent.map((entry) => entry.agent.id));
  // What the AI wrote becomes a task's instructions. Keys and tokens are masked, and Agents the asker
  // cannot use read 「@Agent」, before anything is stored.
  const masked = o.maskEngineOutput({ instructions: sent.map((entry) => entry.instructions), summary: proposal.summary ?? null });
  const items: PlanItem[] = [];
  for (const [index, entry] of sent.entries()) {
    items.push({ agent_id: entry.agent.id, level: entry.level,
      instructions: await o.redactAgentMentions(tx, session, masked.value.instructions[index] ?? '') });
  }
  const summary = masked.value.summary === null ? null : await o.redactAgentMentions(tx, session, masked.value.summary);
  await o.setStatus(tx, session, task, 'succeeded', {
    engine: result.engine, account: result.account, model_used: result.model_used, summary: planTaskSummary, result: null,
  });
  const tasks: TaskRow[] = [];
  const cloudStarts: string[] = [];
  const names = items.map((item) => agentIdMention(item.agent_id)).join('、');
  let body: string;
  if (card) {
    await sql`update staff_plans set status = 'proposed', items = ${JSON.stringify(items)}::jsonb, level = ${level},
        summary = ${summary}, expires_at = now() + make_interval(secs => ${staffPlanCardMs / 1000})
      where tenant_id = ${session.tenantId} and id = ${plan.id}`.execute(tx);
    body = ['這件工作需要 ' + level + '，我拆成 ' + String(items.length) + ' 件，交給 ' + names + '。你按「確認派出」後才會派出。',
      ...(level === 'A3' ? ['每個對外動作還會再問你一次。'] : []), ...droppedLines(dropped, over)].join('\n');
  } else {
    const resolved = await o.resolveContext(tx, session, plan.input.context);
    const staffId = task.agent_id;
    for (const [index, entry] of sent.entries()) {
      const item = items[index];
      const dispatched = await dispatchTo(o, tx, session, {
        staffId, requestId: plan.request_id, agent: entry.agent, body: item.instructions, actionLevel: item.level,
        resolved, dataLevel: plan.input.data_level ?? undefined,
      });
      item.task_id = dispatched.task.id;
      tasks.push(dispatched.task);
      if (dispatched.cloudStart) cloudStarts.push(dispatched.task.id);
    }
    await sql`update staff_plans set status = 'dispatched', items = ${JSON.stringify(items)}::jsonb, level = ${level},
        summary = ${summary} where tenant_id = ${session.tenantId} and id = ${plan.id}`.execute(tx);
    body = ['我照你的話拆成 ' + String(items.length) + ' 件，交給 ' + names + '。', ...droppedLines(dropped, over)].join('\n');
  }
  await o.staffSay(tx, session, 'staff', body, { request_id: plan.request_id, task_id: task.id });
  await o.auditStaffPlan(tx, session, 'staff_plan.proposed', plan.id, {
    task_id: task.id, proposed_ids: considered, approved_ids: items.map((item) => item.agent_id), level, fallback: false,
  });
  await planNotice(o, tx, session, plan.id);
  if (card) cardTenants(o).add(session.tenantId);
  await o.secretMasked(tx, session, task.id, 'bridge_complete', masked.counts);
  const outcome: StaffOutcome = { routing: 'auto', tasks, replies: [{ body, thread: true }], cloudStarts };
  return { outcome };
};

// ---- The card -------------------------------------------------------------------------------------------------------

/** The owner's plan, not locked. 404 for anyone else's. */
async function ownPlan(tx: DbTransaction, session: DbSession, planId: string) {
  const found = await readPlan(tx, session, planId);
  if (found?.owner_id !== session.userId) throw new ApiError('NOT_FOUND');
  return found;
}

/** The owner's plan, locked: its channel first (lock order), then the row. 404 for anyone else's. */
async function lockOwnPlan(tx: DbTransaction, session: DbSession, planId: string) {
  const channelId = (await ownPlan(tx, session, planId)).input.context.channel_id;
  if (channelId) await lockChannels(tx, session, [channelId]);
  const plan = (await sql<PlanRow & { expired: boolean }>`select *, expires_at <= now() as expired from staff_plans
    where tenant_id = ${session.tenantId} and id = ${planId} and owner_id = ${session.userId} for update`.execute(tx)).rows.at(0);
  if (!plan) throw new ApiError('NOT_FOUND');
  return plan;
}

/**
 * POST /api/staff/plans/:id/confirm. Only a proposed card of the caller, not past its time (409). `level` may lower
 * the card's level, never raise it (400). Every agent is checked again as the owner now (permissions may have
 * changed); the ones left are sent out at min(their level, the confirmed level). Nobody left: the card is cancelled
 * and the route answers 422 NO_TARGET after the commit. An emergency stop since the owner asked refuses it (409) even
 * when that stop could not cancel the card itself: looked for before any lock, and again for the records added since,
 * with the audit lock held, because a stop and a confirmation both end with that lock.
 */
export async function confirmStaffPlan(o: Orchestrator, tx: DbTransaction, session: DbSession, planId: string,
  wanted: ActionLevel | undefined) {
  await ownPlan(tx, session, planId);
  const asked = await stopSinceAsked(tx, session, planId, askedWithinMs);
  if (asked === 'unknown') throw new ApiError('CONFLICT');
  if (asked === 'stopped') throw new ApiError('CONFLICT', staffPlanCancelledText);
  const plan = await lockOwnPlan(tx, session, planId);
  if (plan.status === 'cancelled') throw new ApiError('CONFLICT', staffPlanCancelledText);
  if (plan.status !== 'proposed' || plan.expired || !plan.level || !plan.plan_task_id) throw new ApiError('CONFLICT');
  // Its words were removed with the plan task's output: there is nothing left to send out.
  if ((await readTaskRow(tx, session, plan.plan_task_id))?.output_removed_at) throw new ApiError('CONFLICT');
  if (wanted && above(wanted, plan.level)) throw new ApiError('BAD_REQUEST', '確認的等級不能比卡上的高。');
  const confirmedLevel = wanted ?? plan.level;
  const items = plan.items ?? [];
  // The same as asking for that level now (POST /staff/requests). At the level a request gets by itself nothing waits.
  if (above(confirmedLevel, defaultActionCeiling.staff)) await refuseWhileComputerUse(tx, session);
  const kept: (Checked & { item: PlanItem })[] = [];
  for (const item of items) {
    const checked = await recheck(o, tx, session, plan, item.agent_id, lower(item.level, confirmedLevel), true);
    if (checked) kept.push({ ...checked, item });
  }
  const sent = kept.slice(0, await room(tx, session, plan.request_id));
  if (sent.length === 0) {
    // Lock order: the plan task is final and holds no cards; nothing gets a task.
    await sql`update staff_plans set status = 'cancelled', decided_at = now()
      where tenant_id = ${session.tenantId} and id = ${plan.id}`.execute(tx);
    await o.staffSay(tx, session, 'staff', '你目前不能用這些 Agent，這張確認卡沒有派出。',
      { request_id: plan.request_id, task_id: plan.plan_task_id });
    await o.auditStaffPlan(tx, session, 'staff_plan.cancelled', plan.id, { level: plan.level });
    await planNotice(o, tx, session, plan.id);
    return { sent: false as const };
  }
  await o.lockDependents(tx, session, [], sent.map((entry) => entry.agent.id));
  const resolved = await o.resolveContext(tx, session, plan.input.context);
  const staffId = await o.ownStaffId(tx, session);
  const tasks: TaskRow[] = [];
  const cloudStarts: string[] = [];
  for (const entry of sent) {
    const dispatched = await dispatchTo(o, tx, session, {
      staffId, requestId: plan.request_id, agent: entry.agent, body: entry.item.instructions, actionLevel: entry.level,
      resolved, dataLevel: plan.input.data_level ?? undefined,
    });
    entry.item.task_id = dispatched.task.id;
    entry.item.level = entry.level;
    tasks.push(dispatched.task);
    if (dispatched.cloudStart) cloudStarts.push(dispatched.task.id);
  }
  await o.lockAudit(tx, session);
  if (await stoppedAfter(tx, session, asked.newest)) throw new ApiError('CONFLICT', staffPlanCancelledText);
  await sql`update staff_plans set status = 'confirmed', decided_at = now(), level = ${confirmedLevel},
      items = ${JSON.stringify(sent.map((entry) => entry.item))}::jsonb
    where tenant_id = ${session.tenantId} and id = ${plan.id}`.execute(tx);
  const body = ['已照你確認的等級 ' + confirmedLevel + ' 派出 ' + String(sent.length) + ' 件，交給 '
    + sent.map((entry) => agentIdMention(entry.agent.id)).join('、') + '。',
  ...droppedLines(items.length - kept.length, kept.length - sent.length)].join('\n');
  await o.staffSay(tx, session, 'staff', body, { request_id: plan.request_id, task_id: plan.plan_task_id });
  await o.auditStaffPlan(tx, session, 'staff_plan.confirmed', plan.id, { level: confirmedLevel });
  await planNotice(o, tx, session, plan.id);
  return { sent: true as const, tasks, cloudStarts };
}

/** POST /api/staff/plans/:id/cancel: a proposed card of the caller (409 otherwise, also past its time); nothing sent. */
export async function cancelStaffPlan(o: Orchestrator, tx: DbTransaction, session: DbSession, planId: string) {
  const plan = await lockOwnPlan(tx, session, planId);
  if (plan.status !== 'proposed' || plan.expired || !plan.level) throw new ApiError('CONFLICT');
  await sql`update staff_plans set status = 'cancelled', decided_at = now()
    where tenant_id = ${session.tenantId} and id = ${plan.id}`.execute(tx);
  await o.auditStaffPlan(tx, session, 'staff_plan.cancelled', plan.id, { level: plan.level });
  await planNotice(o, tx, session, plan.id);
}

/**
 * The caller's cards past their time become expired, and the staff assistant says so. Called by sweepStaffPlans
 * and before the plan routes read or decide (as GET /approvals expires approvals), so a card that ran out while no
 * sweep reached its workspace is never shown or taken as open.
 */
export async function expireStaffPlans(o: Orchestrator, tx: DbTransaction, session: DbSession) {
  const due = (await sql<{ id: string }>`select id from staff_plans where tenant_id = ${session.tenantId}
    and owner_id = ${session.userId} and status = 'proposed' and expires_at <= now() order by id`.execute(tx)).rows;
  let expired = 0;
  for (const { id } of due) {
    const plan = (await sql<PlanRow>`select * from staff_plans where tenant_id = ${session.tenantId} and id = ${id}
      and status = 'proposed' and expires_at <= now() for update skip locked`.execute(tx)).rows.at(0);
    if (!plan) continue;
    await sql`update staff_plans set status = 'expired' where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx);
    await o.staffSay(tx, session, 'staff', staffPlanExpiredText, { request_id: plan.request_id, task_id: plan.plan_task_id });
    await planNotice(o, tx, session, id);
    expired += 1;
  }
  return expired;
}

/**
 * The caller's planning plans whose task has ended without an answer (cancelled, emergency stop) become cancelled, as
 * sweepStaffPlans does: nothing sent, said or counted. A workspace with no other open Bridge work is not in the
 * sweep's list, so the plan routes call this before they read. A plan another transaction holds is being ended there.
 */
export async function endStoppedPlans(tx: DbTransaction, session: DbSession) {
  await sql`update staff_plans set status = 'cancelled' where tenant_id = ${session.tenantId} and id in (
    select p.id from staff_plans p join agent_tasks t on t.tenant_id = p.tenant_id and t.id = p.plan_task_id
    where p.tenant_id = ${session.tenantId} and p.owner_id = ${session.userId} and p.status = 'planning'
      and t.status = any(${[...finalTaskStatuses]}::text[])
    order by p.id for update of p skip locked)`.execute(tx);
}

/**
 * The workspaces where this server made a card (the Bridge sweep's list, br_bridge_sweep_tenants, has only those with
 * open Bridge work). After a restart a card is still expired by the plan routes (expireStaffPlans).
 */
const cardTenantSets = new WeakMap<Orchestrator, Set<string>>();
export function cardTenants(o: Orchestrator) {
  let found = cardTenantSets.get(o);
  if (!found) {
    found = new Set();
    cardTenantSets.set(o, found);
  }
  return found;
}

// ---- Reading -----------------------------------------------------------------------------------------------------------

async function readPlan(tx: DbTransaction, session: DbSession, planId: string) {
  return (await sql<PlanRow>`select * from staff_plans where tenant_id = ${session.tenantId} and id = ${planId}`
    .execute(tx)).rows.at(0);
}

const iso = (value: Date | string) => new Date(value).toISOString();

/** The record before masking (never candidate_ids or input). */
function toStaffPlan(row: PlanRow): StaffPlanRecord {
  const items = row.items ?? [];
  return staffPlanRecord.parse({
    id: row.id, request_id: row.request_id, status: row.status,
    items: items.map((item) => ({ agent_id: item.agent_id, instructions: item.instructions, level: item.level })),
    level: row.level, summary: row.summary, fallback_reason: row.fallback_reason, created_at: iso(row.created_at),
    expires_at: iso(row.expires_at), decided_at: row.decided_at ? iso(row.decided_at) : null,
    task_ids: items.flatMap((item) => item.task_id ? [item.task_id] : []),
  });
}

/**
 * Read again with the owner's permissions now. An Agent they can no longer use is hidden (agt_hidden, its instructions
 * too); the Agents the texts name that they cannot use read 「@Agent」.
 */
export async function maskStaffPlans(tx: DbTransaction, session: DbSession, access: AgentAccess, plans: StaffPlanRecord[]) {
  const refs = agentRefs(plans.flatMap((plan) => [plan.summary ?? '', ...plan.items.map((item) => item.instructions)]));
  for (const plan of plans) for (const item of plan.items) refs.ids.add(item.agent_id);
  const visible = await access.visibleIds(tx, session, [...refs.ids]);
  const hiddenNames = await access.hiddenNames(tx, session, refs, visible);
  return plans.map((plan): StaffPlanRecord => ({
    ...plan,
    summary: plan.summary === null ? null : redactAgents(plan.summary, visible, hiddenNames),
    items: plan.items.map((item) => visible.has(item.agent_id)
      ? { ...item, instructions: redactAgents(item.instructions, visible, hiddenNames) }
      : { agent_id: hiddenAgentId, instructions: hiddenTaskInstructions, level: item.level, hidden: true }),
  }));
}

/** One plan of the caller as they may see it now, or undefined (another person's, another workspace's: RLS). */
export async function readStaffPlanRecord(tx: DbTransaction, session: DbSession, access: AgentAccess, planId: string) {
  const row = await readPlan(tx, session, planId);
  if (row?.owner_id !== session.userId) return undefined;
  return (await maskStaffPlans(tx, session, access, [toStaffPlan(row)])).at(0);
}

/** GET /api/staff/plans: the caller's own, newest first. */
export async function listStaffPlans(tx: DbTransaction, session: DbSession, access: AgentAccess,
  query: { status?: 'proposed' | undefined; since?: string | undefined; limit: number }) {
  const rows = (await sql<PlanRow>`select * from staff_plans where tenant_id = ${session.tenantId}
      and owner_id = ${session.userId}
      ${query.status ? sql`and status = ${query.status} and expires_at > now()` : sql``}
      ${query.since ? sql`and created_at >= ${query.since}::timestamptz` : sql``}
    order by created_at desc, id desc limit ${query.limit}`.execute(tx)).rows;
  return maskStaffPlans(tx, session, access, rows.map(toStaffPlan));
}

/** staff_plan.updated to the owner only (realtime.ts reads it back under their row security). */
async function planNotice(o: Orchestrator, tx: DbTransaction, session: DbSession, planId: string) {
  await o.notice(tx, session, 'staff_plan.updated', planId, session.userId);
}

