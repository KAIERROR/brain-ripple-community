import { z } from 'zod';

import {
  AgentId, ApprovalId, InputAgentId, BridgeId, ChannelId, ClientKey, DispatchCardId, HandoffId, MessageId, NotificationId, RequestId,
  RunId, SourceId, StaffPlanId, TaskId, TenantId, UserId, WorkItemId,
} from './ids.ts';
import { actionLevel, aiAccountKind, dataLevel, maxFanOut, maxHops, maxTasksPerRequest } from './policy.ts';
import { engineId } from './agents.ts';
import { computerUseRequest, desktopProof, McpChangeId, mcpAcceptChange, mcpAcceptedTool, McpServerKey } from './desktop.ts';
import { notificationKind, notificationRecord } from './notifications.ts';
import { SkillId } from './skills.ts';
import { approvalDetailMax } from './text.ts';

const timestamp = z.iso.datetime({ offset: true });

// ---- Fixed handoff JSON (version 1) --------------------------------------
// Built by the server. Clients and runners never supply origin_user_id or chain: the server derives them
// from the session (person → 幕僚) or from the parent task (agent → agent).
export const chainLink = z.object({ kind: z.enum(['user', 'agent']), id: z.union([UserId, AgentId]) });

export const handoffTask = z.strictObject({
  title: z.string().trim().min(1).max(200),
  instructions: z.string().trim().min(1).max(8000),
  expected_output: z.string().trim().max(2000).default(''),
  due_at: timestamp.optional(),
});

// Context is passed by reference only. The receiving side compiles content with the original asker's
// permissions, so a handoff can never widen what an agent may read.
export const handoffContext = z.strictObject({
  channel_id: ChannelId.optional(),
  topic: z.string().max(60).optional(),
  message_ids: MessageId.array().max(50).default([]),
  work_item_id: WorkItemId.optional(),
  source_ids: SourceId.array().max(50).default([]),
});

export const taskEntry = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('channel'), channel_id: ChannelId, topic: z.string().max(60), message_id: MessageId }),
  z.object({ kind: z.literal('agent_dm'), agent_id: AgentId }),
  // Opened by the server for the Agent that holds this dispatch card, for the card's asker.
  z.object({ kind: z.literal('dispatch'), card_id: DispatchCardId }),
]);

export const handoff = z.object({
  version: z.literal(1),
  id: HandoffId,
  tenant_id: TenantId,
  origin_user_id: UserId,
  chain: chainLink.array().min(2).max(maxHops + 1),
  hop: z.number().int().min(1).max(maxHops),
  to_agent_id: AgentId,
  action_level: actionLevel,
  data_level: dataLevel,
  task: handoffTask,
  context: handoffContext,
  entry: taskEntry.optional(),
  parent_task_id: TaskId.nullable(),
  request_id: RequestId,
  created_at: timestamp,
});
export type Handoff = z.infer<typeof handoff>;

export const staffRequest = z.strictObject({
  body: z.string().trim().min(1).max(8000),
  action_level: actionLevel.optional()
    .describe("Omitted: each agent's task starts at A1, or at A0 where the asker may only ask that agent. Send A0 to keep every task read-only."),
  data_level: dataLevel.optional(),
  context: handoffContext.default({ message_ids: [], source_ids: [] }),
  /** The same key again: the request already received comes back (200), or 409 SENT_DIFFERENTLY when it cannot be told to be the same. */
  client_key: ClientKey.optional(),
});

export const staffMessageRecord = z.object({
  id: z.string(),
  owner_id: UserId,
  agent_id: AgentId.nullable().optional(),
  role: z.enum(['user', 'staff']),
  body: z.string(),
  task_id: TaskId.nullable(),
  approval_id: ApprovalId.nullable(),
  request_id: RequestId.nullable().optional(),
  is_summary: z.boolean().optional(),
  plan_id: StaffPlanId.nullable().optional(),
  notification_id: NotificationId.nullable().optional(),
  notification: notificationRecord.nullable().optional(),
  // The daily digest: how many of each kind, and how many wait for the next one (0: nothing waits). Counts only; the
  // full list is GET /api/notifications. The text says the same for older pages.
  digest: z.object({
    counts: z.array(z.object({ kind: notificationKind, count: z.number().int().positive() })),
    more: z.number().int().nonnegative(),
  }).nullable().optional(),
  created_at: timestamp,
});
export type StaffMessage = z.infer<typeof staffMessageRecord>;
export const staffMessagePage = z.object({ items: staffMessageRecord.array(), has_more: z.boolean() });

// GET /api/staff/messages — the caller's own 幕僚 conversation only. Cursor by staff message id,
// ordered oldest → newest, same rules as chat messageListQuery (before: older page; after: catch-up).
export const staffMessageListQuery = z.strictObject({
  before: z.string().min(1).max(80).optional(),
  after: z.string().min(1).max(80).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).refine((q) => !(q.before && q.after), { message: 'before and after are exclusive' });

// POST /api/staff/requests → 201. `message` is the caller's own message; `tasks` are the tasks the request
// fanned out into (mention order), empty when the 幕僚 answers itself or refuses. `task` = tasks[0] ?? null,
// kept for older clients. When every task of a request with two or more tasks has ended, the 幕僚 posts one
// summary message carrying the request_id. The 幕僚's reply (and any refusal reason)
// arrives later as realtime `staff_message.created`; the caller's own message is also pushed to the
// caller's other connections, so clients de-duplicate by id.
export const staffRequestResult = z.object({
  message: staffMessageRecord,
  task: z.lazy(() => taskRecord).nullable(),
  tasks: z.lazy(() => taskRecord.array()),
  routing: z.enum(['mention', 'auto', 'asked_back', 'self', 'planning']).optional(),
});

const clipped = (max: number, min = 0) => z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '').trim() : value),
  z.string().min(min).max(max));
export const staffPlanProposal = z.object({
  targets: z.object({ agentId: AgentId, instructions: clipped(8000, 1) }).array().min(1).max(maxTasksPerRequest),
  level: actionLevel.optional(),
  summary: clipped(200).optional(),
});
export type StaffPlanProposal = z.infer<typeof staffPlanProposal>;

export const staffPlanStatus = z.enum(['planning', 'dispatched', 'proposed', 'confirmed', 'cancelled', 'expired',
  'fallback']);
export type StaffPlanStatus = z.infer<typeof staffPlanStatus>;
export const staffPlanFallbackReason = z.enum(['offline', 'no_feature', 'quota', 'timeout', 'engine_failed',
  'bad_format', 'no_target']);
export type StaffPlanFallbackReason = z.infer<typeof staffPlanFallbackReason>;

export const staffPlanRecord = z.object({
  id: StaffPlanId,
  request_id: RequestId,
  status: staffPlanStatus,
  // hidden: the agent is no longer one the owner may use; the card shows a placeholder, not its name.
  items: z.object({
    agent_id: AgentId, instructions: z.string().max(8000), level: actionLevel, hidden: z.literal(true).optional(),
  }).array().max(maxFanOut),
  level: actionLevel.nullable(),
  summary: z.string().max(200).nullable(),
  fallback_reason: staffPlanFallbackReason.nullable(),
  created_at: timestamp,
  expires_at: timestamp,
  decided_at: timestamp.nullable(),
  // The work it sent out.
  task_ids: TaskId.array().max(maxFanOut),
});
export type StaffPlanRecord = z.infer<typeof staffPlanRecord>;

export const staffPlanConfirm = z.strictObject({ level: actionLevel.optional() });
export const staffPlanConfirmResult = z.object({ plan: staffPlanRecord, tasks: z.lazy(() => taskRecord.array()) });
// POST agentApiPaths.staffPlanCancel(id), no fields (send {} or nothing; a body is not read) → 200 { plan }. Only a
// proposed card of the owner, not past its time (404, 409).
export const staffPlanCancelResult = z.object({ plan: staffPlanRecord });
// GET agentApiPaths.staffPlans → { items }, newest first, the caller's own only. since: made at or after.
export const staffPlanListQuery = z.strictObject({
  status: z.enum(['proposed']).optional(),
  since: timestamp.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const staffPlanList = z.object({ items: staffPlanRecord.array() });


export const taskStatus = z.enum([
  'queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'blocked_policy',
  'succeeded', 'failed', 'cancelled', 'stopped', 'awaiting_decision', 'on_hold',
]);
export type TaskStatus = z.infer<typeof taskStatus>;
export const finalTaskStatuses: readonly TaskStatus[] = ['blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped'];

export const taskErrorKind = z.enum([
  'quota', 'auth', 'missing', 'unsupported', 'blocked', 'other',
  'permission', 'hop_limit', 'data_policy', 'rejected', 'timeout',
  'loop', 'fanout_limit',
  'staff_plan_fallback',
  'auto_speak_off', 'guest_present', 'not_accepting', 'agent_paused', 'daily_limit', 'hourly_limit', 'thread_limit',
  'reply_closed', 'reply_depth', 'not_usable',
]);

export const taskRecord = z.object({
  id: TaskId,
  tenant_id: TenantId,
  request_id: RequestId,
  handoff: handoff,
  agent_id: AgentId,
  status: taskStatus,
  executor: z.object({
    runtime: z.enum(['bridge', 'cloud']),
    bridge_id: BridgeId.nullable(),
    engine: engineId.nullable(),
    account: aiAccountKind.nullable(),
    // The model actually used; differs from the agent's preference when the asker lacks it.
    model_used: z.string().nullable(),
  }),
  summary: z.string().nullable(),
  result: z.string().nullable(),
  error_kind: taskErrorKind.nullable(),
  error_message: z.string().nullable(),
  run_record_id: RunId.nullable(),
  created_at: timestamp,
  updated_at: timestamp,
  /** The task's current action limit. Starts at handoff.action_level (which never changes); a level raise the
   *  asker approved moves it up to A2 for this task only. action_request and handoff_request check this. */
  action_ceiling: actionLevel.optional(),
  /** The DM message that created this task, when it came from an Agent DM. */
  message_id: z.string().max(80).nullable().optional(),
  /** Short progress line for the task card (the latest step label). Asker only. */
  progress: z.string().max(200).nullable().optional(),
  context_deleted: z.boolean().optional(),
  context_note: z.string().max(200).nullable().optional(),
  hidden: z.literal(true).optional(),
  data_level: dataLevel.optional(),
  output_removed: z.boolean().optional(),
  /** This task may control the asker's Mac: it runs there now, and the app's Computer Use switch was on during it, in this
   *  run or an earlier one. It does not say that a step is happening. Only the original asker gets it; for anyone else the
   *  field is absent, not false. */
  computer_use_possible: z.boolean().optional(),
  taken_over_by: UserId.nullable().optional(),
  taken_over_from_user_id: UserId.nullable().optional(),
  /** When the task first ran, without the time it waited; null before that. Only the original asker gets this field and the
   *  next; for anyone else they are absent, not null. Both are null while `hidden` is set. */
  started_at: timestamp.nullable().optional(),
  /** When the Agent last reported a step, in this run or an earlier one. Text it writes does not move it. Null when there is
   *  none, or none is kept any more. An old time does not say that the Agent stopped. */
  last_step_at: timestamp.nullable().optional(),
  /** Whether the asker chose handoff.action_level, or it was the automatic one, and the skill the message named. Only the
   *  original asker gets these two; for anyone else, and while `hidden` is set, they are absent. */
  action_level_chosen: z.boolean().optional(),
  skill_id: SkillId.nullable().optional(),
});
export type AgentTask = z.infer<typeof taskRecord>;
export { hiddenAgentId, hiddenUserId } from './ids.ts';
export const hiddenTaskTitle = '交接';
export const hiddenTaskInstructions = '（已隱藏）';
export const taskList = z.object({ items: taskRecord.array() });
// GET /api/tasks → taskList: tasks whose ORIGINAL asker is the caller, newest first.
// state=open excludes finalTaskStatuses on the server (home 「Agent 工作」 uses this, so a long
// history cannot push open tasks past `limit`); state=final returns only finished ones.
// `status` and `state` are exclusive.
export const taskListQuery = z.strictObject({
  status: taskStatus.optional(),
  state: z.enum(['open', 'final']).optional(),
  agent_id: InputAgentId.optional(),
  request_id: RequestId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).refine((q) => !(q.status && q.state), { message: 'status and state are exclusive' });

export const taskTimelineParty = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user'), id: UserId }),
  z.strictObject({ kind: z.literal('agent'), id: AgentId }),
  z.strictObject({ kind: z.literal('hidden') }),
  z.strictObject({ kind: z.literal('member') }),
]);
export type TaskTimelineParty = z.infer<typeof taskTimelineParty>;
export const taskTimelineEntry = z.strictObject({
  task_id: TaskId.nullable(),
  hop: z.number().int().min(1).max(maxHops),
  /** Who handed it on: the previous link of the chain (the person, their 幕僚 or the Agent before). */
  from: taskTimelineParty,
  to: taskTimelineParty,
  status: taskStatus,
  created_at: timestamp,
  finished_at: timestamp.nullable(),
  summary: z.string().max(120).nullable(),
  /** The task the timeline was asked for. */
  current: z.boolean(),
});
export type TaskTimelineEntry = z.infer<typeof taskTimelineEntry>;
export const taskTimeline = z.strictObject({
  task_id: TaskId,
  items: taskTimelineEntry.array().min(1).max(100),
});
export type TaskTimeline = z.infer<typeof taskTimeline>;
export const taskTimelineHiddenLabel = '交給一位你看不到的 Agent';
export const taskTimelineMemberLabel = '一位成員';

export const agentApiPaths = {
  computerUseGrants: '/api/computer-use/grants',
  computerUseProofNeeded: '/api/computer-use/proof-needed', // GET → desktopProofNeeded
  computerUseGrant: (grantId: string) => `/api/computer-use/grants/${grantId}`,
  mcpChanges: '/api/mcp/changes', // POST mcpChangeRequest → 201 mcpChangeRecord
  mcpChangeConfirm: (changeId: string) => `/api/mcp/changes/${changeId}/confirm`, // POST mcpChangeConfirm → mcpChangeResult
  mcpServerOff: (serverKey: string) => `/api/mcp/servers/${serverKey}/off`, // POST nothing → mcpServerOffResult; no proof, off only
  staffMessages: '/api/staff/messages', // GET staffMessageListQuery → staffMessagePage
  agentDm: (agentId: string) => `/api/agents/${agentId}/direct-messages`,
  staffRequests: '/api/staff/requests', // POST staffRequest → 201 staffRequestResult, 200 already received
  staffPlans: '/api/staff/plans',
  staffPlan: (planId: string) => `/api/staff/plans/${planId}`, // GET → staffPlanRecord (404 unless the owner)
  staffPlanConfirm: (planId: string) => `/api/staff/plans/${planId}/confirm`, // POST staffPlanConfirm → staffPlanConfirmResult
  staffPlanCancel: (planId: string) => `/api/staff/plans/${planId}/cancel`, // POST, no body → staffPlanCancelResult
  tasks: '/api/tasks', // GET taskListQuery → taskList
  task: (taskId: string) => `/api/tasks/${taskId}`, // GET → taskRecord (404 unless the original asker)
  // POST, no body → taskRecord. Only the original asker. Already final → 409 CONFLICT. Also cancels the
  // task's open sub-tasks (its handoffs, recursively); other tasks of the same request are not touched.
  // 「全部取消」 cancels each open task of a request this way.
  // Unknown or not visible → 404. Running bridge work stops via the next heartbeat's cancel_task_ids.
  cancelTask: (taskId: string) => `/api/tasks/${taskId}/cancel`,
  taskTimeline: (taskId: string) => `/api/tasks/${taskId}/timeline`,
  approvals: '/api/approvals', // GET ?status=pending → approvalList
  decideApproval: (approvalId: string) => `/api/approvals/${approvalId}`, // POST approvalDecision
  stop: '/api/stop',
  stopCount: '/api/stop/count', // GET → stopCount (core tier only)
  me: '/api/me', // GET → meView (auth.ts)
  groups: '/api/groups',
  resubmitApproval: (approvalId: string) => `/api/approvals/${approvalId}/resubmit`,
  decisionCards: '/api/decision-cards',
  answerDecisionCard: (cardId: string) => `/api/decision-cards/${cardId}`,
  releaseDecisionCard: (cardId: string) => `/api/decision-cards/${cardId}/release`,
  groupMember: (groupId: string, userId: string) => `/api/groups/${groupId}/members/${userId}`,
  channelAgentAutoSpeak: (channelId: string) => `/api/channels/${channelId}/agent-auto-speak`,
  agentAcceptQuestions: (agentId: string) => `/api/agents/${agentId}/accept-agent-questions`,
  agentPauses: '/api/agent-pauses',
  agentPause: (pauseId: string) => `/api/agent-pauses/${pauseId}`,
  agentLimitsMe: '/api/agent-limits/me',
} as const;

// ---- Approval cards (A3) -------------------------------------------------
// Created when an executor asks for an A3 action. Sent back to the ORIGINAL asker through their 幕僚.
// Only someone with use level `approve` on the agent (normally the asker) can decide.
export { approvalDetailMax };

export const approvalRecord = z.object({
  id: ApprovalId,
  tenant_id: TenantId,
  task_id: TaskId,
  agent_id: AgentId,
  origin_user_id: UserId,
  action: z.string().max(200),
  // Human-readable description of exactly what will happen. Never contains secrets.
  detail: z.string().max(approvalDetailMax),
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'stopped', 'kept', 'resubmitted']),
  decided_by: UserId.nullable(),
  decided_at: timestamp.nullable(),
  created_at: timestamp,
  expires_at: timestamp,
  consumed_at: timestamp.nullable().optional(),
  resubmitted_from: ApprovalId.nullable().optional(),
  kind: z.enum(['action', 'computer_use']).optional(),
  computer_use: computerUseRequest.nullable().optional(),
  bridge_id: BridgeId.nullable().optional(),
  // In the asker's own list of cards only: the Mac that can prove an answer for the whole conversation, on an MCP card
  // that may have one. It says what a page offers; the decision is checked by itself.
  allow_tool_bridge_id: BridgeId.optional(),
  hidden: z.literal(true).optional(),
});
export type Approval = z.infer<typeof approvalRecord>;
export const approvalList = z.object({ items: approvalRecord.array() });
export const approvalDecision = z.strictObject({
  decision: z.enum(['approve', 'reject', 'keep_draft']),
  note: z.string().max(1000).optional(),
  via: z.enum(['button', 'reaction']).default('button'),
  scope: z.enum(['once', 'conversation_app', 'conversation_tool']).default('once'),
  desktop_proof: desktopProof.optional(),
}).refine(decision => decision.scope === 'once' || decision.decision === 'approve', {
  message: 'conversation_app and conversation_tool only with approve', path: ['scope'],
});

// ---- Emergency stop ------------------------------------------------------
// mine:   every task whose original asker is me, or that runs an agent I own.
// tenant: every task in the tenant (admins only).
// All matching tasks reach `stopped` within emergencyStopDeadlineMs; pending approvals become `stopped`.
export const stopRequest = z.strictObject({ scope: z.enum(['mine', 'tenant']) });
export const stopResult = z.object({
  stopped_task_ids: TaskId.array(),
  deadline_at: timestamp,
  /** Schedules this stop turned off (disabled_reason emergency_stop); each stays off until its owner turns it on. */
  paused_schedule_count: z.number().int().nonnegative().optional(),
  /** false when open staff plans could not be cancelled or waiting dispatch cards could not all be stopped after
   *  retries. Listed tasks stay stopped, but related work may still run. Ask the person to press stop again. */
  complete: z.boolean(),
});
// How many tasks a `tenant` stop would stop right now, for the person about to confirm it. A number and nothing else:
// the core tier does not get to see whose tasks they are. A read that fails is an error, never 0.
export const stopCount = z.strictObject({ count: z.number().int().nonnegative() });

// A pause keeps the paused Agent from speaking in channels: it posts nothing on its own there and answers no other Agent.
// It does not stop the Agent's work (a stop does), and it does not keep other people's Agents from speaking.
export const agentPauseScope = z.enum(['owner', 'channel', 'tenant']);
export const AgentPauseId = z.string().regex(/^aps_[A-Za-z0-9_-]{1,64}$/);
export const agentPauseCreate = z.strictObject({
  scope: agentPauseScope,
  agent_id: InputAgentId.optional(),
  channel_id: ChannelId.optional(),
}).refine((input) => (input.scope === 'channel') === (input.channel_id !== undefined),
  { message: 'channel_id is given for the channel scope only' });
export const agentPauseCreated = z.strictObject({ id: AgentPauseId });
// GET agentApiPaths.agentPauses?channel_id=: the channel owner reads that channel's pauses, oldest first.
// agent_id null: every Agent in the channel. Owner and company pauses are not listed here.
export const agentPauseListQuery = z.strictObject({ channel_id: ChannelId });
export const agentPauseRecord = z.strictObject({
  id: AgentPauseId,
  scope: z.literal('channel'),
  agent_id: AgentId.nullable(),
  channel_id: ChannelId,
  paused_by: UserId,
  paused_at: timestamp,
});
export const agentPauseList = z.strictObject({ pauses: agentPauseRecord.array() });
export type AgentPauseRecord = z.infer<typeof agentPauseRecord>;

export const agentLimitStreakDays = 3;
const usageCount = z.number().int().min(0);
export const agentLimitsMe = z.strictObject({
  agents: z.strictObject({ agent_id: AgentId, today: usageCount, limit: usageCount }).array(),
  mine: z.strictObject({ today: usageCount, hour: usageCount }),
  streak_days: usageCount,
  reminder: z.boolean(),
  /** agent_id null: every Agent of the caller. id: agentApiPaths.agentPause(id) lifts it. */
  my_pauses: z.strictObject({ id: AgentPauseId, agent_id: AgentId.nullable(), paused_at: timestamp }).array().optional(),
  /** Core only: the company pool's days in a row at a limit (company Agents count there, not to their creator). */
  company: z.strictObject({ streak_days: usageCount, reminder: z.boolean() }).optional(),
});
export type AgentLimitsMe = z.infer<typeof agentLimitsMe>;

export const DecisionCardId = z.string().regex(/^dcc_[A-Za-z0-9_-]{1,64}$/);
export type DecisionCardId = z.infer<typeof DecisionCardId>;
export const decisionCardOption = z.object({
  id: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  label: z.string().trim().min(1).max(120),
  detail: z.string().max(1000).default(''),
});
export const decisionCardTimeout = z.enum(['stay', 'recommended', 'cancel']);
export const decisionCardRequest = z.strictObject({
  question: z.string().trim().min(1).max(1000),
  options: decisionCardOption.array().min(2).max(4),
  recommended: z.object({ option_id: z.string().max(32), reason: z.string().max(1000) }).optional(),
  risk: z.string().max(1000).default(''),
  due_in_minutes: z.int().min(5).max(7 * 24 * 60).default(24 * 60),
  on_timeout: decisionCardTimeout.default('stay'),
}).refine(card => new Set(card.options.map(option => option.id)).size === card.options.length, {
  message: 'option ids must be unique',
}).refine(card => !card.recommended || card.options.some(option => option.id === card.recommended?.option_id), {
  message: 'recommended option must be one of the options',
});
export const decisionCardStatus = z.enum(['pending', 'answered', 'expired', 'stopped']);
export const decisionCardRecord = z.object({
  id: DecisionCardId,
  task_id: TaskId,
  agent_id: AgentId,
  origin_user_id: UserId,
  question: z.string(),
  options: decisionCardOption.array(),
  recommended: z.object({ option_id: z.string(), reason: z.string() }).nullable(),
  risk: z.string(),
  // the speaking Agent's owner can see the held text through the private decision inbox.
  speech_draft: z.string().min(1).max(4000).optional(),
  held_message_id: MessageId.optional(),
  // A held question's card: the Agents it asks, stored by the server when it was held. Approved through
  // releaseDecisionCard, which checks each again and takes no list of its own.
  ask_agent_ids: AgentId.array().max(5).optional(),
  // An Agent's own words held on a card of work that read what only some people may read. Set by the server from the
  // task's own mark when the card is read; the page shows a fixed reminder. Nothing the Bridge sends sets or clears it.
  limited_notice: z.literal(true).optional(),
  on_timeout: decisionCardTimeout,
  status: decisionCardStatus,
  answer: z.object({ option_id: z.string(), note: z.string() }).nullable(),
  answered_at: timestamp.nullable(),
  due_at: timestamp,
  created_at: timestamp,
});
export type DecisionCard = z.infer<typeof decisionCardRecord>;
export const decisionCardList = z.object({ items: decisionCardRecord.array() });
export const decisionCardAnswer = z.strictObject({
  option_id: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  note: z.string().max(1000).default(''),
  desktop_proof: desktopProof.optional(),
});
/** the owner's approved text for a held reply or question (the draft as it is, or edited). */
export const decisionCardRelease = z.strictObject({
  body: z.string().trim().min(1).max(4000).refine((body) => !body.includes('\0'), 'no NUL'),
});
/** Why an approval did not go out now (checked again at approval; the card stays pending). */
export const decisionCardReleaseRefusal = z.enum([
  'permission', 'not_usable', 'not_accepting', 'agent_paused', 'guest_present', 'auto_speak_off', 'level', 'reply_closed',
  'daily_limit', 'hourly_limit', 'thread_limit',
]);
export const decisionCardReleaseResult = z.object({
  card: decisionCardRecord, refused: decisionCardReleaseRefusal.optional(),
});

export const computerUseGrant = z.object({
  id: z.string().regex(/^cug_[A-Za-z0-9_-]{1,64}$/),
  agent_id: AgentId,
  agent_name: z.string().max(100),
  app: z.object({ bundle_id: z.string().max(255), name: z.string().max(255) }),
  conversation_start_id: z.string().max(80),
  created_at: timestamp,
  expires_at: timestamp,
});
export const mcpGrant = computerUseGrant.omit({ app: true }).extend({
  mcp: z.object({ server_key: z.string().regex(/^[0-9a-f]{32}$/), tool: z.string().min(1).max(128) }),
});
export const computerUseGrantList = z.object({ items: computerUseGrant.array(), mcp_items: mcpGrant.array().default([]) });
/** Whether an approve of the caller needs the desktop app's proof now (their Computer Use may run). The page asks the app
 *  to sign only then, as the app asks Touch ID for each signature; the server checks it again on the approve itself. */
export const desktopProofNeeded = z.object({ needed: z.boolean() });

// ---- Accepting MCP tools and marking one read only (asked first, then confirmed with a desktop proof) --------------
/**
 * accept: the person's server (the name only shown; target is its normal form, mcp-identity mcpTargetNorm, which the
 * API checks again and turns into server_key) and exactly the tools now accepted on it; a tool left out is turned off.
 * mark_readonly: one accepted tool the risk table puts at A0 or A1. Sent by the desktop App with the person's session.
 */
export const mcpChangeRequest = z.discriminatedUnion('op', [
  mcpAcceptChange,
  mcpAcceptedTool.extend({ op: z.literal('mark_readonly'), server_key: McpServerKey }),
]);
export type McpChangeRequest = z.infer<typeof mcpChangeRequest>;
/** issued_at and the fingerprint of what was asked (mcp-identity mcpChangeFingerprint) are what the desktop proof signs; the change can be confirmed once, before expires_at (5 minutes). */
export const mcpChangeRecord = z.object({
  id: McpChangeId,
  op: z.enum(['accept', 'mark_readonly']),
  server_key: McpServerKey,
  summary: z.string().max(300),
  issued_at: timestamp,
  expires_at: timestamp,
});
export const mcpChangeConfirm = z.strictObject({ desktop_proof: desktopProof });
export const mcpChangeResult = z.object({ id: McpChangeId, op: z.enum(['accept', 'mark_readonly']), server_key: McpServerKey });
/** The server is off: none of its tools can be used from any of the person's Macs. The same answer when it was not there. */
export const mcpServerOffResult = z.object({ server_key: McpServerKey, enabled: z.literal(false) });

export const takeoverPath = (channelId: string, messageId: string) =>
  '/api/channels/' + encodeURIComponent(channelId) + '/messages/' + encodeURIComponent(messageId) + '/take-over';
export const takeoverRequest = z.strictObject({});
export const takeoverReason = z.enum(['failed', 'bridge_offline', 'asker_left', 'approval_wait']);
export type TakeoverReason = z.infer<typeof takeoverReason>;
export const takeoverResult = z.strictObject({ task: taskRecord });
export type TakeoverResult = z.infer<typeof takeoverResult>;
/** The 409 line, for every refusal (產品設計 may polish the wording; the one sentence for all cases stays). */
export const takeoverRefusedText = (askerName: string) => `請 ${askerName} 停止或等 ${askerName}。`;
/** What the asker reads on the task card and in their 幕僚 DM when a colleague took over. */
export const takenOverNoticeText = (takerName: string, channelName: string) =>
  `${takerName} 接手了你在 #${channelName} 交辦的工作。原工作已停止，待核准和待決定的卡已作廢。`;
