import { z } from 'zod';

import { accountSummary, agentKind, engineId, fallbackModel, modelPreference, reasoningEffort } from './agents.ts';
import { AgentId, ApprovalId, BridgeId, DispatchCardId, MessageId, TaskId, UserId, WorkItemId } from './ids.ts';
import { AttachmentId, attachmentMaxBytes, attachmentName, attachmentType } from './attachments.ts';
import { computerUseRequest, desktopKey, desktopProof } from './desktop.ts';
import { dispatchParty, dispatchStatus, returnCode } from './dispatch.ts';
import { bridgeTaskMemory } from './memory.ts';
import { actionLevel, aiAccountKind, dataLevel } from './policy.ts';
import { TakeoverId, paymentRequestEvent, takeoverRequestEvent } from './takeover-payment.ts';

const timestamp = z.iso.datetime({ offset: true });

export const LocalKey = z.string().regex(/^lk_[0-9a-f]{32}$/);

export const bridgePaths = {
  pair: '/api/bridges', // POST (session) → bridgePairResult; GET → my bridges; DELETE /:id revokes
  // Bridge-token routes below: all POST with a JSON body, `Authorization: Bearer <bridge token>`.
  heartbeat: '/api/bridge/heartbeat', // heartbeatRequest → 200 heartbeatResponse
  claim: '/api/bridge/claim', // body {} → 200 claimResponse (task: null when nothing to do)
  events: (taskId: string) => `/api/bridge/tasks/${taskId}/events`, // eventsRequest → 200 eventsResponse
  complete: (taskId: string) => `/api/bridge/tasks/${taskId}/complete`, // completeRequest → 204
  attachment: (taskId: string, attachmentId: string) => `/api/bridge/tasks/${taskId}/attachments/${attachmentId}`,
  memorySave: (taskId: string) => `/api/bridge/tasks/${taskId}/memories/save`,
  memorySearch: (taskId: string) => `/api/bridge/tasks/${taskId}/memories/search`,
} as const;

// The number of one batch of events, a UUID the Bridge makes: the same on every try of that batch, a new one for the next.
// The service carries a numbered batch out once and repeats its answer; without the header each try counts as a new batch.
// Another batch under a number already used is 409 BATCH_MISMATCH. A batch with an agent_message or agent_ask has none.
export const bridgeBatchHeader = 'Bridge-Batch';

// A Bridge counts as offline when its last heartbeat is older than this.
export const bridgeOfflineAfterMs = 10000;

// ---- Pairing (person, session cookie) -------------------------------------
export const bridgePair = z.strictObject({
  device_name: z.string().trim().min(1).max(60),
  desktop_key: desktopKey.optional(),
});
// What this device reports it can run. A report never grants a tool to a task or conversation.
export const deviceCapability = z.enum(['local_workspace', 'browser_control', 'computer_use']);
export type DeviceCapability = z.infer<typeof deviceCapability>;
const deviceCapabilities = deviceCapability.array().max(deviceCapability.options.length)
  .refine((items) => new Set(items).size === items.length, 'Device capabilities must be unique');
export const bridgeRecord = z.object({
  id: BridgeId,
  owner_id: UserId,
  device_name: z.string(),
  accounts: accountSummary.array(),
  device_capabilities: deviceCapabilities.nullable().optional(),
  online: z.boolean(),
  last_seen_at: timestamp.nullable(),
  created_at: timestamp,
  revoked_at: timestamp.nullable(),
});
export const bridgePairResult = z.object({ bridge: bridgeRecord, token: z.string().min(32) });
export const bridgeList = z.object({ items: bridgeRecord.array() });

/** What a Bridge can run. `change_drafts_v1`: the look-up and prepare tools a claim offers with `change_drafts`. */
export const bridgeFeature = z.enum(['staff_plan_v1', 'change_drafts_v1']);
export type BridgeFeature = z.infer<typeof bridgeFeature>;

export const heartbeatRequest = z.strictObject({
  accounts: accountSummary.array().max(10),
  running_task_ids: TaskId.array().max(20),
  // Absent (older Bridges): none.
  features: bridgeFeature.array().max(8).optional(),
  device_capabilities: deviceCapabilities.optional(),
  computer_use_enabled: z.boolean().optional(),
  desktop_key_mismatch: z.boolean().optional(),
});
export const dispatchTargetsMax = 50;
export const dispatchTargetSummaryMax = 120;
/** A card a running task sent out, as its Agent may know it. title and note are other people's or Agents' words. */
const dispatchedCard = z.object({
  card_id: DispatchCardId, status: dispatchStatus, version: z.number().int(), title: z.string(), assignee: dispatchParty,
  return_code: returnCode.nullable(), note: z.string().nullable(), redo_count: z.number().int(),
});

export const heartbeatResponse = z.object({
  // Clients only send the optional report after seeing this flag. Older servers have a strict request schema.
  device_capability_protocol: z.literal(1).optional(),
  // The same for the feature change_drafts_v1: only a server that has the change drafts on sets it.
  change_draft_protocol: z.literal(1).optional(),
  // The same for how a step went: a Bridge sends step_id and step_state only after seeing this.
  step_state_protocol: z.literal(1).optional(),
  // Stop these now (cancelled or emergency stop). The Bridge reports `cancelled` or `stopped` on complete.
  cancel_task_ids: TaskId.array(),
  desktop_public_key: desktopKey.nullable().optional(),
  approvals: z.object({
    task_id: TaskId, decision: z.enum(['approve', 'reject', 'keep_draft']),
    // On every approve and reject; absent only on keep_draft (and from an older service). A Bridge acts only on an
    // answer whose id is the card it waits for.
    approval_id: ApprovalId.optional(),
    scope: z.enum(['once', 'conversation_app']).optional(),
    desktop_proof: desktopProof.optional(),
    // takeover: the person was at the screen after it was approved; mcp_stopped: its MCP tool is no longer accepted and on.
    reason: z.enum(['takeover', 'mcp_stopped']).optional(),
    // Only with a reject. The person did approve it, but by the time it was handed over it was past its time or its
    // approver may no longer approve: a no as before, but not the person's. A Bridge that does not know this ignores it.
    delivery_refused: z.literal(true).optional(),
  }).array(),
  takeover_waiting: z.boolean().optional(),
  level_raises: z.object({
    task_id: TaskId, decision: z.enum(['approve', 'reject']), action_ceiling: actionLevel,
  }).array().optional(),
  // Decision card answers (or the timeout result) for tasks this Bridge is running.
  decisions: z.object({
    task_id: TaskId, card_id: z.string().max(80), option_id: z.string().max(32).nullable(), note: z.string().max(1000),
    outcome: z.enum(['answered', 'timeout_recommended', 'timeout_cancel']),
  }).array().optional(),
  // 補充指示 for running tasks. Claude: stream into the running session. Codex: stop and run again with them.
  instructions: z.object({ task_id: TaskId, id: z.string().max(80), body: z.string().max(4000) }).array().optional(),
  dispatch_updates: dispatchedCard.extend({
    task_id: TaskId, kind: z.enum(['returned', 'transfer_approved', 'transfer_rejected', 'review_needed']),
  }).array().optional(),
  // The owner may use local work now. Never sent together with local_key_off.
  local_key: LocalKey.optional(),
  // A member who may not use local work now: the same key, only to list and remove what this computer saved under it.
  // It allows no work.
  local_key_off: LocalKey.optional(),
});

export const askableAgentsMax = 20;
/**
 * In bridgeTask.a2a: the task's part when Agents ask each other. Absent: none, and it may not ask.
 * ask: it may ask the Agents listed. The list is a hint, never a permission: the server checks again when a question is
 *   sent, and refuses then. Names are other people's words. Nothing says why an Agent is not listed.
 * reply: it answers another Agent's question. merged: it sums up the replies to a question of its own. Neither
 *   may ask.
 * Strict: another field or another role is refused.
 */
export const bridgeTaskA2a = z.discriminatedUnion('role', [
  z.strictObject({
    role: z.literal('ask'),
    agents: z.strictObject({ id: AgentId, name: z.string().max(60) }).array().min(1).max(askableAgentsMax),
  }),
  z.strictObject({ role: z.literal('reply') }),
  z.strictObject({ role: z.literal('merged') }),
]);
export type BridgeTaskA2a = z.infer<typeof bridgeTaskA2a>;

// ---- Claim (Bridge, long poll ≤ 25 s) ---------------------------------------
// Content in `context` is already compiled with the ORIGINAL asker's permissions and data policy.
export const bridgeTask = z.object({
  task_id: TaskId,
  agent: z.object({
    id: AgentId.optional(), name: z.string(), system_prompt: z.string(), model: modelPreference,
    reasoning_effort: reasoningEffort.nullable().optional(),
    fallback_models: fallbackModel.array().max(2).optional(),
  }),
  prompt: z.string(),
  context: z.array(z.object({ ref: z.string(), text: z.string() })).max(100),
  action_level: actionLevel,
  data_level: dataLevel,
  // Which of the Bridge's accounts may be used for this data level. Empty → the Bridge must not run it.
  allowed_accounts: aiAccountKind.array(),
  github: z.array(z.object({
    source_id: z.string().regex(/^src_[A-Za-z0-9_-]{1,64}$/),
    uri: z.string().max(500),
    title: z.string().max(200),
  })).max(10).optional(),
  drive: z.boolean().optional(),
  /** Earlier turns of the same Agent DM, oldest first, already capped (same budget as the system prompt). */
  history: z.array(z.object({ role: z.enum(['user', 'agent']), text: z.string().max(20000) })).max(40).optional(),
  attachments: z.array(z.object({
    id: AttachmentId, name: attachmentName, mime_type: attachmentType,
    size: z.number().int().positive().max(attachmentMaxBytes), text: z.string().max(200000).optional(),
  })).max(5).optional(),
  approved_actions: z.array(z.object({ approval_id: ApprovalId, action: z.string().max(200), detail: z.string().max(4000) })).max(10).optional(),
  dispatch_card: z.object({ id: DispatchCardId, version: z.number().int() }).optional(),
  dispatch_targets: z.object({
    items: z.object({ id: AgentId, kind: agentKind, name: z.string(), summary: z.string().max(dispatchTargetSummaryMax) }).array()
      .min(1).max(dispatchTargetsMax),
    // The list is not complete, and no next page comes: the Agent asks for narrower terms. Never a count of who was left out.
    more: z.boolean(),
  }).optional(),
  dispatched: dispatchedCard.array().max(50).optional(),
  dispatch_parent: z.object({ work_item_id: WorkItemId, version: z.number().int() }).optional(),
  /** Whether the Bridge should send text_delta events (only Agent DM tasks; channel tasks get the final text). */
  stream: z.boolean().optional(),
  local: z.boolean().optional(),
  local_key: LocalKey.optional(),
  local_agent: z.enum(['staff', 'personal']).optional(),
  /** The Agent DM conversation this task continues: the id of the message that started the current context
   *  (「＋ 新對話」), or the agent id when the DM never started a new one. Sent with local: true. */
  conversation_id: z.string().regex(/^[a-z]+_[A-Za-z0-9_-]{1,80}$/).optional(),
  attachment_retention_days: z.number().int().min(1).max(3650).nullable().optional(),
  /** A 幕僚 plan task: run it with no tools, no MCP, no settings, no memory, one turn (AI-3; apps/bridge
   *  staff-plan.ts), and answer only with usage and complete. The server sends it only to a Bridge that announced
   *  staff_plan_v1, with context [] and no github, drive, history, attachments, local or approved_actions. */
  staff_plan: z.literal(true).optional(),
  /** Set only when the asker owns the agent, it is not a 幕僚, and the work came from memoryOrigins (MM-1, MM-3, MM-9).
   *  pinned: the owner's active pinned notes at or below this task's level, filtered to this channel or work item
   *  (MM-2). The Bridge puts memoryPinnedNotice before them. */
  memory: bridgeTaskMemory.optional(),
  external_services: z.object({ web_search: z.boolean() }).optional(),
  a2a: bridgeTaskA2a.optional(),
  /** Set only for a request in the asker's private conversation with their own 幕僚, when the server has the change drafts on
   *  and the asker may prepare one (change-drafts.ts): the Bridge gives this run the look-up and prepare tools. A Bridge
   *  that does not know the field runs the task without them. */
  change_drafts: z.literal(true).optional(),
});
export const claimResponse = z.object({ task: bridgeTask.nullable() });
// Why the Bridge refused a web search query before it left: a code, never the query.
export const webSearchRefusal = z.enum(['email', 'phone', 'national_id', 'secret', 'memory', 'invalid']);
export type WebSearchRefusal = z.infer<typeof webSearchRefusal>;

export const fallbackReason = z.enum(['quota', 'rate_limit', 'overloaded', 'server_error']);
export type FallbackReason = z.infer<typeof fallbackReason>;
/** The start of the chat notice 「主模型額度用完，已改用 X」 (原型主程). */
export const fallbackReasonLabels: Readonly<Record<FallbackReason, string>> = {
  quota: '主模型額度用完', rate_limit: '主模型暫時限流', overloaded: '主模型暫時過載', server_error: '主模型服務暫時出錯',
};
export const fallbackStickyMs = 30 * 60_000;

const looseParty = z.object({ kind: z.string().max(20), id: z.string().max(200) });
const looseText = z.string().max(20000);
const onCard = { card_id: z.string().max(200), expected_version: z.number() };
export const mcpCall = z.strictObject({
  server_key: z.string().regex(/^[0-9a-f]{32}$/),
  tool: z.string().regex(/^(?!.*__)[A-Za-z0-9_.-]{1,128}$/).max(128),
  schema_hash: z.string().regex(/^[0-9a-f]{64}$/),
  args_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  accepted_id: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).optional(),
  // The arguments as the Bridge masked them. The server writes the card from these alone (what the call acts on, and every
  // argument), and masks each name and value again: only what neither of them knows for a secret reaches the card.
  args_json: z.string().max(4000),
});
export type McpCall = z.infer<typeof mcpCall>;
/** Made by the Bridge at random, one per tool call. A fixed shape, so no text fits in it. */
export const StepId = z.string().regex(/^stp_[0-9a-f]{16}$/);
export type StepId = z.infer<typeof StepId>;
export const stepState = z.enum(['running', 'done', 'denied', 'failed', 'interrupted', 'waiting']);
export type StepState = z.infer<typeof stepState>;
export const stepWaitingFor = z.enum(['approval', 'decision', 'takeover']);
export type StepWaitingFor = z.infer<typeof stepWaitingFor>;
/** Why, as a code. Never the tool's error, the Agent's words or a path: the app writes the sentence. */
export const stepReason = z.enum([
  'rejected', // the asker said no on the card
  'not_allowed', // the task's level, folder or tool list, or a setting of this Mac or the workspace
  'too_long', // it cannot be shown in full on an approval card
  'taken_over', // a person took the browser over
  'tool_error', // the tool ran and failed; what it said stays on the Mac
]);
export type StepReason = z.infer<typeof stepReason>;
export const bridgeEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().max(20000) }),
  z.object({
    type: z.literal('step'), label: z.string().max(200), external_service: z.enum(['web_search']).optional(),
    refused: webSearchRefusal.optional(), step_id: StepId.optional(),
  }),
  // How the step with this id goes on. Strict: a label or any other text refuses the request.
  z.strictObject({
    type: z.literal('step_state'), step_id: StepId, state: stepState,
    reason: stepReason.optional(), waiting_for: stepWaitingFor.optional(), approval_id: ApprovalId.optional(),
  }),
  z.object({ type: z.literal('text_delta'), text: z.string().max(20000) }),
  z.object({ type: z.literal('level_raise_request'), to_level: actionLevel, reason: z.string().max(1000) }),
  z.object({
    type: z.literal('decision_request'),
    question: z.string().max(1000),
    options: z.object({ id: z.string().regex(/^[a-z0-9_-]{1,32}$/), label: z.string().max(120), detail: z.string().max(1000).optional() }).array().min(2).max(4),
    recommended: z.object({ option_id: z.string().max(32), reason: z.string().max(1000) }).optional(),
    risk: z.string().max(1000).optional(),
    due_in_minutes: z.number().int().min(5).max(10080).optional(),
    on_timeout: z.enum(['stay', 'recommended', 'cancel']).optional(),
  }),
  z.object({ type: z.literal('usage'), tokens: z.number().int().nonnegative().optional() }),
  z.object({
    type: z.literal('engine_changed'), engine: engineId, account: aiAccountKind, model: z.string().max(64),
    fallback: z.object({
      reason: fallbackReason,
      from: z.object({ engine: engineId, model: z.string().max(64) }),
      recent: z.boolean(),
    }).optional(),
  }),
  z.object({
    type: z.literal('action_request'),
    level: actionLevel,
    action: z.string().max(200),
    detail: z.string().max(4000),
    approval_id: ApprovalId.optional(),
    computer_use: computerUseRequest.optional(),
    allowed_by: z.enum(['app_setting']).optional(),
    mcp: mcpCall.optional(),
  }),
  z.object({
    type: z.literal('handoff_request'),
    to_agent_id: z.string().max(200),
    title: z.string().max(200),
    instructions: z.string().max(8000),
    action_level: actionLevel,
  }),
  // dispatch.ts dispatchRequest. data_level: never below what the task has read; the higher of the two is stored.
  z.object({
    type: z.literal('dispatch_request'), to: looseParty, title: looseText, reason: looseText, expected_output: looseText,
    due_at: z.string().max(64).optional(), data_level: dataLevel.optional(),
  }),
  // The card's executor, when that is the task's Agent.
  z.object({ type: z.literal('dispatch_accept'), ...onCard }),
  z.object({ type: z.literal('dispatch_return'), ...onCard, return_code: z.string().max(40), reason: looseText }),
  z.object({ type: z.literal('dispatch_transfer'), ...onCard, to: looseParty, reason: looseText }),
  z.object({ type: z.literal('dispatch_submit'), ...onCard, summary: looseText }),
  // The card's dispatcher: a returned card goes to someone else.
  z.object({ type: z.literal('dispatch_redispatch'), ...onCard, to: looseParty }),
  z.object({ type: z.literal('dispatch_review'), ...onCard, decision: z.enum(['accept', 'redo', 'ask_origin']), note: looseText.optional() }),
  // The note on a parent work item whose child work the Agent dispatched.
  z.object({
    type: z.literal('dispatch_rollup_note'), parent_work_item_id: z.string().max(200), expected_version: z.number(), note: looseText,
  }),
  z.strictObject({
    type: z.literal('agent_message'),
    to_agent_ids: z.string().max(200).array().min(0).max(5),
    body: z.string().max(4000),
    expects_reply: z.boolean().optional(),
    reply_to: z.string().max(200).optional(),
  }),
  // Agent to Agent: a fixed question about one work item (agentAskCode). The Bridge sends only the code and the item id; the
  // server writes every word, so a body, reply_to, agent_id or any marker is refused (strict). ask and work_item_id are
  // length-limited only, like handoff_request: the API refuses a bad one alone, with 'permission' whatever was wrong.
  z.strictObject({
    type: z.literal('agent_ask'),
    ask: z.string().max(40),
    work_item_id: z.string().max(200),
    to_agent_ids: z.string().max(200).array().min(1).max(5),
  }),
  // (takeover-payment.ts): 'pending' = card shown to the original asker; 'denied' reason 'unattended' in
  // work no person gave this Agent (the run then waits for its owner). A payment_request opens an A3 card bound to
  // merchant origin, total and currency; its approval id arrives on heartbeat approved_actions as usual.
  takeoverRequestEvent,
  paymentRequestEvent,
]);
export type DispatchBridgeEvent = Extract<z.infer<typeof bridgeEvent>, { type: `dispatch_${string}` }>;
export const dispatchRefusal = z.enum([
  // The event's own shape, or a card the Agent has no part in (also one that does not exist: no difference is said).
  'invalid', 'not_found', 'not_allowed', 'not_allowed_now', 'card_changed', 'target_cannot_read', 'handled_before', 'returned_by_target',
  'transfer_pending', 'transfer_cap', 'not_submitted', 'reason_required',
  // The parent work item is not one the asker may change or the Agent may read; the run used local files: it opens no
  // work, and the other side is not the asker's own (K-2), also for what a run wrote that read documents not open to the
  // whole company; the task has read above the card's level, so its words may
  // not go on the card; over a cap, and the asker already has maxDispatchUnconfirmed cards to confirm.
  'parent_not_allowed', 'local_only', 'level_above_card', 'too_many_waiting',
]);
export type DispatchRefusal = z.infer<typeof dispatchRefusal>;
export type BridgeEvent = z.infer<typeof bridgeEvent>;
export type StepStateEvent = Extract<BridgeEvent, { type: 'step_state' }>;
/** The six fixed questions. The server answers the first four itself, from the work item; ask_blocked and
 *  ask_verified wait for the asked Agent, like agent_message. */
export const agentAskCode = z.enum(['ask_progress', 'ask_status', 'ask_owner', 'ask_due', 'ask_blocked', 'ask_verified']);
export type AgentAskCode = z.infer<typeof agentAskCode>;
const onItem = { work_item_id: WorkItemId, reply_message_id: MessageId, as_of: timestamp }; // as_of = work_items.updated_at
const askedStatus = z.enum(['open', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled']);
const askedDue = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(); // the day in Taipei; null = none set
/** What the server answered. Data from the work item, never an instruction; no title, name or description. */
export const agentAskAnswer = z.discriminatedUnion('ask', [
  z.object({ ask: z.literal('ask_progress'), ...onItem, status: askedStatus, due_date: askedDue }),
  z.object({ ask: z.literal('ask_status'), ...onItem, status: askedStatus }),
  z.object({ ask: z.literal('ask_due'), ...onItem, due_date: askedDue }),
  z.object({ ask: z.literal('ask_owner'), ...onItem, owner_id: UserId.nullable() }), // null = not a current member
]);
export type AgentAskAnswer = z.infer<typeof agentAskAnswer>;
export const eventsRequest = z.strictObject({
  events: bridgeEvent.array().min(1).max(50),
  local_touched: z.literal(true).optional(),
});
export const eventsResponse = z.object({
  results: z.object({
    index: z.number().int(),
    outcome: z.enum(['allowed', 'pending', 'denied', 'created', 'needs_confirm', 'posted', 'confirm_card']),
    task_id: TaskId.optional(),
    card_id: DispatchCardId.optional(),
    version: z.number().int().optional(),
    message_id: z.string().max(80).optional(),
    ask_group_id: z.string().max(80).optional(),
    // Only on a 'posted' agent_message or agent_ask: how many of the asked Agents, each counted once, it did not reach.
    // Never which ones, and never why.
    refused_count: z.number().int().nonnegative().optional(),
    // Only on a 'posted' agent_ask the server answered at once (message_id is then the question).
    answer: agentAskAnswer.optional(),
    error_kind: z.enum(['permission', 'hop_limit', 'loop', 'fanout_limit', 'auto_speak_off', 'guest_present',
      'not_accepting', 'agent_paused', 'daily_limit', 'hourly_limit', 'thread_limit', 'reply_closed', 'reply_depth',
      'not_usable']).optional(),
    // The card of every 'pending' action or payment (absent from an older service: the step is then not done).
    approval_id: ApprovalId.optional(),
    // Computer Use and the person's own MCP tools. For Computer Use, part of what the person's desktop signs.
    issued_at: timestamp.optional(),
    // the 「請你接手」 card of a 'pending' takeover_request (poll takeoverPaths.bridgeState with it).
    takeover_id: TakeoverId.optional(),
    reason: z.enum(['cap_exceeded', 'unattended', 'takeover_waiting', 'mcp_unknown_tool', 'mcp_fixed_deny', 'mcp_no_target',
      ...dispatchRefusal.options]).optional(),
    // Only on a 'denied' action_request: a card could not show all of it, so no card was made and nobody refused it.
    // A field of its own, not a `reason`: an older Bridge reads past it, but fails on a reason it does not know.
    too_long: z.literal(true).optional(),
  }).array(),
});

// ---- Complete (Bridge) ---------------------------------------------------
export const completeRequest = z.strictObject({
  status: z.enum(['succeeded', 'failed', 'cancelled', 'stopped', 'waiting_quota', 'on_hold']),
  retry_at: timestamp.optional(),
  text: z.string().max(20000),
  summary: z.string().max(500),
  engine: engineId,
  account: aiAccountKind,
  model_used: z.string().max(64),
  error_kind: z.enum(['quota', 'auth', 'missing', 'unsupported', 'blocked', 'other']).optional(),
  local_touched: z.literal(true).optional(),
});

export const bridgeNotMemberError = z.strictObject({
  error: z.strictObject({ code: z.literal('BRIDGE_NOT_MEMBER'), message: z.string(), retryable: z.literal(false) }),
  local_key: LocalKey,
});
