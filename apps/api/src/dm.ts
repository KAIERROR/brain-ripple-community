import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { finalTaskStatuses, hiddenAgentId, staffMessageListQuery, staffRequest } from '@brain-ripple/contracts/a2a';
import { AgentId, TaskId } from '@brain-ripple/contracts';
import type { StepStateEvent } from '@brain-ripple/contracts/bridge';
import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import {
  attachmentDownloadHeaders, attachmentMaxBytes, attachmentName, attachmentRecord, attachmentRetention, attachmentTypeOf,
  attachmentUnsentHours, attachmentUploadMaxBytes,
  dmApiPaths, dmDefaultAction, dmLimits, dmMaxRaise, dmMessageDataLevel, dmPastAgentList, dmPastAgentMax, dmRefusalMessages,
  dmSend, dmSendResult,
  dmThreadPage, instructionResult, levelRaiseAbilities, levelRaiseDecision, levelRaiseList, levelRaiseRecord, lowerData,
  raiseNeedsButton,
  taskInstruction, taskStreamPage, taskStreamQuery,
} from '@brain-ripple/contracts/dm';
import type { Attachment, DmLimits, LevelRaise, TaskStreamEvent } from '@brain-ripple/contracts/dm';
import { AttachmentId } from '@brain-ripple/contracts/attachments';
import type { AttachmentType } from '@brain-ripple/contracts/attachments';
import { actionLevel, actionLevelRank, dataLevel as dataLevelSchema, dataLevelRank, raiseEntryKinds, useAllows } from '@brain-ripple/contracts/policy';
import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import type { z } from 'zod';
import type { Audit } from './audit-port.ts';
import type { WithDenialAudit } from './access-denial-audit.ts';
import { checkUploadRoom } from './attachment-limits.ts';
import { endGrants, grantsEnded, requireDesktopProof } from './computer-use.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { AuthzUnavailable } from './authz.ts';
import { ApiError, readBody } from './http.ts';
import { ceilingOf, entryKindOf, maxData, readTaskRow, staffMessageSelect, toStaffMessage, toTask } from './orchestration.ts';
import { maskStaffMessages, maskTasks, showsTaskAgent } from './task-timeline.ts';
import type { Orchestrator, StaffMessageRow, TaskRow } from './orchestration.ts';
import type { RateLimiter } from './rate-limit.ts';
import { lockSent, sameContext, sameSet, sentDifferently } from './sent-once.ts';
import { installedSkills } from './skills.ts';
import { raiseTaskLevel } from './task-levels.ts';

const iso = (value: Date | string) => new Date(value).toISOString();
const isFinal = (status: string) => (finalTaskStatuses as readonly string[]).includes(status);
const levels = dataLevelSchema.options;

/** Earlier turns of one DM context carried into a new task: at most this many tasks, and this many characters in
 *  total (the system prompt's limit, agents.ts system_prompt max 20000). Newest turns are kept first. */
export const dmHistoryTurns = 20;
export const dmHistoryChars = 20_000;

/** `/skill` with a skill that is not the asker's, or not installed on this agent. */
export const dmSkillRefusal = '這個技能不是你的，或還沒有安裝在這個 Agent 上。';

/**
 * The instructions of a task sent with `/skill`: the agent's instructions (installed skills already inside
 * <user_skills>) and which of them this task should follow. Nothing when the skill is no longer installed.
 */
export async function withRequestedSkill(tx: DbTransaction, session: DbSession, agentId: string, skillId: string | null | undefined,
  instructions: string) {
  if (!skillId) return instructions;
  const skill = (await installedSkills(tx, session, agentId)).find((entry) => entry.id === skillId);
  if (!skill) return instructions;
  return instructions + '\n\n<requested_skill>\n使用者這次指定用上面 <user_skills> 裡的技能「' + skill.name.replace(/[<>"]/g, '')
    + '」（第 ' + String(skill.version) + ' 版）處理這件工作。技能只是說明，不改變權限、動作上限或資料等級。\n</requested_skill>';
}

// ---- Reads used by realtime (asker's RLS) -------------------------------------------------------------------

/** How a step went on: only codes and ids, never text. */
type StepStatus = Pick<StepStateEvent, 'state' | 'reason' | 'waiting_for' | 'approval_id'>;
/** A state is stored as a row of type step too (payload.type step_state), so that removing a task's output takes it as well. */
interface StreamRow {
  type: 'step' | 'text_delta'; seq: number; created_at: Date;
  payload: { type?: string; label?: string; text?: string; step_id?: string } & Partial<StepStatus>;
}
const stepStatus = ({ state = 'running', reason, waiting_for: waitingFor, approval_id: approvalId }: Partial<StepStatus>): StepStatus =>
  ({ state, ...(reason && { reason }), ...(waitingFor && { waiting_for: waitingFor }), ...(approvalId && { approval_id: approvalId }) });
const endedStates: ReadonlySet<StepStatus['state']> = new Set(['done', 'denied', 'failed', 'interrupted']);
const isStateRow = sql`payload->>'type' is not distinct from 'step_state'`;
/** A step whose Bridge reports states is running until its first state row. */
const toStreamEvent = (row: StreamRow, latest?: StreamRow): TaskStreamEvent => row.type === 'step'
  ? { type: 'step', seq: row.seq, label: cutText(row.payload.label ?? '', 200), at: iso(row.created_at),
    ...(row.payload.step_id && { step_id: row.payload.step_id, ...stepStatus(latest?.payload ?? {}),
      state_at: iso((latest ?? row).created_at), state_seq: (latest ?? row).seq }) }
  : { type: 'text_delta', seq: row.seq, text: cutText(row.payload.text ?? '', 20000), at: iso(row.created_at) };

export async function readStreamEvent(tx: DbTransaction, session: DbSession, taskId: string, seq: number) {
  const row = (await sql<StreamRow>`select type, seq, payload, created_at from task_events
    where tenant_id = ${session.tenantId} and task_id = ${taskId} and seq = ${seq}`.execute(tx)).rows.at(0);
  if (!row) return null;
  return row.payload.type === 'step_state'
    ? { type: 'step_state' as const, seq: row.seq, step_id: row.payload.step_id ?? '', ...stepStatus(row.payload), at: iso(row.created_at) }
    : toStreamEvent(row);
}

interface LevelRaiseRow {
  id: string; task_id: string; agent_id: string; origin_user_id: string; from_level: ActionLevel; to_level: ActionLevel;
  abilities: string[]; reason: string; status: LevelRaise['status']; requested_by_bridge: string | null;
  decided_at: Date | null; created_at: Date;
}
const toLevelRaise = (row: LevelRaiseRow): LevelRaise => levelRaiseRecord.parse({
  id: row.id, task_id: row.task_id, agent_id: row.agent_id, origin_user_id: row.origin_user_id,
  from_level: row.from_level, to_level: row.to_level, abilities: row.abilities, reason: row.reason, status: row.status,
  decided_at: row.decided_at ? iso(row.decided_at) : null, created_at: iso(row.created_at),
});

export async function readLevelRaise(tx: DbTransaction, session: DbSession, id: string) {
  const row = (await sql<LevelRaiseRow>`select * from level_raises where tenant_id = ${session.tenantId} and id = ${id}`
    .execute(tx)).rows.at(0);
  return row ? toLevelRaise(row) : null;
}

interface AttachmentRow {
  id: string; owner_id: string; agent_id: string; name: string; mime_type: AttachmentType; size: number;
  data_level: DataLevel; task_id: string | null; created_at: Date;
  removed_at: Date | null;
}
const attachmentColumns = sql`id, owner_id, agent_id, name, mime_type, size, data_level, task_id, created_at, removed_at`;
const toAttachment = ({ removed_at: removed, ...row }: AttachmentRow): Attachment => attachmentRecord.parse({
  ...row, status: removed ? 'removed' : 'ready', rejection: null, created_at: iso(row.created_at),
});

// ---- History (多輪上下文) ------------------------------------------------------------------------------------

/**
 * `limited`: something in the turn's whole task tree read a document not open to the whole company. `people`: something in
 * it looked colleagues up. `localNotes`: something in it used local files, or was given words of a run that did.
 */
interface Turn {
  level: DataLevel; kbLevel: DataLevel | null; kbRead: boolean; drive: boolean; limited: boolean; people: boolean;
  user: string; agent: string | null; localNotes: boolean;
}
type TurnRow = TaskRow & { message_seq: string; tree_limited: boolean; tree_people: boolean; tree_local_notes: boolean };

const turnLevel = (task: TaskRow): DataLevel =>
  maxData(maxData(task.data_level, task.kb_level ?? 'public'), task.drive_touched ? 'confidential' : 'public');

// ---- Service ------------------------------------------------------------------------------------------------

export type DmSendInput = z.output<typeof dmSend>;

/** The caller's own message to an Agent, as stored. */
type SentRow = StaffMessageRow & { context_start: boolean; client_key: string | null };
/** The key the server gives another attempt: the first task and the number of the attempt (migration 241). */
const retryKey = /^retry:(tsk_[A-Za-z0-9_-]{1,64}):([1-9][0-9]{0,8})$/;

export class AgentDm {
  private readonly o: Orchestrator;
  private readonly audit: Audit;

  constructor(orchestrator: Orchestrator, audit: Audit) {
    this.o = orchestrator;
    this.audit = audit;
  }

  /** The agent as the asker may use it (not 幕僚), else 404. */
  private async agent(tx: DbTransaction, session: DbSession, agentId: string) {
    const found = await this.o.access.levelOf(tx, session, agentId);
    if (!found || found.row.kind === 'staff') throw new ApiError('NOT_FOUND');
    return found;
  }

  async ceiling(tx: DbTransaction, session: DbSession, agentId: string): Promise<DataLevel> {
    let asker: DataLevel = 'public';
    for (const level of [...levels].reverse()) {
      if (await this.o.mayRead(tx, session, level)) {
        asker = level;
        break;
      }
    }
    return lowerData(asker, await this.o.chainCeiling(tx, session, [{ kind: 'user', id: session.userId }, { kind: 'agent', id: agentId }]));
  }

  async limits(tx: DbTransaction, session: DbSession, agentId: string): Promise<DmLimits> {
    const { level } = await this.agent(tx, session, agentId);
    const ceiling = await this.ceiling(tx, session, agentId);
    const action = dmDefaultAction(level);
    const history = (await this.carried(tx, session, agentId, ceiling))
      .reduce<DataLevel | null>((top, turn) => top ? maxData(top, turn.level) : turn.level, null);
    return dmLimits.parse({
      mode: level === 'ask' ? 'ask' : 'assign', my_use: level, action_level: action, max_data_level: ceiling,
      data_level: lowerData('internal', ceiling), ...(history && { history_data_level: history }),
      can_raise: useAllows(level, dmMaxRaise) && actionLevelRank[action] < actionLevelRank[dmMaxRaise],
    });
  }

  /**
   * Root tasks of one DM context, newest first: since the last 「＋ 新對話」 at or before `beforeSeq`, and before it.
   * `beforeSeq` null = the context a new message would join.
   */
  private async turns(tx: DbTransaction, session: DbSession, agentId: string, beforeSeq: string | null) {
    const start = (await sql<{ seq: string | null }>`select max(seq)::text as seq from staff_messages
      where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and agent_id = ${agentId} and context_start
        ${beforeSeq ? sql`and seq <= ${beforeSeq}` : sql``}`.execute(tx)).rows.at(0)?.seq ?? null;
    return (await sql<TurnRow>`select t.*, h.body as handoff, m.seq::text as message_seq,
        exists (select from agent_tasks x where x.tenant_id = t.tenant_id and x.request_id = t.request_id and x.limited_touched)
          as tree_limited,
        exists (select from agent_tasks x where x.tenant_id = t.tenant_id and x.request_id = t.request_id and x.people_touched)
          as tree_people,
        exists (select from agent_tasks x where x.tenant_id = t.tenant_id and x.request_id = t.request_id
          and (x.local_touched or x.local_notes_read)) as tree_local_notes
      from staff_messages m
        join agent_tasks t on t.tenant_id = m.tenant_id and t.message_id = m.id
        join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
      where m.tenant_id = ${session.tenantId} and m.owner_id = ${session.userId} and m.agent_id = ${agentId}
        and m.role = 'user' and t.origin_user_id = ${session.userId}
        ${start ? sql`and m.seq >= ${start}` : sql``} ${beforeSeq ? sql`and m.seq < ${beforeSeq}` : sql``}
      order by m.seq desc limit ${dmHistoryTurns}`.execute(tx)).rows;
  }

  private async carried(tx: DbTransaction, session: DbSession, agentId: string, maxLevel: DataLevel) {
    return this.history(await this.turns(tx, session, agentId, null), maxLevel);
  }

  /** Turns within `maxLevel` and the character budget, oldest first. Unfinished turns carry the question only. */
  private history(rows: readonly TurnRow[], maxLevel: DataLevel) {
    const kept: Turn[] = [];
    let used = 0;
    for (const task of rows) {
      const level = turnLevel(task);
      if (dataLevelRank[level] > dataLevelRank[maxLevel]) continue;
      const user = task.handoff.task.instructions;
      const agent = task.status === 'succeeded' ? task.result : null;
      used += user.length + (agent?.length ?? 0);
      if (used > dmHistoryChars) break;
      kept.unshift({ level, kbLevel: task.kb_level ?? null, kbRead: task.kb_read ?? false, drive: task.drive_touched ?? false,
        limited: task.tree_limited, people: task.tree_people, user, agent, localNotes: task.tree_local_notes });
    }
    return kept;
  }

  /**
   * sent-once.ts: the message this one was already received as, else the key to store it with, if it has one. A client_key
   * names one message to this Agent. retry_of names a task the caller asked for in this conversation (anything else is the
   * 404 of a missing one): attempts made with it count from the first task, and at most one of them has not ended.
   */
  private async sentBefore(tx: DbTransaction, session: DbSession, agentId: string, input: DmSendInput) {
    const one = async (where: RawBuilder<unknown>) => (await sql<SentRow>`${staffMessageSelect}
      where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and agent_id = ${agentId} and role = 'user'
        and ${where}`.execute(tx)).rows.at(0);
    // The message a task was asked with. A later line of the caller's about the task carries its id too.
    const asked = (taskId: string) => sql`s.id = (select t.message_id from agent_tasks t where t.tenant_id = s.tenant_id
      and t.id = ${taskId} and t.origin_user_id = s.owner_id)`;
    if (input.client_key) {
      await lockSent(tx, session, agentId, input.client_key);
      const row = await one(sql`client_key = ${input.client_key}`);
      return row ? { sent: await this.sameMessage(tx, session, agentId, input, row) } : { key: input.client_key };
    }
    if (!input.retry_of) return {};
    const named = await one(asked(input.retry_of));
    if (!named) throw new ApiError('NOT_FOUND');
    const first = retryKey.exec(named.client_key ?? '')?.[1] ?? input.retry_of;
    const attempts = 'retry:' + first + ':';
    await lockSent(tx, session, agentId, attempts);
    const latest = await one(sql`(starts_with(client_key, ${attempts}) or ${asked(first)})
      order by case when starts_with(client_key, ${attempts}) then split_part(client_key, ':', 3)::int else 0 end desc limit 1`);
    if (!latest) throw new ApiError('NOT_FOUND');
    const before = Number(retryKey.exec(latest.client_key ?? '')?.[2] ?? 0);
    const task = latest.task_id ? await readTaskRow(tx, session, latest.task_id) : undefined;
    return task && !isFinal(task.status) ? { sent: await this.sameMessage(tx, session, agentId, input, latest) }
      : { key: attempts + String(before + 1) };
  }

  /** What was received, in the shape of its first answer, with its task as it is now. 409 when this send is not the same. */
  private async sameMessage(tx: DbTransaction, session: DbSession, agentId: string, input: DmSendInput, row: SentRow) {
    const task = row.task_id ? await readTaskRow(tx, session, row.task_id) : undefined;
    if (!task) throw sentDifferently();
    const files = (await sql<AttachmentRow>`select ${attachmentColumns} from attachments
      where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and agent_id = ${agentId}
        and task_id = ${task.id} order by created_at, id`.execute(tx)).rows;
    const { action_level: action, data_level: data, context } = input.advanced ?? {};
    const background = await this.o.resolveContext(tx, session, context ?? { message_ids: [], source_ids: [] });
    // Without a level of its own, a message got the automatic one of that moment: worked out again, as send() does.
    const automatic = async () => {
      const ceiling = await this.ceiling(tx, session, agentId);
      const turns = row.context_start ? [] : this.history(await this.turns(tx, session, agentId, row.seq), ceiling);
      const decided = dmMessageDataLevel(ceiling, [...files.map((file) => file.data_level), ...turns.map((turn) => turn.level),
        ...(background.references > 0 ? [this.o.dataLevelFor('public', background.references, background.level)] : [])]);
      return 'refusal' in decided ? null : decided.level;
    };
    const same = row.body === cutText(await this.o.redactAgentMentions(tx, session, cutText(input.body, 8000)), 8000)
      && sameSet(files.map((file) => file.id), input.attachment_ids)
      && (action ? task.handoff.action_level === action : !task.action_level_chosen)
      && task.handoff.data_level === (data ?? await automatic())
      && (task.skill_id ?? null) === (input.skill_id ?? null)
      && sameContext(task.handoff.context, background.context)
      // 「重試」 goes on from where the conversation is now, so this is not part of what it repeats.
      && (input.retry_of !== undefined || row.context_start === (input.conversation === 'new'));
    if (!same) throw sentDifferently();
    const message = (await maskStaffMessages(tx, session, this.o.access, [toStaffMessage(row)])).at(0);
    if (!message) throw new Error('Staff message is not readable by its owner');
    return { message: { ...message, attachments: files.map(toAttachment), ...(row.context_start && { context_start: true }) }, task };
  }

  /**
   * POST dmApiPaths.messages: one task, limits computed here; refusals before any task exists (400). `received`: it was
   * already sent, so nothing was made and the earlier message and its task are the answer.
   */
  async send(tx: DbTransaction, session: DbSession, agentId: string, input: DmSendInput) {
    const found = await this.agent(tx, session, agentId);
    this.o.refuseSecret(input.body, keyRefusalMessages.sent);
    const { sent, key } = await this.sentBefore(tx, session, agentId, input);
    if (sent) return { ...sent, received: true };
    const automatic = dmDefaultAction(found.level);
    const advanced = input.advanced;
    if (advanced?.action_level && actionLevelRank[advanced.action_level] > actionLevelRank[automatic]) {
      throw new ApiError('BAD_REQUEST', dmRefusalMessages.override_raises);
    }
    const actionLevel = advanced?.action_level ?? automatic;
    if (input.skill_id && !(await installedSkills(tx, session, agentId)).some((skill) => skill.id === input.skill_id)) {
      throw new ApiError('BAD_REQUEST', dmSkillRefusal);
    }
    const ceiling = await this.ceiling(tx, session, agentId);
    const ids = [...new Set(input.attachment_ids)];
    if (ids.length !== input.attachment_ids.length) throw new ApiError('BAD_REQUEST');
    const files = ids.length === 0 ? [] : (await sql<AttachmentRow>`select ${attachmentColumns} from attachments
      where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and agent_id = ${agentId}
        and task_id is null and id = any(${ids}::text[]) for update`.execute(tx)).rows;
    if (files.length !== ids.length) throw new ApiError('BAD_REQUEST', dmRefusalMessages.attachment_not_ready);
    const background = await this.o.resolveContext(tx, session, advanced?.context ?? { message_ids: [], source_ids: [] });
    const parts: DataLevel[] = files.map((file) => file.data_level);
    if (background.references > 0) parts.push(this.o.dataLevelFor('public', background.references, background.level));
    // History never pushes the message over a level: turns above the ceiling (or a lower 「進階」 level) stay out.
    const turns = input.conversation === 'new' ? [] : await this.carried(tx, session, agentId, advanced?.data_level ?? ceiling);
    const decided = dmMessageDataLevel(ceiling, [...parts, ...turns.map((turn) => turn.level)], advanced?.data_level);
    if ('refusal' in decided) throw new ApiError('BAD_REQUEST', dmRefusalMessages[decided.refusal]);
    const kbLevel = turns.reduce<DataLevel | null>((top, turn) => turn.kbLevel ? (top ? maxData(top, turn.kbLevel) : turn.kbLevel) : top, null);
    const requestId = 'req_' + randomUUID();
    const body = await this.o.redactAgentMentions(tx, session, cutText(input.body, 8000));
    const { task } = await this.o.createHandoff(tx, session, {
      chain: [{ kind: 'user', id: session.userId }, { kind: 'agent', id: agentId }],
      hop: 1, toAgentId: agentId, actionLevel, dataLevel: decided.level,
      actionLevelChosen: advanced?.action_level !== undefined,
      task: { title: cutText(body.replace(/@\[([^\]\n]{1,80})\]\((?:agt|usr)_[A-Za-z0-9_-]{1,64}\)/g, '$1').trim(), 200),
        instructions: body, expected_output: '' },
      context: background.context, parentTaskId: null, runtime: found.row.runtime, requestId,
      entry: { kind: 'agent_dm', agent_id: agentId }, workOrigin: 'agent_dm',
      // What earlier turns read (knowledge, Drive) counts for this task too: a demotion fails it (taskAccess).
      // Only the asker reads an attached file. Words typed in the message are the asker's to give away.
      inherit: { kbLevel, kbRead: turns.some((turn) => turn.kbRead), driveTouched: turns.some((turn) => turn.drive),
        limitedTouched: files.length > 0 || turns.some((turn) => turn.limited),
        peopleTouched: turns.some((turn) => turn.people),
        localNotesRead: turns.some((turn) => turn.localNotes) },
    });
    const said = await this.o.staffSay(tx, session, 'user', task.handoff.task.instructions,
      { request_id: requestId, task_id: task.id, agent_id: agentId }, { contextStart: input.conversation === 'new', clientKey: key });
    await sql`update agent_tasks set message_id = ${said.id}, skill_id = ${input.skill_id ?? null}
      where tenant_id = ${session.tenantId} and id = ${task.id}`.execute(tx);
    task.message_id = said.id;
    task.skill_id = input.skill_id ?? null;
    if (ids.length > 0) {
      await sql`update attachments set task_id = ${task.id} where tenant_id = ${session.tenantId}
        and id = any(${ids}::text[])`.execute(tx);
    }
    await this.o.staffSay(tx, session, 'staff', '已收到一項 Agent 私訊工作。',
      { request_id: requestId, task_id: task.id, agent_id: agentId }, { receipt: true });
    // As the thread shows it (GET dmApiPaths.messages).
    const message = (await maskStaffMessages(tx, session, this.o.access, [toStaffMessage(said)])).at(0);
    if (!message) throw new Error('Staff message is not readable by its owner');
    return {
      message: { ...message, attachments: files.map((file) => toAttachment({ ...file, task_id: task.id })),
        ...(input.conversation === 'new' && { context_start: true }) },
      task,
      received: false,
    };
  }

  async endGrants(tx: DbTransaction, session: DbSession, agentId: string) {
    await grantsEnded(tx, session, this.audit, await endGrants(tx, 'new_conversation', { dmAgentId: agentId }));
  }

  async pastAgents(tx: DbTransaction, session: DbSession) {
    const rows = (await sql<{ agent_id: string; last_at: Date }>`select agent_id, max(created_at) as last_at
      from staff_messages where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and agent_id is not null
      group by agent_id order by max(seq) desc limit ${dmPastAgentMax * 4}`.execute(tx)).rows;
    if (rows.length === 0) return dmPastAgentList.parse({ items: [] });
    const usable = new Set((await this.o.access.usable(tx, session)).map((agent) => agent.id));
    const items: { agent_id: string; last_message_at: string }[] = [];
    for (const row of rows) {
      if (items.length >= dmPastAgentMax) break;
      if (usable.has(row.agent_id)) continue;
      // usable() reads an unanswered permission service as "no team Agents": confirm each loss, and stop at the first
      // unanswered one instead of listing an Agent the caller may still use (one wait at most, not one per Agent).
      try {
        if (await this.o.access.confirmedLevelOf(tx, session, row.agent_id)) continue;
      } catch (error) {
        if (error instanceof AuthzUnavailable) break;
        throw error;
      }
      items.push({ agent_id: row.agent_id, last_message_at: iso(row.last_at) });
    }
    return dmPastAgentList.parse({ items });
  }

  /** GET dmApiPaths.messages: the asker's thread with this agent, with attachments and context starts. */
  async thread(tx: DbTransaction, session: DbSession, agentId: string, query: z.output<typeof staffMessageListQuery>) {
    const found = await this.o.access.levelOf(tx, session, agentId);
    if (found?.row.kind === 'staff') throw new ApiError('NOT_FOUND');
    if (!found) {
      const history = (await sql<{ found: boolean }>`select exists (select from staff_messages where tenant_id = ${session.tenantId}
        and owner_id = ${session.userId} and agent_id = ${agentId}) as found`.execute(tx)).rows[0]?.found;
      if (!history) throw new ApiError('NOT_FOUND');
    }
    const cursor = async (id: string | undefined) => {
      if (!id) return undefined;
      const row = (await sql<{ seq: string }>`select seq from staff_messages where tenant_id = ${session.tenantId}
        and owner_id = ${session.userId} and agent_id = ${agentId} and id = ${id}`.execute(tx)).rows.at(0);
      if (!row) throw new ApiError('BAD_REQUEST');
      return row.seq;
    };
    const [beforeSeq, afterSeq] = [await cursor(query.before), await cursor(query.after)];
    const rows = (await sql<Parameters<typeof toStaffMessage>[0] & { context_start: boolean }>`${staffMessageSelect}
      where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and agent_id = ${agentId}
      ${afterSeq ? sql`and seq > ${afterSeq}` : beforeSeq ? sql`and seq < ${beforeSeq}` : sql``}
      order by seq ${afterSeq ? sql`asc` : sql`desc`} limit ${query.limit + 1}`.execute(tx)).rows;
    const page = rows.slice(0, query.limit);
    const taskIds = page.flatMap((row) => row.role === 'user' && row.task_id ? [row.task_id] : []);
    const files = taskIds.length === 0 ? [] : (await sql<AttachmentRow>`select ${attachmentColumns} from attachments
      where tenant_id = ${session.tenantId} and task_id = any(${taskIds}::text[]) order by created_at, id`.execute(tx)).rows;
    const views = await maskStaffMessages(tx, session, this.o.access, page.map(toStaffMessage), found ? [] : [agentId]);
    const items = page.map((row, index) => {
      const attached = row.role === 'user' ? files.filter((file) => file.task_id === row.task_id) : [];
      return { ...views[index], ...(!found && { agent_id: hiddenAgentId }),
        ...(attached.length > 0 && { attachments: attached.map(toAttachment) }),
        ...(row.context_start && { context_start: true }) };
    });
    return dmThreadPage.parse({ items: afterSeq ? items : items.reverse(), has_more: rows.length > query.limit });
  }

  // ---- Attachments ----------------------------------------------------------------------------------------

  /** One uploaded file: stored when ready, else a `rejected` record that is never stored. */
  async upload(tx: DbTransaction, session: DbSession, agentId: string, file: { name: string; type: string; bytes: Uint8Array },
    level: DataLevel) {
    await this.agent(tx, session, agentId);
    const ceiling = await this.ceiling(tx, session, agentId);
    const id = 'att_' + randomUUID();
    const base = { id, owner_id: session.userId, agent_id: agentId, name: file.name, size: file.bytes.length, data_level: level,
      task_id: null, created_at: new Date().toISOString() };
    const rejected = (rejection: 'too_large' | 'type' | 'empty' | 'data_level') => attachmentRecord.parse({
      ...base, mime_type: cutText(file.type, 100), status: 'rejected', rejection,
    });
    if (file.bytes.length === 0) return rejected('empty');
    if (file.bytes.length > attachmentMaxBytes) return rejected('too_large');
    const type = attachmentTypeOf(file.bytes, file.type, file.name);
    if (!type) return rejected('type');
    if (dataLevelRank[level] > dataLevelRank[ceiling]) return rejected('data_level');
    await checkUploadRoom(tx, file.bytes.length);
    const row = (await sql<AttachmentRow>`insert into attachments (id, tenant_id, owner_id, agent_id, name, mime_type, size,
        data_level, content)
      values (${id}, ${session.tenantId}, ${session.userId}, ${agentId}, ${file.name}, ${type}, ${file.bytes.length},
        ${level}, ${Buffer.from(file.bytes)})
      returning ${attachmentColumns}`.execute(tx)).rows.at(0);
    if (!row) throw new Error('Attachment insert returned nothing');
    await this.audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'attachment.uploaded', objectId: id,
      metadata: { mime_type: type, size: file.bytes.length, data_level: level },
    });
    return toAttachment(row);
  }

  /** The bytes of an attachment the caller owns; the Bridge can only read attachments on its claimed task. */
  async download(tx: DbTransaction, session: DbSession, attachmentId: string, task?: TaskRow) {
    const row = (await sql<AttachmentRow & { content: Buffer }>`select ${attachmentColumns}, content from attachments
      where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and id = ${attachmentId}
        and removed_at is null ${task ? sql`and task_id = ${task.id}` : sql``}`.execute(tx)).rows.at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    // Committed before the route answers with the bytes.
    if (task) await raiseTaskLevel(tx, session, task, { limited: true });
    await this.audit.record(tx, {
      tenantId: session.tenantId, actorId: task?.origin_user_id ?? session.userId,
      action: 'attachment.downloaded', objectId: attachmentId,
      metadata: { data_level: row.data_level, ...(task ? { via: 'bridge', task_id: task.id, agent_id: task.agent_id } : { via: 'web' }) },
    });
    return { headers: attachmentDownloadHeaders(row), bytes: Uint8Array.from(row.content) };
  }

  async remove(tx: DbTransaction, session: DbSession, attachmentId: string) {
    const row = (await sql<AttachmentRow>`delete from attachments where tenant_id = ${session.tenantId}
      and owner_id = ${session.userId} and id = ${attachmentId} and task_id is null returning ${attachmentColumns}`.execute(tx)).rows.at(0);
    if (!row) {
      const sent = (await sql`select 1 from attachments where tenant_id = ${session.tenantId} and id = ${attachmentId}`.execute(tx)).rows.length;
      throw new ApiError(sent ? 'CONFLICT' : 'NOT_FOUND');
    }
    await this.audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'attachment.deleted', objectId: attachmentId,
      metadata: { mime_type: row.mime_type, size: row.size, data_level: row.data_level },
    });
  }


  async claimExtras(tx: DbTransaction, session: DbSession, task: TaskRow, level: DataLevel, bridgeToken?: string) {
    // N-2: a reply task (origin a2a) never carries its owner's DM history, whatever its entry says.
    const dm = task.handoff.entry?.kind === 'agent_dm' && task.origin !== 'a2a';
    // History only for the message that started the task (handoff children have none).
    let history: { role: 'user' | 'agent'; text: string }[] = [];
    if (dm && task.message_id && !task.handoff.parent_task_id) {
      const seq = (await sql<{ seq: string }>`select seq::text as seq from staff_messages where tenant_id = ${session.tenantId}
        and owner_id = ${session.userId} and id = ${task.message_id}`.execute(tx)).rows.at(0)?.seq;
      if (seq) {
        const agentId = task.handoff.entry?.kind === 'agent_dm' ? task.handoff.entry.agent_id : task.agent_id;
        const turns = this.history(await this.turns(tx, session, agentId, seq), level);
        // A turn that ended, or read on, after this message was sent.
        await raiseTaskLevel(tx, session, task, { limited: turns.some((turn) => turn.limited),
          people: turns.some((turn) => turn.people),
          localNotes: turns.some((turn) => turn.localNotes) });
        history = turns.flatMap((turn) => [
          { role: 'user' as const, text: cutText(turn.user, 20000) },
          ...(turn.agent ? [{ role: 'agent' as const, text: cutText(turn.agent, 20000) }] : []),
        ]).slice(-40);
      }
    }
    const files = (await sql<AttachmentRow & { content: Buffer | null }>`select ${attachmentColumns},
        case when mime_type in ('text/plain', 'text/markdown') then content else null end as content
      from attachments where tenant_id = ${session.tenantId} and task_id = ${task.id} and removed_at is null
      order by created_at, id`.execute(tx)).rows;
    await raiseTaskLevel(tx, session, task, { limited: files.length > 0 });
    const attachments = files.map((file) => ({
      id: file.id, name: file.name, mime_type: file.mime_type, size: file.size,
      ...(file.content && { text: this.o.cutOutsideKeys(new TextDecoder('utf-8').decode(file.content), 200000, bridgeToken) }),
    }));
    // Every 補充指示 so far: a re-claim (lease expiry, Codex restart) runs with all of them.
    const instructions = (await sql<{ body: string }>`update task_instructions set delivered_at = coalesce(delivered_at, now())
      where tenant_id = ${session.tenantId} and task_id = ${task.id} returning body, created_at`.execute(tx)).rows;
    return {
      ...(history.length > 0 && { history }),
      ...(attachments.length > 0 && { attachments }),
      ...(dm && { stream: true }),
      instructions: instructions.map((row) => row.body),
      handedOver: files.filter((file) => file.content).map((file) => ({ id: file.id, data_level: file.data_level })),
    };
  }

  async recordHandedOver(tx: DbTransaction, session: DbSession, task: TaskRow, handedOver: { id: string; data_level: DataLevel }[]) {
    for (const file of handedOver) {
      await this.audit.record(tx, {
        tenantId: session.tenantId, actorId: task.origin_user_id, action: 'attachment.downloaded', objectId: file.id,
        metadata: { data_level: file.data_level, via: 'bridge', task_id: task.id, agent_id: task.agent_id },
      });
    }
  }

  // ---- Stream events (Bridge → asker) -------------------------------------------------------------------------

  /** Stores a step or text piece with the task's next seq and pushes it to the asker only. */
  async stream(tx: DbTransaction, session: DbSession, task: TaskRow,
    event: { type: 'step'; label: string; step_id?: string | undefined } | { type: 'text_delta'; text: string }, bridgeId: string) {
    // One id names one step of a task: a second step with it is stored without, and the first keeps its states.
    const taken = event.type === 'step' && event.step_id !== undefined
      && await this.stepOf(tx, session, task.id, event.step_id) !== undefined;
    const seq = (await sql<{ stream_seq: number }>`update agent_tasks set stream_seq = stream_seq + 1
        ${event.type === 'step' ? sql`, progress = ${cutText(event.label, 200)}` : sql``}
      where tenant_id = ${session.tenantId} and id = ${task.id} returning stream_seq`.execute(tx)).rows.at(0)?.stream_seq;
    if (!seq) throw new Error('Stream seq not assigned');
    await sql`insert into task_events (tenant_id, task_id, type, payload, seq) values (${session.tenantId}, ${task.id},
      ${event.type}, ${JSON.stringify({ ...event, ...(taken && { step_id: undefined }), bridge_id: bridgeId })}, ${seq})`.execute(tx);
    await this.o.pushStep(tx, session, task, seq);
    if (event.type === 'step') {
      task.progress = cutText(event.label, 200);
      await this.o.notice(tx, session, 'task.updated', task.id, task.origin_user_id);
    }
  }

  /** The step of this task with this id, and its latest state row. */
  private async stepOf(tx: DbTransaction, session: DbSession, taskId: string, stepId: string) {
    const rows = (await sql<StreamRow>`select type, seq, payload, created_at from task_events
      where tenant_id = ${session.tenantId} and task_id = ${taskId} and type = 'step' and seq is not null
        and payload->>'step_id' = ${stepId} order by seq desc`.execute(tx)).rows;
    const step = rows.find((row) => row.payload.type !== 'step_state');
    return step && { step, latest: rows.find((row) => row.payload.type === 'step_state') };
  }

  /**
   * Stores how a step went on and pushes it to the asker only. False when nothing was stored: no such step in this task,
   * the step is over, or it is the state it already has. The caller holds the task's row lock. Neither the task's progress
   * line nor its card changes.
   */
  async streamState(tx: DbTransaction, session: DbSession, task: TaskRow, event: StepStateEvent, bridgeId: string) {
    const found = await this.stepOf(tx, session, task.id, event.step_id);
    if (!found) return false;
    const before = stepStatus(found.latest?.payload ?? {});
    if (endedStates.has(before.state)) return false;
    const waiting = event.state === 'waiting';
    const card = waiting && event.approval_id !== undefined && (await sql`select 1 from approvals
      where tenant_id = ${session.tenantId} and task_id = ${task.id} and id = ${event.approval_id}`.execute(tx)).rows.length > 0;
    // A field that does not go with the state is left out; the state itself is kept.
    const next = stepStatus({
      state: event.state,
      ...(endedStates.has(event.state) && event.state !== 'done' && { reason: event.reason }),
      ...(waiting && { waiting_for: event.waiting_for }), ...(card && { approval_id: event.approval_id }),
    });
    if (next.state === before.state && next.reason === before.reason && next.waiting_for === before.waiting_for
      && next.approval_id === before.approval_id) return false;
    const seq = (await sql<{ stream_seq: number }>`update agent_tasks set stream_seq = stream_seq + 1
      where tenant_id = ${session.tenantId} and id = ${task.id} returning stream_seq`.execute(tx)).rows.at(0)?.stream_seq;
    if (!seq) throw new Error('Stream seq not assigned');
    await sql`insert into task_events (tenant_id, task_id, type, payload, seq) values (${session.tenantId}, ${task.id}, 'step',
      ${JSON.stringify({ type: 'step_state', step_id: event.step_id, ...next, bridge_id: bridgeId })}, ${seq})`.execute(tx);
    await this.o.pushStep(tx, session, task, seq);
    return true;
  }

  async streamPage(tx: DbTransaction, session: DbSession, taskId: string, query: z.output<typeof taskStreamQuery>) {
    const task = await readTaskRow(tx, session, taskId);
    if (task?.origin_user_id !== session.userId) throw new ApiError('NOT_FOUND');
    // The steps follow the card: one that hides its Agent has none. They are kept, and read again once it shows it again.
    if (!await showsTaskAgent(tx, session, this.o.access, task)) return taskStreamPage.parse({ items: [], has_more: false });
    const rows = (await sql<StreamRow>`select type, seq, payload, created_at from task_events
      where tenant_id = ${session.tenantId} and task_id = ${taskId} and seq > ${query.after}
        and not (${isStateRow})
      order by seq limit ${query.limit + 1}`.execute(tx)).rows;
    const page = rows.slice(0, query.limit);
    // A state is part of its step, not an item: the latest of each step on this page, wherever its own seq lies.
    const stepIds = page.flatMap((row) => row.type === 'step' && row.payload.step_id ? [row.payload.step_id] : []);
    const states = stepIds.length === 0 ? [] : (await sql<StreamRow>`select distinct on (payload->>'step_id') type, seq, payload, created_at
      from task_events where tenant_id = ${session.tenantId} and task_id = ${taskId} and type = 'step' and seq is not null
        and ${isStateRow} and payload->>'step_id' = any(${stepIds}::text[])
      order by payload->>'step_id', seq desc`.execute(tx)).rows;
    const latest = new Map(states.map((row) => [row.payload.step_id, row]));
    return taskStreamPage.parse({ items: page.map((row) => toStreamEvent(row, latest.get(row.payload.step_id))),
      has_more: rows.length > query.limit });
  }

  // ---- Level raises ---------------------------------------------------------------------------------------

  async requestRaise(tx: DbTransaction, session: DbSession, task: TaskRow, event: { to_level: ActionLevel; reason: string }) {
    const from = ceilingOf(task);
    const deny = { outcome: 'denied' as const };
    const entry = entryKindOf(task);
    if (task.status !== 'running' || task.handoff.parent_task_id || !raiseEntryKinds.has(entry) || !task.claimed_by_bridge) {
      return deny;
    }
    // Started at A0, the limit of the task that sent the card out.
    if (entry === 'dispatch' && task.handoff.action_level === 'A0') return deny;
    if (actionLevelRank[event.to_level] > actionLevelRank[dmMaxRaise] || actionLevelRank[event.to_level] <= actionLevelRank[from]) return deny;
    const found = await this.o.access.confirmedLevelOf(tx, session, task.agent_id);
    if (!found || !useAllows(found.level, event.to_level)) return deny;
    const open = (await sql<{ to_level: ActionLevel }>`select to_level from level_raises where tenant_id = ${session.tenantId}
      and task_id = ${task.id} and status = 'pending'`.execute(tx)).rows.at(0);
    if (open) return open.to_level === event.to_level ? { outcome: 'pending' as const } : deny;
    const id = 'lvr_' + randomUUID();
    await sql`insert into level_raises (id, tenant_id, task_id, agent_id, origin_user_id, from_level, to_level, abilities,
        reason, requested_by_bridge)
      values (${id}, ${session.tenantId}, ${task.id}, ${task.agent_id}, ${session.userId}, ${from}, ${event.to_level},
        ${JSON.stringify(levelRaiseAbilities[event.to_level] ?? [])}::jsonb, ${cutText(event.reason, 1000)}, ${task.claimed_by_bridge})`
      .execute(tx);
    await this.audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'level_raise.requested', objectId: id,
      metadata: { task_id: task.id, from_level: from, to_level: event.to_level },
    });
    await this.o.staffSay(tx, session, 'staff', '這件工作想把動作上限從 ' + from + ' 放寬到 ' + event.to_level
      + '，請在卡片上決定。', { task_id: task.id, request_id: task.request_id, ...this.o.dmOf(task) });
    await this.o.notice(tx, session, 'level_raise.requested', id);
    return { outcome: 'pending' as const };
  }

  async decideRaise(tx: DbTransaction, session: DbSession, id: string, decision: 'approve' | 'reject',
    via: 'button' | 'reaction' = 'button', proof?: string) {
    const taskId = (await sql<{ task_id: string }>`select task_id from level_raises where tenant_id = ${session.tenantId}
      and id = ${id} and origin_user_id = ${session.userId}`.execute(tx)).rows.at(0)?.task_id;
    if (!taskId) throw new ApiError('NOT_FOUND');
    const task = await readTaskRow(tx, session, taskId, true);
    const card = (await sql<LevelRaiseRow>`select * from level_raises where tenant_id = ${session.tenantId} and id = ${id}
      and origin_user_id = ${session.userId} for update`.execute(tx)).rows.at(0);
    if (!card) throw new ApiError('NOT_FOUND');
    if (card.status !== 'pending') throw new ApiError('CONFLICT');
    // A raise is decided with the card's buttons only; a reaction decides nothing either way.
    if (via !== 'button') throw new ApiError('BAD_REQUEST', raiseNeedsButton);
    if (decision === 'approve') {
      await requireDesktopProof(tx, session, { kind: 'approval', id, answer: 'approve', issuedAt: card.created_at }, proof);
    }
    let status: 'approved' | 'rejected' = decision === 'approve' ? 'approved' : 'rejected';
    let conflict = false;
    if (status === 'approved') {
      const found = task ? await this.o.access.confirmedLevelOf(tx, session, task.agent_id) : null;
      const usable = Boolean(found && useAllows(found.level, card.to_level));
      const sameRun = task?.status === 'running' && task.claimed_by_bridge !== null && task.claimed_by_bridge === card.requested_by_bridge;
      const higher = task ? actionLevelRank[card.to_level] > actionLevelRank[ceilingOf(task)] : false;
      if (!usable || !sameRun || !higher) {
        status = 'rejected';
        conflict = true;
      }
    }
    await sql`update level_raises set status = ${status}, decided_at = now() where tenant_id = ${session.tenantId}
      and id = ${id}`.execute(tx);
    if (status === 'approved' && task) {
      await sql`update agent_tasks set action_ceiling = ${card.to_level}, updated_at = now()
        where tenant_id = ${session.tenantId} and id = ${task.id}`.execute(tx);
      await this.o.notice(tx, session, 'task.updated', task.id);
    }
    await this.audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'level_raise.decided', objectId: id,
      metadata: { task_id: card.task_id, from_level: card.from_level, to_level: card.to_level, status, via },
    });
    await this.o.notice(tx, session, 'level_raise.decided', id);
    const decided = await readLevelRaise(tx, session, id);
    if (!decided) throw new Error('Decided level raise is not readable');
    return { card: decided, conflict };
  }

  async raises(tx: DbTransaction, session: DbSession, status?: LevelRaise['status']) {
    // Cards of tasks that ended without a status change through setStatus (none expected) are not shown as pending.
    const rows = (await sql<LevelRaiseRow>`select r.* from level_raises r where r.tenant_id = ${session.tenantId}
      and r.origin_user_id = ${session.userId} ${status ? sql`and r.status = ${status}` : sql``}
      order by r.created_at desc limit 100`.execute(tx)).rows;
    return levelRaiseList.parse({ items: rows.map(toLevelRaise) });
  }

  /** Heartbeat: decided cards of tasks this Bridge is running, once each. */
  async deliverRaises(tx: DbTransaction, session: DbSession, bridgeId: string) {
    return (await sql<{ task_id: string; status: 'approved' | 'rejected'; action_ceiling: ActionLevel }>`update level_raises r
        set delivered_at = now()
      from agent_tasks t, handoffs h
      where r.tenant_id = ${session.tenantId} and t.tenant_id = r.tenant_id and t.id = r.task_id
        and h.tenant_id = t.tenant_id and h.id = t.handoff_id and t.claimed_by_bridge = ${bridgeId}
        and t.status = 'running' and r.requested_by_bridge = ${bridgeId}
        and r.status in ('approved', 'rejected') and r.delivered_at is null
      returning r.task_id, r.status, coalesce(t.action_ceiling, h.body->>'action_level') as action_ceiling`.execute(tx)).rows
      .map((row) => ({ task_id: row.task_id, decision: row.status === 'approved' ? 'approve' as const : 'reject' as const,
        action_ceiling: row.action_ceiling }));
  }

  // ---- 補充指示 -------------------------------------------------------------------------------------------

  /**
   * POST dmApiPaths.instructions. live: the running engine takes it (Claude streaming input), or the next claim
   * includes it. restart: the run is on Codex, which cannot take input mid-run: the task goes back to the queue
   * and runs again with every instruction so far.
   */
  async instruct(tx: DbTransaction, session: DbSession, taskId: string, body: string) {
    const task = await readTaskRow(tx, session, taskId, true);
    if (task?.origin_user_id !== session.userId) throw new ApiError('NOT_FOUND');
    if (isFinal(task.status)) throw new ApiError('CONFLICT');
    this.o.refuseSecret(body, keyRefusalMessages.sent);
    const restart = task.status === 'running' && task.runtime === 'bridge' && task.engine === 'codex';
    const delivery = restart ? 'restart' as const : 'live' as const;
    if (restart) {
      await this.o.lockWaitChannel(tx, session, task);
      await this.o.lockDependents(tx, session, [task.id]);
    }
    const id = 'ins_' + randomUUID();
    await sql`insert into task_instructions (id, tenant_id, task_id, origin_user_id, body, delivery)
      values (${id}, ${session.tenantId}, ${task.id}, ${session.userId}, ${body}, ${delivery})`.execute(tx);
    await this.audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'task.instruction_added', objectId: id,
      metadata: { task_id: task.id, delivery },
    });
    const dmAgent = task.handoff.entry?.kind === 'agent_dm' ? task.handoff.entry.agent_id : undefined;
    const refs = { task_id: task.id, request_id: task.request_id, ...(dmAgent && { agent_id: dmAgent }) };
    await this.o.staffSay(tx, session, 'user', '補充指示：' + body, refs);
    if (restart) {
      const hold = task.claimed_by_bridge;
      await this.o.setStatus(tx, session, task, await this.o.resumeStatus(tx, session), { claimed_by_bridge: null });
      await sql`update agent_tasks set restart_hold = ${hold}, restart_hold_at = now()
        where tenant_id = ${session.tenantId} and id = ${task.id}`.execute(tx);
      await this.o.staffSay(tx, session, 'staff', 'Codex 不能在執行中接收補充指示：已停止這次執行，帶著新的指示重新開始。', refs);
    }
    const updated = await readTaskRow(tx, session, task.id);
    if (!updated) throw new Error('Instructed task is not readable');
    const [view] = await maskTasks(tx, session, this.o.access, [toTask(updated, session)]);
    return instructionResult.parse({ id, delivery, task: view });
  }

  /** Heartbeat: instructions for tasks this Bridge is running, once each. */
  async deliverInstructions(tx: DbTransaction, session: DbSession, bridgeId: string) {
    return (await sql<{ task_id: string; id: string; body: string }>`update task_instructions i set delivered_at = now()
      from agent_tasks t where i.tenant_id = ${session.tenantId} and t.tenant_id = i.tenant_id and t.id = i.task_id
        and t.claimed_by_bridge = ${bridgeId} and t.status in ('running', 'awaiting_approval') and i.delivered_at is null
      returning i.task_id, i.id, i.body`.execute(tx)).rows;
  }
}

// ---- Session routes -------------------------------------------------------------------------------------------

const legacyDmSend = staffRequest.extend({ action_level: actionLevel.default('A0'), retry_of: TaskId.optional() });

function readDmSend(value: unknown): DmSendInput {
  const parsed = dmSend.safeParse(value);
  if (parsed.success) return parsed.data;
  const legacy = legacyDmSend.safeParse(value);
  if (!legacy.success) throw new ApiError('BAD_REQUEST');
  const { body, action_level: action, data_level: data, context, client_key: key, retry_of: retry } = legacy.data;
  const read = dmSend.safeParse({ body, advanced: { action_level: action, data_level: data, context }, client_key: key, retry_of: retry });
  if (!read.success) throw new ApiError('BAD_REQUEST');
  return read.data;
}

export function dmRoutes({ dm, orchestrator: o, limiter, readLimiter, uploadLimiter, withDenialAudit, retentionDays }: {
  dm: AgentDm; orchestrator: Orchestrator; limiter: RateLimiter; readLimiter: RateLimiter; uploadLimiter: RateLimiter;
  withDenialAudit: WithDenialAudit; retentionDays: number;
}) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const takeSlot = (session: DbSession) => {
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  const agentParam = (value: string | undefined) => {
    const id = AgentId.safeParse(value);
    if (!id.success) throw new ApiError('NOT_FOUND');
    return id.data;
  };
  const strip = (path: string) => path.slice('/api'.length);
  const need = (value: string | undefined) => {
    if (!value) throw new ApiError('NOT_FOUND');
    return value;
  };

  routes.get(strip(dmApiPaths.limits(':agentId')), async (c) => {
    const session = c.get('session');
    const agentId = agentParam(c.req.param('agentId'));
    return c.json(await o.run(session, (tx) => dm.limits(tx, session, agentId)));
  });

  routes.get(strip(dmApiPaths.pastAgents), async (c) => {
    const session = c.get('session');
    return c.json(await o.run(session, (tx) => dm.pastAgents(tx, session)));
  });

  routes.get(strip(dmApiPaths.messages(':agentId')), async (c) => {
    const session = c.get('session');
    const agentId = agentParam(c.req.param('agentId'));
    const query = staffMessageListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    return c.json(await o.run(session, (tx) => dm.thread(tx, session, agentId, query.data)));
  });

  routes.post(strip(dmApiPaths.messages(':agentId')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const agentId = agentParam(c.req.param('agentId'));
    const input = readDmSend(await readBody(c.req.raw));
    const { message, task, view, received } = await o.run(session, async (tx) => {
      const sent = await dm.send(tx, session, agentId, input);
      const [masked] = await maskTasks(tx, session, o.access, [toTask(sent.task, session)]);
      return { ...sent, view: masked };
    });
    if (task.runtime === 'cloud' && task.status === 'queued') o.cloud.start(session, task.id);
    if (input.conversation === 'new' && !received) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const failed = await o.run(session, async (tx) => { await dm.endGrants(tx, session, agentId); })
          .then(() => null, (error: unknown) => error instanceof Error ? error.message : String(error));
        if (failed === null) break;
        console.warn(`[dm] could not end the grants of the conversation before (try ${String(attempt)} of 2): ${failed}`);
      }
    }
    return c.json({ ...dmSendResult.parse({ message, task: view }), tasks: [view] }, received ? 200 : 201);
  });

  routes.post(strip(dmApiPaths.attachments(':agentId')), async (c) => {
    const session = c.get('session');
    if (!uploadLimiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const agentId = agentParam(c.req.param('agentId'));
    const length = Number(c.req.header('content-length') ?? 'NaN');
    if (!Number.isFinite(length)) throw new ApiError('BAD_REQUEST');
    if (length > attachmentUploadMaxBytes) throw new ApiError('PAYLOAD_TOO_LARGE');
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'multipart/form-data') throw new ApiError('BAD_REQUEST');
    let form: FormData;
    try {
      form = await c.req.raw.formData();
    } catch {
      throw new ApiError('BAD_REQUEST');
    }
    const file = form.get('file');
    const level = dataLevelSchema.safeParse(form.get('data_level') ?? 'internal');
    if (!(file instanceof File) || !level.success || !attachmentName.safeParse(file.name).success) throw new ApiError('BAD_REQUEST');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const record = await o.run(session, (tx) => dm.upload(tx, session, agentId, { name: file.name, type: file.type, bytes }, level.data));
    return c.json(record, 201);
  });

  routes.get(strip(dmApiPaths.attachmentRetention), (c) =>
    c.json(attachmentRetention.parse({ sent_days: retentionDays, unsent_hours: attachmentUnsentHours })));

  routes.get(strip(dmApiPaths.attachment(':id')), async (c) => {
    const session = c.get('session');
    if (!readLimiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = AttachmentId.safeParse(c.req.param('id'));
    if (!id.success) throw new ApiError('NOT_FOUND');
    const file = await withDenialAudit(session, { kind: 'attachment', id: id.data },
      () => o.run(session, (tx) => dm.download(tx, session, id.data)));
    return c.body(file.bytes, 200, file.headers);
  });

  routes.delete(strip(dmApiPaths.attachment(':id')), async (c) => {
    const session = c.get('session');
    const id = need(c.req.param('id'));
    await o.run(session, (tx) => dm.remove(tx, session, id));
    return c.body(null, 204);
  });

  routes.post(strip(dmApiPaths.instructions(':id')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = need(c.req.param('id'));
    const input = taskInstruction.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    return c.json(await o.run(session, (tx) => dm.instruct(tx, session, id, input.data.body)), 202);
  });

  routes.get(strip(dmApiPaths.events(':id')), async (c) => {
    const session = c.get('session');
    const id = need(c.req.param('id'));
    const query = taskStreamQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    return c.json(await o.run(session, (tx) => dm.streamPage(tx, session, id, query.data)));
  });

  routes.get(dmApiPaths.levelRaises.slice('/api'.length), async (c) => {
    const session = c.get('session');
    const status = c.req.query('status');
    if (status !== undefined && !['pending', 'approved', 'rejected', 'expired'].includes(status)) throw new ApiError('BAD_REQUEST');
    return c.json(await o.run(session, (tx) => dm.raises(tx, session, status as LevelRaise['status'] | undefined)));
  });

  routes.post(strip(dmApiPaths.decideLevelRaise(':id')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = need(c.req.param('id'));
    const input = levelRaiseDecision.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const { card, conflict } = await o.run(session, (tx) => dm.decideRaise(tx, session, id, input.data.decision, input.data.via,
      input.data.desktop_proof));
    if (conflict) throw new ApiError('CONFLICT', '工作已結束、換了執行的電腦，或你已不能交辦這個 Agent：放寬未生效。');
    return c.json(card);
  });

  return routes;
}
