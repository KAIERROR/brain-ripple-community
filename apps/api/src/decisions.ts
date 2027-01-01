import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  agentApiPaths, decisionCardAnswer, decisionCardList, decisionCardRecord, decisionCardRelease, decisionCardReleaseRefusal,
  decisionCardReleaseResult, decisionCardRequest, decisionCardStatus,
} from '@brain-ripple/contracts/a2a';
import type { DecisionCard } from '@brain-ripple/contracts/a2a';
import { decisionApiPaths, decisionDetail, decisionListQuery, decisionViewPage } from '@brain-ripple/contracts/decisions';
import type { DecisionView } from '@brain-ripple/contracts/decisions';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import type { z } from 'zod';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { A2aSpeechReviewReason } from './a2a-locked.ts';
import type { AgentAccess } from './agents.ts';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { requireDesktopProof } from './computer-use.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { localChannelRefusal } from './local-scope.ts';
import { agentIdFormat, asData, lockTaskChannels, readTaskRow } from './orchestration.ts';
import type { Orchestrator, TaskRow } from './orchestration.ts';
import type { RateLimiter } from './rate-limit.ts';
import { maskAgentCards } from './task-timeline.ts';
import { readableLevels } from './work-claims.ts';

const iso = (value: Date | string) => new Date(value).toISOString();

const speechCategory: Record<A2aSpeechReviewReason, string> = {
  account: '帳號或驗證碼', money: '金額', permission: '權限', commitment: '承諾',
  people_and_legal: '人事或法務', unclassified: '未分類內容',
};
export const heldReplyOptions = [
  { id: 'approve', label: '核准（可改字）' },
  { id: 'discard', label: '放棄這則回覆' },
] as const;
/**
 * A held question's card. 核准 goes through release only; a held line that asks nobody has no 核准, only 改寫／放棄. A task's
 * second card has no 改寫: the one more text it gave is this one.
 */
export const heldQuestionOptions = [
  { id: 'approve', label: '核准送出（可改字）' },
  { id: 'revise', label: '請 Agent 改寫' },
  { id: 'discard', label: '放棄這則發言' },
] as const;

type Outcome = 'answered' | 'timeout_recommended' | 'timeout_cancel';
interface CardRow {
  id: string; task_id: string; agent_id: string; origin_user_id: string; question: string;
  options: DecisionCard['options']; recommended: DecisionCard['recommended']; risk: string;
  speech_draft: string | null; held_message_id: string | null; ask_agent_ids: string[] | null;
  on_timeout: DecisionCard['on_timeout']; status: DecisionCard['status']; answer: DecisionCard['answer'];
  outcome: Outcome | null; answered_at: Date | null; due_at: Date; created_at: Date; requested_by_bridge: string | null;
  /** Read with the card (cardColumns): the task's own limited_touched mark. */
  task_limited?: boolean;
}
/**
 * A card's columns and its task's limited_touched, read from the task row under the reader's RLS (the asker reads their
 * own task; a task they cannot read counts as not marked). Never from the Bridge or from a row held in memory.
 */
const cardColumns = sql`d.*, coalesce((select t.limited_touched from agent_tasks t
  where t.tenant_id = d.tenant_id and t.id = d.task_id), false) as task_limited`;
const toCard = (row: CardRow): DecisionCard => decisionCardRecord.parse({
  id: row.id, task_id: row.task_id, agent_id: row.agent_id, origin_user_id: row.origin_user_id, question: row.question,
  options: row.options, recommended: row.recommended, risk: row.risk,
  ...(row.speech_draft !== null && { speech_draft: row.speech_draft }),
  ...(row.held_message_id !== null && { held_message_id: row.held_message_id }),
  ...(row.ask_agent_ids !== null && { ask_agent_ids: row.ask_agent_ids }),
  // An Agent's own words (a held line, question or reply) on work that read what only some people may read.
  ...(row.speech_draft !== null && row.task_limited === true && { limited_notice: true }),
  on_timeout: row.on_timeout, status: row.status,
  answer: row.answer, answered_at: row.answered_at ? iso(row.answered_at) : null, due_at: iso(row.due_at),
  created_at: iso(row.created_at),
});

const optionLabelMax = 120; // the contract's (decision card option label)
const optionDetailMax = 1000; // the contract's (decision card option detail)
/**
 * Every card a person gets is made here, in the words that person may read. The speech draft, the option ids and the
 * person's own note stay as they are; so do the words for the Agent (chosenWords).
 */
const toCards = (tx: DbTransaction, session: DbSession, access: AgentAccess, rows: CardRow[]) =>
  maskAgentCards(tx, session, access, rows.map(toCard), (card, hide) => ({
    ...card, question: hide(card.question), risk: hide(card.risk),
    options: card.options.map((option) =>
      ({ ...option, label: hide(option.label, optionLabelMax), detail: hide(option.detail, optionDetailMax) })),
    recommended: card.recommended && { ...card.recommended, reason: hide(card.recommended.reason) },
  }));

/** Read back under the reader's RLS: only the original asker gets a card (realtime uses this too). */
export async function readDecisionCard(tx: DbTransaction, session: DbSession, access: AgentAccess, id: string) {
  const rows = (await sql<CardRow>`select ${cardColumns} from decision_cards d
    where d.tenant_id = ${session.tenantId} and d.id = ${id}`.execute(tx)).rows;
  return (await toCards(tx, session, access, rows)).at(0) ?? null;
}

/** The option the card ended with (answer or the recommended one), as words for the agent. */
const chosenWords = (row: CardRow) => {
  const optionId = row.outcome === 'answered' ? row.answer?.option_id : row.recommended?.option_id;
  const option = row.options.find((entry) => entry.id === optionId);
  const label = option ? option.label + '（' + option.id + '）' : optionId ?? '';
  if (row.outcome === 'timeout_recommended') return '決定卡「' + row.question + '」逾時，照建議選項：' + label + '。';
  return '提問人在決定卡「' + row.question + '」選了：' + label + '。' + (row.answer?.note ? '附註：' + row.answer.note : '');
};

export class DecisionCards {
  private readonly o: Orchestrator;
  private readonly audit: Audit;

  constructor(orchestrator: Orchestrator, audit: Audit) {
    this.o = orchestrator;
    this.audit = audit;
  }

  /** bridge.ts decision_request from the Bridge running the task. 'pending' creates the card; 'denied' otherwise. */
  async request(tx: DbTransaction, session: DbSession, task: TaskRow, event: Extract<BridgeEvent, { type: 'decision_request' }>) {
    const deny = { outcome: 'denied' as const };
    if (!task.claimed_by_bridge || task.origin_user_id !== session.userId) return deny;
    const parsed = decisionCardRequest.safeParse({
      question: event.question, options: event.options, recommended: event.recommended, risk: event.risk,
      due_in_minutes: event.due_in_minutes, on_timeout: event.on_timeout,
    });
    if (!parsed.success) return deny;
    return this.open(tx, session, task, parsed.data, null);
  }

  /**
   * A held draft stays in the owner's inbox, outside the task's channel and its staff history. askAgentIds, the
   * Agents the held question asks (none: a held line), are kept on the card for its release; a question whose ids are
   * all malformed asks nobody and opens no card. The text after a 改寫 gets no 改寫 again; one that asks nobody would have
   * 放棄 left alone, so it is refused here with no card and no sentence in the channel (already_asked).
   */
  async requestA2aSpeechReview(tx: DbTransaction, session: DbSession, task: TaskRow, draft: string,
    reason: A2aSpeechReviewReason, askAgentIds: readonly string[] = []):
    Promise<{ outcome: 'pending' } | { outcome: 'denied'; reason?: 'already_asked' }> {
    const deny = { outcome: 'denied' as const };
    if (!task.claimed_by_bridge || task.tenant_id !== session.tenantId || task.origin_user_id !== session.userId
      || task.handoff.entry?.kind !== 'channel' || !draft.trim() || draft.length > 4000 || draft.includes('\0')) return deny;
    const channelId = task.handoff.entry.channel_id;
    // The speech check's refusals have no record of their own: ids and the reason only, nothing of the draft.
    const record = (why: 'permission' | 'already_asked') => this.audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'a2a.dispatched', objectId: task.id,
      metadata: {
        asker_id: session.userId, task_id: task.id, channel_id: channelId, agent_id: null, owner_id: null,
        decision: 'refused', reason: why, ceiling: null, message_id: null, reply_task_id: null,
      },
    });
    const speaker = (await sql<{ owned: boolean; revised: boolean }>`select exists (select from agents a
        where a.tenant_id = ${session.tenantId} and a.id = ${task.agent_id} and a.owner_id = ${session.userId}) as owned,
      exists (select from decision_cards c where c.tenant_id = ${session.tenantId} and c.task_id = ${task.id}
        and c.speech_draft is not null and c.held_message_id is null and c.status <> 'pending') as revised`
      .execute(tx)).rows.at(0);
    // The existing card belongs to the asker. The different-owner flow needs a dedicated owner's inbox.
    if (!speaker?.owned) {
      await record('permission');
      return deny;
    }
    const asked = [...new Set(askAgentIds)].filter((id) => agentIdFormat.test(id));
    if (askAgentIds.length > 0 && asked.length === 0) return deny;
    if (speaker.revised && asked.length === 0) {
      await record('already_asked');
      return { ...deny, reason: 'already_asked' };
    }
    const card = decisionCardRequest.parse({
      question: '這則 Agent 草稿涉及' + speechCategory[reason] + '，你希望怎麼處理？',
      options: heldQuestionOptions.filter(({ id }) => (id !== 'approve' || asked.length > 0)
        && (id !== 'revise' || !speaker.revised)),
    });
    return this.open(tx, session, task, card, draft, null, asked.length > 0 ? asked : null);
  }

  async requestA2aReplyReview(tx: DbTransaction, session: DbSession, task: TaskRow, draft: string,
    reason: A2aSpeechReviewReason, heldMessageId: string) {
    const deny = { outcome: 'denied' as const };
    if (!task.claimed_by_bridge || task.tenant_id !== session.tenantId || task.origin_user_id !== session.userId
      || task.origin !== 'a2a' || task.handoff.entry?.kind !== 'channel' || !draft.trim() || draft.length > 4000
      || draft.includes('\0')) return deny;
    const card = decisionCardRequest.parse({
      question: '這則 Agent 回覆涉及' + speechCategory[reason] + '，頻道裡先顯示固定句。你要核准（可以改字）還是放棄？',
      options: heldReplyOptions,
    });
    return this.open(tx, session, task, card, draft, heldMessageId);
  }

  private async open(tx: DbTransaction, session: DbSession, task: TaskRow,
    card: z.output<typeof decisionCardRequest>, speechDraft: string | null, heldMessageId: string | null = null,
    askAgentIds: string[] | null = null) {
    const deny = { outcome: 'denied' as const };
    // A retry matches the same Bridge, question and held draft. A standard card cannot stand in for a speech card.
    const open = (await sql<Pick<CardRow, 'question' | 'requested_by_bridge' | 'speech_draft' | 'held_message_id' | 'ask_agent_ids'>>`
      select question, requested_by_bridge, speech_draft, held_message_id, ask_agent_ids from decision_cards
      where tenant_id = ${session.tenantId} and task_id = ${task.id} and status = 'pending'`.execute(tx)).rows.at(0);
    if (open) {
      return open.question === card.question && open.speech_draft === speechDraft && open.held_message_id === heldMessageId
        && JSON.stringify(open.ask_agent_ids) === JSON.stringify(askAgentIds)
        && open.requested_by_bridge === task.claimed_by_bridge && task.status === 'awaiting_decision'
        ? { outcome: 'pending' as const } : deny;
    }
    if (task.status !== 'running') return deny;
    const id = 'dcc_' + randomUUID();
    await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, recommended,
        risk, speech_draft, held_message_id, ask_agent_ids, on_timeout, due_at, requested_by_bridge)
      values (${id}, ${session.tenantId}, ${task.id}, ${task.agent_id}, ${session.userId}, ${card.question},
        ${JSON.stringify(card.options)}::jsonb, ${card.recommended ? JSON.stringify(card.recommended) : null}::jsonb,
        ${card.risk}, ${speechDraft}, ${heldMessageId}, ${askAgentIds}::text[], ${card.on_timeout}, now() + make_interval(mins => ${card.due_in_minutes}), ${task.claimed_by_bridge})`
      .execute(tx);
    await this.audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'decision_card.requested', objectId: id,
      metadata: { task_id: task.id, options: card.options.length, on_timeout: card.on_timeout, due_in_minutes: card.due_in_minutes },
    });
    await this.o.setStatus(tx, session, task, 'awaiting_decision');
    const dmAgent = task.handoff.entry?.kind === 'agent_dm' ? task.handoff.entry.agent_id : undefined;
    await this.o.staffSay(tx, session, 'staff', '這件工作需要你做個決定：' + card.question + '\n請在決定卡上選擇。',
      { task_id: task.id, request_id: task.request_id, ...(dmAgent && { agent_id: dmAgent }) });
    await this.o.notice(tx, session, 'decision_card.requested', id);
    return { outcome: 'pending' as const };
  }

  /** The asker picks an option. Anyone else (or an unknown card) → 404; already ended → 409; unknown option → 400. */
  async answer(tx: DbTransaction, session: DbSession, id: string, input: z.output<typeof decisionCardAnswer>) {
    const taskId = (await sql<{ task_id: string }>`select task_id from decision_cards where tenant_id = ${session.tenantId}
      and id = ${id} and origin_user_id = ${session.userId}`.execute(tx)).rows.at(0)?.task_id;
    if (!taskId) throw new ApiError('NOT_FOUND');
    const task = await readTaskRow(tx, session, taskId, true);
    await this.o.lockDependents(tx, session, [taskId]);
    const row = (await sql<CardRow & { due: boolean }>`select *, due_at <= now() as due from decision_cards
      where tenant_id = ${session.tenantId} and id = ${id} and origin_user_id = ${session.userId} for update`.execute(tx)).rows.at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    // Past due since the route's expiry ran: ended by the next expiry, not answered now.
    if (row.status !== 'pending' || row.due) throw new ApiError('CONFLICT');
    if (!row.options.some((option) => option.id === input.option_id)) throw new ApiError('BAD_REQUEST');
    // a held reply is approved only with its text, through release.
    if (row.held_message_id !== null && input.option_id === 'approve') throw new ApiError('BAD_REQUEST');
    // A held question too. (Any other card's own option may be called approve.)
    if (row.ask_agent_ids !== null && input.option_id === 'approve') throw new ApiError('BAD_REQUEST');
    if (task?.status !== 'awaiting_decision') throw new ApiError('CONFLICT');
    await requireDesktopProof(tx, session, { kind: 'decision', id, answer: input.option_id, issuedAt: row.created_at }, input.desktop_proof);
    await sql`update decision_cards set status = 'answered', outcome = 'answered', answered_at = now(),
        answer = ${JSON.stringify({ option_id: input.option_id, note: input.note })}::jsonb
      where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx);
    await this.ended(tx, session, row, 'answered');
    const dmAgent = task.handoff.entry?.kind === 'agent_dm' ? task.handoff.entry.agent_id : undefined;
    const label = row.options.find((option) => option.id === input.option_id)?.label ?? input.option_id;
    await this.o.staffSay(tx, session, 'user', '決定：' + label + (input.note ? '\n' + input.note : ''),
      { task_id: task.id, request_id: task.request_id, ...(dmAgent && { agent_id: dmAgent }) });
    await this.resume(tx, session, task);
    const card = await readDecisionCard(tx, session, this.o.access, id);
    if (!card) throw new Error('Answered decision card is not readable');
    return card;
  }

  /**
   * 核准（可改字） on a held reply's or a held question's card. A question's text is a new Agent message to the Agents the
   * card holds and no others, each checked again now; the fixed sentence stays. The company Agents' permission is asked
   * before any lock and compared again after them. Not while a run of the owner may use Computer Use (400), not in an
   * archived channel (409), not with a key in the text, as held or as edited (400 KEY_IN_TEXT), and not for work that
   * used files on their computer (refused: permission). The card stays.
   */
  async release(tx: DbTransaction, session: DbSession, id: string, body: string) {
    const found = (await sql<{ task_id: string; ask_agent_ids: string[] | null }>`select task_id, ask_agent_ids
      from decision_cards where tenant_id = ${session.tenantId} and id = ${id} and origin_user_id = ${session.userId}`
      .execute(tx)).rows.at(0);
    if (!found) throw new ApiError('NOT_FOUND');
    const taskId = found.task_id;
    const stamp = found.ask_agent_ids ? await this.o.authzStamp(tx, session) : null;
    const companyAllowed = await this.o.a2aCompanyAllowed(tx, session, found.ask_agent_ids ?? []);
    const task = await readTaskRow(tx, session, taskId, true);
    // Lock order: a question is a new message in the task's channel (a held reply's definer takes its own).
    if (found.ask_agent_ids) await lockTaskChannels(tx, session, [taskId]);
    await this.o.lockDependents(tx, session, [taskId]);
    if (stamp) await this.o.sameAuthz(tx, session, stamp);
    const row = (await sql<CardRow & { due: boolean }>`select *, due_at <= now() as due from decision_cards
      where tenant_id = ${session.tenantId} and id = ${id} and origin_user_id = ${session.userId} for update`.execute(tx)).rows.at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    // Not a held reply's or question's card: the card is real but takes no release (409, like an ended one).
    if ((row.held_message_id === null && row.ask_agent_ids === null) || row.speech_draft === null) throw new ApiError('CONFLICT');
    if (row.status !== 'pending' || row.due || task?.status !== 'awaiting_decision') throw new ApiError('CONFLICT');
    await refuseWhileComputerUse(tx, session);
    const edited = body !== row.speech_draft.trim();
    const result = row.held_message_id !== null
      ? await this.releaseHeld(tx, session, task, row.held_message_id, body, edited)
      : await this.o.releaseAgentAsk(tx, session, task, row.id, row.ask_agent_ids ?? [], body, edited, companyAllowed,
        row.requested_by_bridge);
    const refused = decisionCardReleaseRefusal.safeParse(result.refused);
    if (result.refused !== undefined) {
      const card = await readDecisionCard(tx, session, this.o.access, id);
      if (!card) throw new Error('Held speech card is not readable');
      return decisionCardReleaseResult.parse({ card, refused: refused.success ? refused.data : 'permission' });
    }
    await sql`update decision_cards set status = 'answered', outcome = 'answered', answered_at = now(),
        answer = ${JSON.stringify({ option_id: 'approve', note: '' })}::jsonb
      where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx);
    await this.ended(tx, session, row, 'answered');
    await this.o.staffSay(tx, session, 'user', '決定：' + (row.options.find((option) => option.id === 'approve')?.label ?? '核准'),
      { task_id: task.id, request_id: task.request_id });
    await this.resume(tx, session, task);
    const card = await readDecisionCard(tx, session, this.o.access, id);
    if (!card) throw new Error('Released decision card is not readable');
    return decisionCardReleaseResult.parse({ card });
  }

  /**
   * A held reply's text in place of its fixed sentence; never for work that used files on the owner's computer, or was
   * given words of such a run.
   */
  private async releaseHeld(tx: DbTransaction, session: DbSession, task: TaskRow, messageId: string, body: string,
    edited: boolean) {
    const local = localChannelRefusal(task, 'words') !== null;
    if (!local) return this.o.releaseAgentHeld(tx, session, task, messageId, body, edited);
    await this.o.releaseAudit(tx, session, messageId, { refused: 'permission', task_id: task.id }, edited);
    return { refused: 'permission' as const };
  }

  /** The task goes on: on the Bridge that still holds it, or back to the queue when it lost its Bridge. */
  private async resume(tx: DbTransaction, session: DbSession, task: TaskRow) {
    await this.o.setStatus(tx, session, task, task.runtime === 'bridge' && !task.claimed_by_bridge
      ? await this.o.resumeStatus(tx, session) : 'running');
  }

  private async ended(tx: DbTransaction, session: DbSession, row: CardRow, outcome: Outcome | 'stay') {
    await this.audit.record(tx, {
      tenantId: session.tenantId, ...(outcome === 'answered'
        ? { actorId: session.userId, action: 'decision_card.decided' }
        : { actorId: null, action: 'decision_card.timed_out' }),
      objectId: row.id, metadata: { task_id: row.task_id, outcome },
    });
    await this.o.notice(tx, session, 'decision_card.decided', row.id, row.origin_user_id);
  }

  /** Applies on_timeout to the asker's cards that are past due_at. */
  async expire(tx: DbTransaction, session: DbSession) {
    const candidates = (await sql<{ task_id: string }>`select task_id from decision_cards where tenant_id = ${session.tenantId}
      and origin_user_id = ${session.userId} and status = 'pending' and due_at <= now()`.execute(tx)).rows;
    if (candidates.length === 0) return;
    const locked = await this.o.lockTasks(tx, session, candidates.map((row) => row.task_id), true);
    // The tasks a timeout cancels below, whose questions to other Agents stop with them and their open descendants, as in
    // POST /tasks/{id}/cancel. In one call, before lockDependents: an answer and the ask group sweep lock the groups
    // first, then the asking Agent's row and the audit log.
    const cancelled = (await sql<{ task_id: string }>`select c.task_id from decision_cards c
      join agent_tasks t on t.tenant_id = c.tenant_id and t.id = c.task_id
      where c.tenant_id = ${session.tenantId} and c.origin_user_id = ${session.userId}
        and c.status = 'pending' and c.due_at <= now()
        and c.on_timeout = 'cancel'
        and t.status = 'awaiting_decision'`.execute(tx)).rows;
    if (cancelled.length > 0) {
      const stopping = await this.o.lockTasks(tx, session, cancelled.map((row) => row.task_id), true);
      await sql`select br_a2a_asks_cancelled(${stopping}::text[])`.execute(tx);
    }
    await this.o.lockDependents(tx, session, locked);
    const due = (await sql<CardRow>`select * from decision_cards where tenant_id = ${session.tenantId}
      and origin_user_id = ${session.userId} and status = 'pending' and due_at <= now()
      order by task_id, id for update`.execute(tx)).rows;
    for (const row of due) {
      const task = await readTaskRow(tx, session, row.task_id, true);
      const rule = row.on_timeout === 'recommended' && !row.recommended ? 'stay' : row.on_timeout;
      const outcome = rule === 'stay' ? null : rule === 'recommended' ? 'timeout_recommended' : 'timeout_cancel';
      await sql`update decision_cards set status = 'expired', outcome = ${outcome}, answered_at = now()
        where tenant_id = ${session.tenantId} and id = ${row.id}`.execute(tx);
      await this.ended(tx, session, row, outcome ?? 'stay');
      if (task?.status !== 'awaiting_decision') continue;
      if (outcome === 'timeout_recommended') await this.resume(tx, session, task);
      else if (outcome === 'timeout_cancel') {
        const below = await this.o.openDescendants(tx, session, task.id);
        await this.o.stopTasks(tx, session, [task, ...below], 'cancelled', '決定卡逾時，工作已取消。');
      }
      // stay: the task keeps waiting; the asker can still cancel it.
    }
  }

  async list(tx: DbTransaction, session: DbSession, status?: DecisionCard['status']) {
    await this.expire(tx, session);
    const rows = (await sql<CardRow>`select ${cardColumns} from decision_cards d where d.tenant_id = ${session.tenantId}
      and d.origin_user_id = ${session.userId} ${status ? sql`and d.status = ${status}` : sql``}
      order by d.created_at desc, d.id desc limit 100`.execute(tx)).rows;
    return decisionCardList.parse({ items: await toCards(tx, session, this.o.access, rows) });
  }

  /** Heartbeat: answers (and timeout results) for tasks this Bridge is running and asked on, once each. */
  async deliver(tx: DbTransaction, session: DbSession, bridgeId: string) {
    const rows = (await sql<CardRow>`update decision_cards d set delivered_at = now()
      from agent_tasks t where d.tenant_id = ${session.tenantId} and t.tenant_id = d.tenant_id and t.id = d.task_id
        and t.claimed_by_bridge = ${bridgeId} and d.requested_by_bridge = ${bridgeId} and d.outcome is not null
        and d.delivered_at is null and (t.status = 'running' or d.outcome = 'timeout_cancel')
      returning d.*`.execute(tx)).rows;
    return rows.map((row) => ({
      task_id: row.task_id, card_id: row.id, note: row.answer?.note ?? '', outcome: row.outcome ?? 'answered',
      option_id: row.outcome === 'answered' ? row.answer?.option_id ?? null
        : row.outcome === 'timeout_recommended' ? row.recommended?.option_id ?? null : null,
    }));
  }

  /** Claim: answers the new run has not been given yet (the Bridge that asked went away). Marked delivered. */
  async claimNotes(tx: DbTransaction, session: DbSession, taskId: string) {
    const rows = (await sql<CardRow>`update decision_cards set delivered_at = now() where tenant_id = ${session.tenantId}
      and task_id = ${taskId} and outcome in ('answered', 'timeout_recommended') and delivered_at is null
      returning *`.execute(tx)).rows;
    return rows.sort((a, b) => (a.answered_at?.getTime() ?? 0) - (b.answered_at?.getTime() ?? 0))
      .map((row) => asData('decision_card', row.id, chosenWords(row)));
  }
}


interface ViewRow {
  id: string; tenant_id: string; title: string; context: string; decision: string; decided_by: string;
  space_id: string | null; superseded_by: string | null; status: DecisionView['status']; created_by: string;
  created_at: Date; updated_at: Date; decided_at: Date | null; supersedes: string | null; data_level: DataLevel;
}
const viewColumns = sql`d.id, d.tenant_id, d.title, d.context, d.decision, d.decided_by, d.space_id, d.superseded_by,
  d.status, d.created_by, d.created_at, d.updated_at, d.decided_at, d.data_level,
  (select min(o.id) from decisions o where o.tenant_id = d.tenant_id and o.superseded_by = d.id) as supersedes`;
// Named one by one: the level decides who reads the row and is not part of the view.
const toView = (row: ViewRow): DecisionView => ({
  id: row.id, tenant_id: row.tenant_id, title: row.title, context: row.context, decision: row.decision,
  decided_by: row.decided_by, space_id: row.space_id, superseded_by: row.superseded_by, status: row.status,
  created_by: row.created_by, supersedes: row.supersedes, created_at: iso(row.created_at), updated_at: iso(row.updated_at),
  decided_at: row.decided_at ? iso(row.decided_at) : null,
});

// Decisions are read by their level (read_<level>), as work items are; RLS alone also lets their maker read them.
async function decisionViews(sync: AuthzSync, tx: DbTransaction, session: DbSession, query: z.output<typeof decisionListQuery>) {
  const levels = await readableLevels(sync, tx, session);
  if (levels.length === 0) return decisionViewPage.parse({ items: [], next_after: null });
  const rows = (await sql<ViewRow>`select ${viewColumns} from decisions d where d.tenant_id = ${session.tenantId}
    and d.data_level = any(${levels}::text[])
    ${query.view === 'current' ? sql`and d.status in ('proposed', 'decided')` : sql``}
    ${query.space_id ? sql`and d.space_id = ${query.space_id}` : sql``}
    ${query.after ? sql`and d.id > ${query.after}` : sql``}
    order by d.id limit ${query.limit + 1}`.execute(tx)).rows;
  const page = rows.slice(0, query.limit);
  return decisionViewPage.parse({ items: page.map(toView), next_after: rows.length > query.limit ? page.at(-1)?.id ?? null : null });
}

async function decisionChain(sync: AuthzSync, tx: DbTransaction, session: DbSession, id: string) {
  const levels = new Set(await readableLevels(sync, tx, session));
  const self = (await sql<ViewRow>`select ${viewColumns} from decisions d where d.tenant_id = ${session.tenantId}
    and d.id = ${id}`.execute(tx)).rows.at(0);
  if (!self || !levels.has(self.data_level)) throw new ApiError('NOT_FOUND');
  // Older decisions this one replaced (each step: the one whose superseded_by is the newer), and newer ones.
  const older = (await sql<ViewRow>`with recursive chain(id, depth) as (
      select ${self.supersedes}::text, 1 where ${self.supersedes}::text is not null
      union all
      select (select min(o.id) from decisions o where o.tenant_id = ${session.tenantId} and o.superseded_by = chain.id),
        chain.depth + 1 from chain where chain.id is not null and chain.depth < 50)
    select ${viewColumns} from chain join decisions d on d.tenant_id = ${session.tenantId} and d.id = chain.id
    order by chain.depth desc`.execute(tx)).rows;
  const newer = (await sql<ViewRow>`with recursive chain(id, depth) as (
      select ${self.superseded_by}::text, 1 where ${self.superseded_by}::text is not null
      union all
      select d.superseded_by, chain.depth + 1 from chain join decisions d on d.tenant_id = ${session.tenantId} and d.id = chain.id
        where d.superseded_by is not null and chain.depth < 50)
    select ${viewColumns} from chain join decisions d on d.tenant_id = ${session.tenantId} and d.id = chain.id
    order by chain.depth`.execute(tx)).rows;
  // A step of the chain this person does not read is there, but hidden.
  const link = (row: ViewRow) => levels.has(row.data_level)
    ? { hidden: false as const, decision: toView(row) } : { hidden: true as const };
  return decisionDetail.parse({ decision: toView(self), replaced: older.map(link), replaced_by: newer.map(link) });
}

// ---- Routes ------------------------------------------------------------------------------------------------------

export function decisionRoutes({ cards, orchestrator: o, limiter, sync }: {
  cards: DecisionCards; orchestrator: Orchestrator; limiter: RateLimiter; sync: AuthzSync;
}) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const strip = (path: string) => path.slice('/api'.length);
  const need = (value: string | undefined) => {
    if (!value) throw new ApiError('NOT_FOUND');
    return value;
  };

  routes.get(strip(agentApiPaths.decisionCards), async (c) => {
    const session = c.get('session');
    const status = c.req.query('status');
    const parsed = status === undefined ? undefined : decisionCardStatus.safeParse(status);
    if (parsed && !parsed.success) throw new ApiError('BAD_REQUEST');
    return c.json(await o.run(session, (tx) => cards.list(tx, session, parsed?.data)));
  });

  routes.post(strip(agentApiPaths.answerDecisionCard(':id')), async (c) => {
    const session = c.get('session');
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = need(c.req.param('id'));
    const input = decisionCardAnswer.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    await o.run(session, (tx) => cards.expire(tx, session));
    return c.json(await o.run(session, (tx) => cards.answer(tx, session, id, input.data)));
  });

  routes.post(strip(agentApiPaths.releaseDecisionCard(':id')), async (c) => {
    if (/^Bearer\s/i.test(c.req.header('authorization') ?? '')) throw new ApiError('UNAUTHORIZED');
    const session = c.get('session');
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = need(c.req.param('id'));
    const input = decisionCardRelease.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    await o.run(session, (tx) => cards.expire(tx, session));
    return c.json(await o.run(session, (tx) => cards.release(tx, session, id, input.data.body)));
  });

  routes.get(strip(decisionApiPaths.list), async (c) => {
    const session = c.get('session');
    const query = decisionListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    return c.json(await o.run(session, (tx) => decisionViews(sync, tx, session, query.data)));
  });

  routes.get(strip(decisionApiPaths.detail(':id')), async (c) => {
    const session = c.get('session');
    const id = need(c.req.param('id'));
    return c.json(await o.run(session, (tx) => decisionChain(sync, tx, session, id)));
  });

  return routes;
}

