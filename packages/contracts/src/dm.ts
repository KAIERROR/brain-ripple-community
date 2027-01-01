import { z } from 'zod';

import { finalTaskStatuses, handoffContext, staffMessageRecord, taskRecord } from './a2a.ts';
import type { TaskStatus } from './a2a.ts';
import { AttachmentId, attachmentMaxBytes, attachmentName, attachmentType, attachmentUploadMaxBytes } from './attachments.ts';
import { StepId, stepReason, stepState, stepWaitingFor } from './bridge.ts';
import type { StepReason, StepState } from './bridge.ts';
import { messageRemovalReason } from './chat.ts';
import { desktopProof } from './desktop.ts';
import { AgentId, ApprovalId, ClientKey, TaskId, UserId } from './ids.ts';
import { SkillId } from './skills.ts';
import { actionLevel, actionLevelRank, dataLevel, dataLevelRank, defaultActionCeiling, entryCeiling, useLevel } from './policy.ts';
import type { ActionLevel, DataLevel, UseLevel } from './policy.ts';
import { cutText } from './text.ts';

const timestamp = z.iso.datetime({ offset: true });

export const LevelRaiseId = z.string().regex(/^lvr_[A-Za-z0-9_-]{1,64}$/);
export type LevelRaiseId = z.infer<typeof LevelRaiseId>;
export const InstructionId = z.string().regex(/^ins_[A-Za-z0-9_-]{1,64}$/);
export type InstructionId = z.infer<typeof InstructionId>;

// ---- Automatic limits ------------------------------------------------------
/** The highest action limit a DM task starts with; anything above is a level raise (A2) or an A3 card. */
export const dmDefaultActionCeiling: ActionLevel = defaultActionCeiling.agent_dm;
/** The highest limit a raise can reach. A3 is never a limit: one approval card per A3 action. */
export const dmMaxRaise: ActionLevel = 'A2';

export const lowerAction = (a: ActionLevel, b: ActionLevel): ActionLevel => actionLevelRank[a] <= actionLevelRank[b] ? a : b;
export const lowerData = (a: DataLevel, b: DataLevel): DataLevel => dataLevelRank[a] <= dataLevelRank[b] ? a : b;
export const higherData = (a: DataLevel, b: DataLevel): DataLevel => dataLevelRank[a] >= dataLevelRank[b] ? a : b;

/** Default action limit of a DM task: min(A1, the asker's use level). Ask-only → A0. */
export function dmDefaultAction(use: UseLevel): ActionLevel {
  return entryCeiling('agent_dm', use);
}

/**
 * Data level of a new DM task: the highest of the base and the parts (attachments, background), where the base is
 * internal, or `ceiling` when that is lower (a guest asking a public-only agent). `ceiling` = min(asker, every
 * agent on the chain). `null` when a part is above the ceiling: the message is refused before a task exists.
 */
export function dmDataLevel(ceiling: DataLevel, parts: readonly DataLevel[]): DataLevel | null {
  const wanted = parts.reduce(higherData, lowerData('internal', ceiling));
  return dataLevelRank[wanted] <= dataLevelRank[ceiling] ? wanted : null;
}

export function dmMessageDataLevel(ceiling: DataLevel, parts: readonly DataLevel[], advanced?: DataLevel):
  { level: DataLevel } | { refusal: 'override_raises' | 'data_level_too_high' } {
  const automatic = dmDataLevel(ceiling, parts);
  if (!automatic) return { refusal: 'data_level_too_high' };
  if (!advanced) return { level: automatic };
  if (dataLevelRank[advanced] > dataLevelRank[automatic]) return { refusal: 'override_raises' };
  if (parts.some(part => dataLevelRank[part] > dataLevelRank[advanced])) return { refusal: 'data_level_too_high' };
  return { level: advanced };
}

// GET dmApiPaths.limits(agentId) → dmLimits. What A1, A7 and A9 show before anything is sent.
export const dmLimits = z.object({
  /** assign: the asker may give this agent work. ask: questions only (A9: no action options). */
  mode: z.enum(['assign', 'ask']),
  my_use: useLevel,
  /** Automatic action limit for a new message (dmDefaultAction). */
  action_level: actionLevel,
  /** The highest data level this conversation may use: min(asker, the agent's position). */
  max_data_level: dataLevel,
  /** Automatic data level before attachments or a background (internal, or max_data_level when lower). */
  data_level: dataLevel,
  history_data_level: dataLevel.optional(),
  /** Whether a running task may ask to go up to A2 (false for ask-only askers). */
  can_raise: z.boolean(),
});
export type DmLimits = z.infer<typeof dmLimits>;

export const dmAdvanced = z.strictObject({
  action_level: actionLevel.optional(),
  data_level: dataLevel.optional(),
  /** Background channel or messages (by reference, compiled with the asker's permissions). Default: none. */
  context: handoffContext.optional(),
});
export const dmReplyMax = 8000;
export const dmCutNotice = '\n\n……內容過長，完整結果請看工作。';
/** A reply over the direct message limit ends with dmCutNotice instead of being cut silently. */
export function dmReply(text: string) {
  return text.length <= dmReplyMax ? text : cutText(text, dmReplyMax - dmCutNotice.length) + dmCutNotice;
}
export const dmMaxAttachments = 5;
export const dmSend = z.strictObject({
  body: z.string().trim().min(1).max(8000),
  /** Uploaded with dmApiPaths.attachments, status ready, by the same person. */
  attachment_ids: AttachmentId.array().max(dmMaxAttachments).default([]),
  /** continue: earlier turns of this DM are context. new: 「＋ 新對話」, this message starts a fresh context. */
  conversation: z.enum(['continue', 'new']).default('continue'),
  advanced: dmAdvanced.optional(),
  skill_id: SkillId.optional(),
  /** The same key again: the message already received comes back (200), or 409 SENT_DIFFERENTLY when it is not the same. */
  client_key: ClientKey.optional(),
  /** Another attempt at this task (「重試」). While an attempt made with this has not ended, that one comes back (200), or 409 when this is not the same. */
  retry_of: TaskId.optional(),
}).refine((message) => !(message.client_key && message.retry_of), { message: 'client_key or retry_of, not both' });
export type DmSend = z.input<typeof dmSend>;

/** Why a message was refused before any task existed (400 with this code in `error.message` details). */
export const dmRefusal = z.enum([
  'data_level_too_high', // attachments or background above min(asker, agent)
  'override_raises', // 「進階」 tried to go above the automatic limit
  'attachment_not_ready', // an attachment is missing, rejected, someone else's or already used
  'not_allowed', // the asker may not use this agent at all (normally 404 instead)
]);
export const dmRefusalMessages: Record<z.infer<typeof dmRefusal>, string> = {
  data_level_too_high: '附檔或背景資料的等級高於你和這個 Agent 都讀得到的上限，沒有送出。',
  override_raises: '進階選項只能調低，不能高於自動判斷的上限。',
  attachment_not_ready: '有附檔還沒上傳完成或已被拒，請移除後再送。',
  not_allowed: '你不能使用這個 Agent。',
};

export const attachmentStatus = z.enum(['ready', 'rejected', 'removed']);
export const attachmentRejection = z.enum(['too_large', 'type', 'empty', 'data_level']);
export const attachmentRejectionMessages: Record<z.infer<typeof attachmentRejection>, string> = {
  too_large: '檔案超過單檔上限。',
  type: '只能附文字、Markdown、PDF 或圖片。',
  empty: '檔案是空的。',
  data_level: '檔案等級高於這段對話可用的上限。',
};
// A ready attachment has the type detected from its content (attachments.ts attachmentTypeOf) and at most
// attachmentMaxBytes; a rejected one is not stored and reports the declared type and the received size.
export const attachmentRecord = z.object({
  id: AttachmentId,
  owner_id: UserId,
  agent_id: AgentId,
  name: attachmentName,
  mime_type: z.string().max(100),
  size: z.number().int().nonnegative().max(attachmentUploadMaxBytes),
  data_level: dataLevel,
  status: attachmentStatus,
  rejection: attachmentRejection.nullable(),
  /** Set once the attachment is sent with a message; it then belongs to that task and cannot be reused. */
  task_id: TaskId.nullable(),
  created_at: timestamp,
}).refine(record => record.status === 'rejected'
  ? record.rejection !== null && record.task_id === null
  : record.status === 'removed'
    ? record.rejection === null && record.size === 0 && record.task_id !== null && record.name === taskRemovedLabel
    : record.rejection === null && record.size > 0 && record.size <= attachmentMaxBytes
      && attachmentType.safeParse(record.mime_type).success,
'ready: detected type, 1 byte to 10 MiB; rejected: a reason; removed: a sent file, no bytes, the label');
export type Attachment = z.infer<typeof attachmentRecord>;

export const dmMessageExtra = {
  attachments: attachmentRecord.array().max(dmMaxAttachments).optional(),
  /** true on the first message of a 「＋ 新對話」 context. */
  context_start: z.boolean().optional(),
};

// GET dmApiPaths.messages(agentId) uses the staffMessageListQuery cursor and returns dmThreadPage.
export const dmThreadMessage = staffMessageRecord.extend(dmMessageExtra);
export type DmThreadMessage = z.infer<typeof dmThreadMessage>;
export const dmThreadPage = z.object({ items: dmThreadMessage.array(), has_more: z.boolean() });

export const dmSendResult = z.object({
  message: dmThreadMessage,
  /** The one task this message created (DM: never a fan-out). */
  task: taskRecord,
});
export type DmSendResult = z.infer<typeof dmSendResult>;

export {
  AttachmentId, attachmentDownloadHeaders, attachmentExtension, attachmentFileName, attachmentMaxBytes, attachmentName,
  attachmentNameMaxBytes, attachmentRetention, attachmentRetentionDefaultDays, attachmentRetentionMaxDays, attachmentType,
  attachmentTypeOf, attachmentTypes, attachmentUnsentHours, attachmentUploadMaxBytes,
} from './attachments.ts';
export type { AttachmentRetention, AttachmentType } from './attachments.ts';

// ---- Raising the limit while running (level raise card) ----------------------
// The agent asks through its Bridge (bridge.ts level_raise_request). The card goes to the original asker only.
// On approve the server re-checks: the asker still has assign on the agent, neither is excluded, the task is still
// running, and the request came from the task's current Bridge. Any failure → 409 and the card ends `rejected`.
// The raise lives on this task only (taskRecord.action_ceiling); follow-ups, queued messages and existing
// sub-tasks keep their own limit. Request, approve, reject and expiry are all audited.
export const levelRaiseStatus = z.enum(['pending', 'approved', 'rejected', 'expired']);
export const levelRaiseRecord = z.object({
  id: LevelRaiseId,
  task_id: TaskId,
  agent_id: AgentId,
  origin_user_id: UserId,
  from_level: actionLevel,
  /** Never above dmMaxRaise. */
  to_level: actionLevel,
  /** What the raise adds, written by the server (levelRaiseAbilities), never by the agent. */
  abilities: z.string().max(100).array().max(10),
  /** The agent's own words. Show as the agent's statement, plain text (AgentText). */
  reason: z.string().max(1000),
  status: levelRaiseStatus,
  decided_at: timestamp.nullable(),
  created_at: timestamp,
});
export type LevelRaise = z.infer<typeof levelRaiseRecord>;
export const levelRaiseAbilities: Readonly<Partial<Record<ActionLevel, readonly string[]>>> = {
  A2: ['在頻道發文', '交給其他 Agent', '建立或更新工作項目'],
};
export const levelRaiseDecision = z.strictObject({
  decision: z.enum(['approve', 'reject']),
  via: z.enum(['button', 'reaction']).default('button'),
  desktop_proof: desktopProof.optional(),
});
/** A raise sent as a reaction is refused with this; only the card's buttons decide it. */
export const raiseNeedsButton = '放寬要按卡片上的按鈕決定，表情回應不算。';
export const levelRaiseList = z.object({ items: levelRaiseRecord.array() });

export const taskInstruction = z.strictObject({ body: z.string().trim().min(1).max(4000) });
export const instructionResult = z.object({
  id: InstructionId,
  delivery: z.enum(['live', 'restart']),
  task: taskRecord,
});
export type InstructionResult = z.infer<typeof instructionResult>;

export const taskStreamEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('step'), seq: z.number().int().positive(), label: z.string().max(200), at: timestamp,
    // The latest state is part of the step. Absent: a Bridge that does not report it.
    step_id: StepId.optional(), state: stepState.optional(), reason: stepReason.optional(),
    waiting_for: stepWaitingFor.optional(), approval_id: ApprovalId.optional(), state_at: timestamp.optional(),
    /** seq of the latest state: a client that already has the step takes the state with the larger one. */
    state_seq: z.number().int().positive().optional(),
  }),
  z.object({ type: z.literal('text_delta'), seq: z.number().int().positive(), text: z.string().max(20000), at: timestamp }),
]);
export type TaskStreamEvent = z.infer<typeof taskStreamEvent>;
export const taskStreamQuery = z.strictObject({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export const taskStreamPage = z.object({ items: taskStreamEvent.array(), has_more: z.boolean() });
/** What to draw. No state (older Bridge, or its last report never came): null, drawn as 「·」, never as done. */
export function shownStepState(state: StepState | undefined, task: TaskStatus): StepState | null {
  if (state === undefined) return null;
  if (state !== 'running' && state !== 'waiting') return state;
  if (task === 'succeeded') return null;
  return finalTaskStatuses.includes(task) ? 'interrupted' : state;
}
/** The sentence for each reason code. not_allowed does not say which setting or limit it was. */
export const stepReasonLabels: Readonly<Record<StepReason, string>> = {
  rejected: '你沒有同意這一步。',
  not_allowed: '目前的權限或設定不允許這個動作。',
  too_long: '這個動作沒辦法在核准卡上完整顯示，所以沒有執行。',
  taken_over: '有人接手瀏覽器，這一步停下來了。',
  tool_error: '工具執行失敗，詳細訊息只留在執行工作的那台電腦。',
};

export const taskRemovedLabel = '已由管理員移除';
export const taskRemovalCreate = z.strictObject({ reason: messageRemovalReason });
export const taskRemovalRecord = z.strictObject({
  target: z.enum(['output', 'attachment']),
  task_id: TaskId,
  attachment_id: AttachmentId.nullable(),
  reason: messageRemovalReason,
  removed_by: UserId,
  removed_at: timestamp,
  /** A runner of a task still open already had the removed file, or the instructions the removed output's Agent handed
   *  to it: they cannot be taken back; the asker got a notice. */
  sent_to_open_task: z.boolean(),
});
export type TaskRemoval = z.infer<typeof taskRemovalRecord>;
/** Left for the asker when a removed attachment had already reached the runner of a task still open. */
export const taskRemovedAttachmentSentNotice = (core: string) => `這個附檔已經送給執行端，收不回來；需要時請${core}用「停止」。`;
/** Left for the asker when the Agent had handed part of the work to another task that a runner still works on. */
export const taskRemovedHandoffSentNotice = (core: string) => `它交給其他 Agent 的工作還在執行，交出去的內容收不回來；需要時請${core}用「停止」。`;
/** Left for the asker when the removed output's Agent had sent out dispatch cards: their words are cleared, not the cards. */
export const taskRemovedCardsNotice = (core: string) => `它派出的派工卡，文字也一起清掉了。卡片沒有取消，還在進行的可能要你取消或重新派；卡片開出的工作可能還有副本，需要時請${core}到那件工作分別移除。`;

export const dmPastAgentMax = 50;
export const dmPastAgent = z.object({ agent_id: AgentId, last_message_at: timestamp });
export type DmPastAgent = z.infer<typeof dmPastAgent>;
export const dmPastAgentList = z.object({ items: dmPastAgent.array().max(dmPastAgentMax) });

export const dmApiPaths = {
  limits: (agentId: string) => `/api/agents/${agentId}/direct-messages/limits`, // GET → dmLimits
  pastAgents: '/api/direct-messages/past-agents',
  // GET staffMessageListQuery → dmThreadPage; POST dmSend → 201 dmSendResult
  messages: (agentId: string) => `/api/agents/${agentId}/direct-messages`,
  attachments: (agentId: string) => `/api/agents/${agentId}/attachments`, // POST multipart → 201 attachmentRecord
  // GET → bytes with attachmentDownloadHeaders (attachment, nosniff, CSP sandbox); DELETE (unsent only) → 204
  attachment: (attachmentId: string) => `/api/attachments/${attachmentId}`,
  attachmentRetention: '/api/attachment-retention',
  stop: (taskId: string) => `/api/tasks/${taskId}/cancel`, // same as agentApiPaths.cancelTask
  instructions: (taskId: string) => `/api/tasks/${taskId}/instructions`, // POST taskInstruction → 202 instructionResult
  events: (taskId: string) => `/api/tasks/${taskId}/events`, // GET taskStreamQuery → taskStreamPage
  levelRaises: '/api/level-raises', // GET ?status=pending → levelRaiseList (mine)
  decideLevelRaise: (raiseId: string) => `/api/level-raises/${raiseId}`, // POST levelRaiseDecision → levelRaiseRecord
  removeOutput: (taskId: string) => `/api/tasks/${taskId}/output-removal`,
  removeAttachment: (attachmentId: string) => `/api/attachments/${attachmentId}/removal`,
} as const;

export const slashCommands = [
  { name: 'stop', usage: '/stop', description: '停止目前的工作' },
  { name: 'status', usage: '/status', description: '查看目前工作的狀態' },
  { name: 'skill', usage: '/skill <名稱>', description: '這一則使用指定的技能' },
  { name: 'level', usage: '/level', description: '查看目前的動作上限與資料等級' },
] as const;
export type SlashCommandName = (typeof slashCommands)[number]['name'];
export type SlashCommand =
  | { kind: 'command'; name: SlashCommandName; arg: string }
  | { kind: 'unknown'; name: string };

/** `null` when the text is not a command (does not start with `/`, or starts with `//` to send a literal slash). */
export function parseSlashCommand(text: string): SlashCommand | null {
  const match = /^\/([^\s/]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const name = (match[1] ?? '').toLowerCase();
  const arg = (match[2] ?? '').trim();
  const known = slashCommands.find(command => command.name === name);
  if (!known) return { kind: 'unknown', name };
  if (known.name === 'skill' ? !arg : arg) return { kind: 'unknown', name };
  return { kind: 'command', name: known.name, arg };
}

export const approvalReactions = { '✅': 'approve', '❌': 'reject' } as const;
