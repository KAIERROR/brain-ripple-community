import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import { paymentAction, takeoverCard, takeoverReasonText } from '@brain-ripple/contracts/takeover-payment';
import type {
  PaymentRequest, TakeoverCard, paymentRefusal, paymentVerifyRequest, takeoverRequestEvent, takeoverResolve,
} from '@brain-ripple/contracts/takeover-payment';
import type { z } from 'zod';
import type { AgentAccess } from './agents.ts';
import { attended } from './attended.ts';
import type { Audit } from './audit-port.ts';
import { requireDesktopProof } from './computer-use.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { ApiError } from './http.ts';
import { readTaskRow } from './orchestration.ts';
import type { ActionChecks, Orchestrator, TaskRow } from './orchestration.ts';
import { takeoverWaiting } from './takeover-waiting.ts';
import { maskAgentCards } from './task-timeline.ts';

const isFinal = (status: string) => (finalTaskStatuses as readonly string[]).includes(status);

export interface TakeoverRow {
  id: string; task_id: string; agent_id: string; origin_user_id: string; requested_by_bridge: string;
  reason: TakeoverCard['reason']; site_origin: string; note: string; state: TakeoverCard['state'];
  created_at: Date; expires_at: Date; resolved_at: Date | null; reopened_at: Date | null; agent_name?: string;
}

const toTakeover = (row: TakeoverRow): TakeoverCard => takeoverCard.parse({
  id: row.id, task_id: row.task_id, agent_name: row.agent_name ?? '', reason: row.reason, site_origin: row.site_origin,
  note: row.note, state: row.state, created_at: row.created_at.toISOString(), expires_at: row.expires_at.toISOString(),
  resolved_at: row.resolved_at?.toISOString() ?? null, reopened_at: row.reopened_at?.toISOString() ?? null,
});

const noteMax = 500; // the contract's (takeover card note)
/** Every card a person gets is made here, in the words that person may read; the Agent's name stays. */
export const toTakeovers = async (tx: DbTransaction, session: DbSession, access: AgentAccess, rows: TakeoverRow[]) =>
  (await maskAgentCards(tx, session, access, rows, (row, hide) => ({ ...row, note: hide(row.note, noteMax) }))).map(toTakeover);

async function readableTakeover(tx: DbTransaction, session: DbSession, access: AgentAccess, row: TakeoverRow) {
  const card = (await toTakeovers(tx, session, access, [row])).at(0);
  if (!card) throw new Error('Takeover card is not readable');
  return card;
}

/** The caller's own cards (RLS: origin_user_id = br_user()), with the Agent's name. */
export async function readTakeovers(tx: DbTransaction, session: DbSession, id?: string) {
  return (await sql<TakeoverRow>`select k.*, coalesce(a.name, '') as agent_name from takeovers k
      left join agents a on a.tenant_id = k.tenant_id and a.id = k.agent_id
    where k.tenant_id = ${session.tenantId} and k.origin_user_id = ${session.userId}
      ${id === undefined ? sql`` : sql`and k.id = ${id}`}
    order by k.created_at desc, k.id limit 50`.execute(tx)).rows;
}

export async function expireTakeovers(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession) {
  const due = (await sql<{ id: string; task_id: string }>`select id, task_id from takeovers
    where tenant_id = ${session.tenantId} and origin_user_id = ${session.userId} and state = 'waiting'
      and expires_at <= clock_timestamp() order by task_id, id`.execute(tx)).rows;
  if (due.length === 0) return;
  await o.lockDependents(tx, session, await o.lockTasks(tx, session, due.map((card) => card.task_id)));
  for (const card of due) await voidTakeover(o, audit, tx, session, card.id, card.task_id);
}

export async function expireTaskTakeovers(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession,
  taskId: string) {
  const due = (await sql<{ id: string }>`select id from takeovers where tenant_id = ${session.tenantId}
    and task_id = ${taskId} and state = 'waiting' and expires_at <= clock_timestamp() order by id`.execute(tx)).rows;
  if (due.length === 0) return false;
  await o.lockDependents(tx, session, [taskId]);
  let voided = false;
  for (const card of due) voided = await voidTakeover(o, audit, tx, session, card.id, taskId) || voided;
  return voided;
}

async function voidTakeover(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession, id: string,
  taskId: string) {
  const expired = (await sql`update takeovers set state = 'expired' where tenant_id = ${session.tenantId}
    and id = ${id} and state = 'waiting' and expires_at <= clock_timestamp() returning id`.execute(tx)).rows.length;
  if (expired !== 1) return false;
  const task = await readTaskRow(tx, session, taskId);
  const held = task?.status === 'running';
  if (task && held) await o.setStatus(tx, session, task, 'on_hold');
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'takeover.decided', objectId: id,
    metadata: { task_id: taskId, outcome: 'expired' },
  });
  if (task && held) {
    await o.staffSay(tx, session, 'staff', '「請你接手」超過 15 分鐘沒有回應，已作廢。工作「' + task.handoff.task.title
      + '」先暫停，進度留著；你回來後可以在卡片上按「重新開始」。', { task_id: task.id, request_id: task.request_id, ...o.dmOf(task) });
  }
  return true;
}

/** takeover_request of the claiming Bridge's running task (the caller checked: not unattended, running; it holds
 *  lockTakeovers 'open'). */
export async function requestTakeover(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession, task: TaskRow,
  event: z.infer<typeof takeoverRequestEvent>, bridgeId: string) {
  const id = 'tko_' + randomUUID();
  // One waiting card per task (takeovers_one_waiting): a second request while one waits is refused.
  const made = (await sql`insert into takeovers (id, tenant_id, task_id, agent_id, origin_user_id, requested_by_bridge,
      reason, site_origin, note, expires_at)
    values (${id}, ${session.tenantId}, ${task.id}, ${task.agent_id}, ${session.userId}, ${bridgeId}, ${event.reason},
      ${event.site_origin}, ${event.note}, clock_timestamp())
    on conflict (tenant_id, task_id) where state = 'waiting' do nothing returning id`.execute(tx)).rows.length;
  if (made !== 1) return { outcome: 'denied' as const };
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'takeover.requested', objectId: id,
    metadata: { task_id: task.id, reason: event.reason, site_origin: event.site_origin },
  });
  await o.staffSay(tx, session, 'staff', o.agentToken(task.agent_id) + ' 請你接手：' + takeoverReasonText[event.reason]
    + '（' + event.site_origin + '）。完成後按「完成了，繼續」。', { task_id: task.id, request_id: task.request_id, ...o.dmOf(task) });
  return { outcome: 'pending' as const, takeover_id: id };
}

export async function resolveTakeover(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession, id: string,
  { result, desktop_proof: proof }: z.infer<typeof takeoverResolve>) {
  const card = (await readTakeovers(tx, session, id)).at(0);
  if (!card) throw new ApiError('NOT_FOUND');
  const task = await readTaskRow(tx, session, card.task_id, true);
  if (!task || isFinal(task.status)) throw new ApiError('CONFLICT');
  const to = result === 'done' ? 'done' : 'cancelled';
  if (result === 'done') {
    // Answered or past its time: 409 whatever the proof says. Only under the task's lock, which every answer takes.
    const open = (await sql`select 1 from takeovers where tenant_id = ${session.tenantId} and id = ${id}
      and state = 'waiting' and expires_at > clock_timestamp()`.execute(tx)).rows.length === 1;
    if (!open) throw new ApiError('CONFLICT');
    await requireDesktopProof(tx, session, { kind: 'takeover', id, answer: 'done', issuedAt: card.created_at }, proof);
  }
  // The database refuses an answer at or after expires_at (br_takeover_guard); asked here first for a clean 409.
  const changed = (await sql`update takeovers set state = ${to} where tenant_id = ${session.tenantId} and id = ${id}
    and state = 'waiting' and expires_at > clock_timestamp() returning id`.execute(tx)).rows.length;
  if (changed !== 1) throw new ApiError('CONFLICT');
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'takeover.decided', objectId: id,
    metadata: { task_id: card.task_id, outcome: to },
  });
  return readableTakeover(tx, session, o.access, { ...card, ...(await readTakeovers(tx, session, id))[0] });
}

/** An expired card's task, waiting for its owner (on_hold), is queued again, once per card. */
export async function reopenTakeover(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession, id: string) {
  const card = (await readTakeovers(tx, session, id)).at(0);
  if (!card) throw new ApiError('NOT_FOUND');
  const task = await readTaskRow(tx, session, card.task_id, true);
  await o.lockDependents(tx, session, [card.task_id]);
  if (card.state !== 'expired' || card.reopened_at !== null || task?.status !== 'on_hold'
    // A kept payment or A3 draft on the same task is resubmitted from its own card, not from here.
    || (await sql`select 1 from approvals where tenant_id = ${session.tenantId} and task_id = ${task.id}
      and status = 'kept'`.execute(tx)).rows.length > 0) {
    throw new ApiError('CONFLICT');
  }
  const reopened = (await sql`update takeovers set reopened_at = clock_timestamp() where tenant_id = ${session.tenantId}
    and id = ${id} and state = 'expired' and reopened_at is null returning id`.execute(tx)).rows.length;
  if (reopened !== 1) throw new ApiError('CONFLICT');
  const to = await o.resumeStatus(tx, session);
  await o.setStatus(tx, session, task, to, { claimed_by_bridge: null });
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'takeover.reopened', objectId: id,
    metadata: { task_id: task.id, to },
  });
  return readableTakeover(tx, session, o.access, (await readTakeovers(tx, session, id))[0] ?? card);
}

/** The claiming Bridge's view of its card: only the state. */
export async function bridgeTakeover(tx: DbTransaction, session: DbSession, bridgeId: string, id: string) {
  const row = (await sql<{ id: string; state: TakeoverCard['state']; status: string; claimed_by_bridge: string | null }>`
    select k.id, case when k.state = 'waiting' and k.expires_at <= clock_timestamp() then 'expired' else k.state end as state,
      t.status, t.claimed_by_bridge from takeovers k
      join agent_tasks t on t.tenant_id = k.tenant_id and t.id = k.task_id
    where k.tenant_id = ${session.tenantId} and k.id = ${id} and k.requested_by_bridge = ${bridgeId}`.execute(tx)).rows.at(0);
  // /complete lets go of the claim: the Bridge that asked still reads that its own card's task ended.
  const letGo = row?.claimed_by_bridge === null && isFinal(row.status);
  if (!row || (row.claimed_by_bridge !== bridgeId && !letGo)) throw new ApiError('NOT_FOUND');
  return { id: row.id, state: isFinal(row.status) ? 'cancelled' as const : row.state };
}

/** payment_request: a new A3 card bound to the page's origins, total and currency (payment_bindings). */
export async function bindPayment(audit: Audit, tx: DbTransaction, session: DbSession, task: TaskRow, approvalId: string,
  request: PaymentRequest) {
  await sql`insert into payment_bindings (tenant_id, approval_id, task_id, origin_user_id, merchant_origin, payment_origins,
      currency, total)
    values (${session.tenantId}, ${approvalId}, ${task.id}, ${session.userId}, ${request.merchant_origin},
      ${request.payment_origins}::text[], ${request.currency}, ${request.total})`.execute(tx);
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'payment.requested', objectId: approvalId,
    metadata: { task_id: task.id, merchant_origin: request.merchant_origin, currency: request.currency, total: request.total },
  });
}

type Refusal = z.infer<typeof paymentRefusal>;

interface PaymentChecks { stamp: string; approver: ActionChecks['approver'] }

export async function paymentChecks(o: Orchestrator, tx: DbTransaction, session: DbSession, bridgeId: string,
  approvalId: string): Promise<PaymentChecks | null> {
  const taskId = (await sql<{ task_id: string }>`select task_id from approvals where tenant_id = ${session.tenantId}
    and id = ${approvalId} and action = ${paymentAction}`.execute(tx)).rows.at(0)?.task_id;
  const task = taskId === undefined ? undefined : await readTaskRow(tx, session, taskId);
  if (task?.claimed_by_bridge !== bridgeId) return null;
  const stamp = await o.authzStamp(tx, session);
  return { stamp, approver: (await o.actionChecks(tx, session, task, { level: 'A3', approval_id: approvalId })).approver };
}

export async function verifyPayment(o: Orchestrator, audit: Audit, tx: DbTransaction, session: DbSession, bridgeId: string,
  input: z.infer<typeof paymentVerifyRequest>, checked: PaymentChecks | null): Promise<{ ok: true } | { ok: false; reason: Refusal }> {
  const taskId = (await sql<{ task_id: string }>`select task_id from approvals where tenant_id = ${session.tenantId}
    and id = ${input.approval_id} and action = ${paymentAction}`.execute(tx)).rows.at(0)?.task_id;
  const task = taskId === undefined ? undefined : await readTaskRow(tx, session, taskId, true);
  const card = (await sql<{
    id: string; task_id: string; status: string; consumed_at: Date | null; live: boolean; requested_by_bridge: string | null;
    decided_by: string | null; merchant_origin: string | null; payment_origins: string[] | null; currency: string | null; total: string | null;
  }>`select a.id, a.task_id, a.status, a.consumed_at, a.expires_at > clock_timestamp() as live, a.requested_by_bridge, a.decided_by,
      b.merchant_origin, b.payment_origins, b.currency, b.total
    from approvals a left join payment_bindings b on b.tenant_id = a.tenant_id and b.approval_id = a.id
    where a.tenant_id = ${session.tenantId} and a.id = ${input.approval_id} and a.task_id = ${taskId ?? ''}
      and a.action = ${paymentAction} for update of a`.execute(tx)).rows.at(0);
  // Only the claiming Bridge of the card's task asks about it; anything else is the same 404 as a missing card.
  if (!card || task?.id !== card.task_id || task.claimed_by_bridge !== bridgeId) throw new ApiError('NOT_FOUND');
  if (card.consumed_at !== null) return { ok: false, reason: 'used' };
  if (!await attended(tx, session, task)) return { ok: false, reason: 'unattended' };
  if (card.status !== 'approved' || card.merchant_origin === null || card.requested_by_bridge !== bridgeId
    || task.status !== 'running') {
    return { ok: false, reason: 'not_approved' };
  }
  if (!card.live) return { ok: false, reason: 'expired' };
  if (await takeoverWaiting(tx, session, task.id)) return { ok: false, reason: 'takeover_waiting' };
  if (checked) await o.sameAuthz(tx, session, checked.stamp);
  if (checked?.approver?.approvalId !== card.id || checked.approver.decidedBy !== card.decided_by || !checked.approver.still) {
    return { ok: false, reason: 'not_approved' };
  }
  const frames = [card.merchant_origin, ...(card.payment_origins ?? [])];
  const mismatch: Refusal | null = input.top_origin !== card.merchant_origin || !frames.includes(input.frame_origin)
    ? 'origin_mismatch'
    : input.currency !== card.currency || (input.total !== null && String(input.total) !== card.total)
      // The final click needs the page's total; filling the card may happen before the page shows one.
      || (input.step === 'submit' && input.total === null) ? 'total_mismatch' : null;
  const use = mismatch !== null || input.step === 'submit';
  if (use) {
    const used = (await sql`update approvals set consumed_at = clock_timestamp() where tenant_id = ${session.tenantId}
      and id = ${card.id} and consumed_at is null and (${mismatch !== null}::boolean or expires_at > clock_timestamp())
      returning id`.execute(tx)).rows.length;
    if (used !== 1) return { ok: false, reason: 'expired' };
  }
  if (mismatch !== null) {
    await audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'payment.voided', objectId: card.id,
      metadata: { task_id: card.task_id, reason: mismatch, top_origin: input.top_origin, frame_origin: input.frame_origin },
    });
    await o.staffSay(tx, session, 'staff', '付款頁面和你核准的不一樣（' + (mismatch === 'origin_mismatch' ? '網址' : '金額')
      + '），這次核准已作廢，沒有付款。要付的話會再問你一次。', { task_id: task.id, approval_id: card.id, request_id: task.request_id });
    return { ok: false, reason: mismatch };
  }
  await audit.record(tx, input.step === 'submit'
    ? {
      tenantId: session.tenantId, actorId: session.userId, action: 'payment.submitted', objectId: card.id,
      metadata: { task_id: card.task_id, merchant_origin: card.merchant_origin, currency: input.currency, total: Number(card.total) },
    }
    : {
      tenantId: session.tenantId, actorId: session.userId, action: 'payment.card_fill_allowed', objectId: card.id,
      metadata: { task_id: card.task_id, frame_origin: input.frame_origin },
    });
  return { ok: true };
}

