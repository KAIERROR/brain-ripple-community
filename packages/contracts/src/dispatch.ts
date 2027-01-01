import { z } from 'zod';

import {
  AgentId, DispatchCardId, DispatchEventId, DispatchResultId, DispatchRollupId, DispatchTransferId, SpaceId, TaskId, UserId,
  WorkItemId,
} from './ids.ts';
import { dataLevel } from './policy.ts';

const timestamp = z.iso.datetime({ offset: true });
const version = z.number().int().min(1).max(2_147_483_647);

export const dispatchPartyKind = z.enum(['user', 'agent']);
export type DispatchPartyKind = z.infer<typeof dispatchPartyKind>;

/** A person or an Agent on a card; the id prefix must match the kind. */
export const dispatchParty = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user'), id: UserId }),
  z.strictObject({ kind: z.literal('agent'), id: AgentId }),
]);
export type DispatchParty = z.infer<typeof dispatchParty>;

/**
 * needs_confirm: an automatic dispatch over a cap, waiting for the asker (not yet sent).
 * pending 待回應 · in_progress 進行中 · transfer_pending 轉交待同意 · returned 已退回 · submitted 待驗收 · done 已完成 ·
 * stopped 已停止. 「已轉交」 is what the previous executor sees; the card itself goes back to pending with its new executor.
 * 「逾期」 is a flag computed on read, not a status.
 */
export const dispatchStatus = z.enum(['needs_confirm', 'pending', 'in_progress', 'transfer_pending', 'returned', 'submitted',
  'done', 'stopped']);
export type DispatchStatus = z.infer<typeof dispatchStatus>;

/**
 * The note of a card's 'stopped' event when nobody cancelled the card itself. waiting: 「停止」 ended it before it started
 * (br_stop_waiting_card_batch). upstream: the work that dispatched it was stopped (dispatch-stop.ts). Any other note is
 * the reason a person gave when they cancelled the card.
 */
export const dispatchStopNotes = {
  waiting: '停止 Agent 時，這張卡還沒開工，已一起停止。',
  upstream: '派出這張卡的工作已停止。',
} as const;

export const dispatchStatusLabels: Readonly<Record<DispatchStatus, string>> = {
  needs_confirm: '等你確認', pending: '待回應', in_progress: '進行中', transfer_pending: '轉交待同意', returned: '已退回',
  submitted: '待驗收', done: '已完成', stopped: '已停止',
};

export const dispatchTransitions = {
  needs_confirm: ['pending', 'stopped'],
  pending: ['in_progress', 'returned', 'transfer_pending', 'stopped'],
  in_progress: ['submitted', 'returned', 'transfer_pending', 'stopped'],
  transfer_pending: ['pending', 'in_progress', 'stopped'],
  returned: ['pending', 'stopped'],
  submitted: ['done', 'in_progress', 'stopped'],
  done: [],
  stopped: [],
} as const satisfies Readonly<Record<DispatchStatus, readonly DispatchStatus[]>>;

export function dispatchCanMove(from: DispatchStatus, to: DispatchStatus): boolean {
  return (dispatchTransitions[from] as readonly DispatchStatus[]).includes(to);
}

/** Overdue (逾期) counts only while the executor still owes a first answer or the work: never once submitted. */
export const dispatchOverdueStatuses: readonly DispatchStatus[] = ['pending', 'in_progress', 'transfer_pending'];

/** Four quick reasons plus 其他; a written reason is always required as well. */
export const returnCode = z.enum(['no_access', 'no_time', 'unclear', 'not_mine', 'other']);
export type ReturnCode = z.infer<typeof returnCode>;
export const returnCodeLabels: Readonly<Record<ReturnCode, string>> = {
  no_access: '我沒有需要的權限或資料', no_time: '我排不出時間', unclear: '要做什麼不清楚', not_mine: '這不是我負責的', other: '其他',
};

export const transferStatus = z.enum(['pending', 'approved', 'rejected', 'withdrawn']);
export type TransferStatus = z.infer<typeof transferStatus>;
/** Who decided a transfer: the server's three rules (dispatcher is an Agent and all three hold) or a person. */
export const transferDecidedBy = z.enum(['agent_rule', 'user']);

export const dispatchEventType = z.enum(['created', 'needs_confirm', 'confirmed', 'accepted', 'returned', 'redispatched',
  'transfer_requested', 'transfer_approved', 'transfer_rejected', 'transfer_withdrawn', 'submitted', 'stopped', 'cap_blocked',
  'reviewed', 'redo', 'review_asked_origin', 'auto_accepted', 'self_completed']);
export type DispatchEventType = z.infer<typeof dispatchEventType>;

// ---- Request bodies -------------------------------------------------------------------------------------------------------
const expected = z.strictObject({ expected_version: version });
const reason = z.string().trim().min(1).max(2000);

export const dispatchVersioned = expected;

/**
 * The asker takes a card back. When it holds their local content and goes back to someone else, they say yes to that first:
 * without `share_local_content` the server answers 409 LOCAL_CONTENT_CONFIRM and changes nothing.
 */
export const dispatchReclaim = z.strictObject({
  expected_version: version,
  share_local_content: z.literal(true).optional(),
});

export const dispatchReturn = z.strictObject({
  expected_version: version,
  return_code: returnCode,
  reason: z.string().trim().min(1).max(1000),
});

export const transferRequestCreate = z.strictObject({
  expected_version: version,
  to: dispatchParty,
  reason,
});

export const transferDecide = z.strictObject({
  expected_version: version,
  approve: z.boolean(),
  note: z.string().trim().max(1000).optional(),
});

export const dispatchSubmit = z.strictObject({
  expected_version: version,
  summary: z.string().trim().min(1).max(4000),
});

/** Only to a new executor; never to someone who returned this card. Does not count as a transfer. */
export const dispatchRedispatch = z.strictObject({
  expected_version: version,
  to: dispatchParty,
});

export const dispatchCancel = z.strictObject({
  expected_version: version,
  reason: z.string().trim().min(1).max(500),
});

export const dispatchReview = z.strictObject({
  expected_version: version,
  accept: z.boolean(),
  note: z.string().trim().min(1).max(1000).optional(),
}).refine((body) => body.accept || body.note !== undefined, { path: ['note'], message: '退回修改要寫原因' });
export type DispatchReview = z.infer<typeof dispatchReview>;

export const rollupNoteUpdate = z.strictObject({
  expected_version: version,
  note: z.string().trim().min(1).max(4000).nullable(),
});

/** mine 我負責的 · waiting 我在等的 (the asker) · sent 我派出的 (the dispatcher, or the owner of the dispatching Agent). */
export const dispatchBox = z.enum(['mine', 'waiting', 'sent']);
export const dispatchListQuery = z.strictObject({ box: dispatchBox.default('mine') });

export const dispatchRequest = z.strictObject({
  to: dispatchParty,
  title: z.string().trim().min(1).max(200),
  reason,
  expected_output: z.string().trim().min(1).max(2000),
  due_at: timestamp.optional(),
  data_level: dataLevel.optional(),
});

// ---- Responses ------------------------------------------------------------------------------------------------------------
export const dispatchTransferRecord = z.strictObject({
  id: DispatchTransferId,
  from: dispatchParty,
  to: dispatchParty,
  reason: z.string(),
  status: transferStatus,
  decided_by_kind: transferDecidedBy.nullable(),
  decided_at: timestamp.nullable(),
  created_at: timestamp,
});

export const dispatchCardRecord = z.strictObject({
  id: DispatchCardId,
  work_item_id: WorkItemId,
  title: z.string(),
  dispatcher: dispatchParty,
  assignee: dispatchParty,
  origin_user_id: UserId,
  data_level: dataLevel,
  reason: z.string(),
  expected_output: z.string(),
  status: dispatchStatus,
  transfer_count: z.number().int().min(0),
  auto: z.boolean(),
  due_at: timestamp.nullable(),
  submitted_at: timestamp.nullable(),
  auto_accept_at: timestamp.nullable(),
  reviewer: dispatchParty.nullable(),
  /** How many times it was sent back (退回修改), for B13 「第幾次修改」. */
  redo_count: z.number().int().min(0),
  /** Set on a done card: who accepted it ('auto' = the 72-hour job, 'self' = a card to oneself) and when. */
  accepted_by_kind: z.enum(['user', 'agent', 'auto', 'self']).nullable(),
  accepted_at: timestamp.nullable(),
  /** Computed on read: past due_at while pending, in progress or waiting on a transfer. */
  overdue: z.boolean(),
  pending_transfer: dispatchTransferRecord.nullable(),
  reclaimable: z.boolean(),
  version,
  created_at: timestamp,
  updated_at: timestamp,
  /**
   * Sent to the asker (origin_user_id) only and left out for everyone else: whether results on the card came from runs that
   * used the asker's local files or local notes, and how many. Such a card goes on only to the asker's own Agents
   * (CARD_WORDS_LIMITED), and back to someone else who dispatched it only after the asker says yes (dispatchReclaim).
   */
  has_local_content: z.boolean().optional(),
  local_content_count: z.number().int().min(0).optional(),
});
export type DispatchCardRecord = z.infer<typeof dispatchCardRecord>;

/** Who did it: a person, an Agent, or the 72-hour job (only on auto_accepted). */
export const dispatchEventActor = z.union([dispatchParty, z.strictObject({ kind: z.literal('system') })]);

export const dispatchEventRecord = z.strictObject({
  id: DispatchEventId,
  type: dispatchEventType,
  actor: dispatchEventActor,
  return_code: returnCode.nullable(),
  note: z.string().nullable(),
  occurred_at: timestamp,
});

export const dispatchCardDetail = dispatchCardRecord.extend({
  /** The upstream work: hidden when the reader cannot see it (「你看不到的工作」). */
  parent: z.union([
    z.strictObject({ hidden: z.literal(true) }),
    z.strictObject({ hidden: z.literal(false), work_item_id: WorkItemId.nullable(), task_id: TaskId.nullable() }),
  ]),
  handlers: dispatchParty.array(),
  events: dispatchEventRecord.array(),
  transfers: dispatchTransferRecord.array(),
});
export type DispatchCardDetail = z.infer<typeof dispatchCardDetail>;

export const acceptedByKind = z.enum(['user', 'agent', 'auto', 'self']);
export type AcceptedByKind = z.infer<typeof acceptedByKind>;

export const dispatchResult = z.strictObject({
  id: DispatchResultId,
  card_id: DispatchCardId,
  work_item_id: WorkItemId,
  /** The child work item's space when it was accepted; null: only on the work item. */
  space_id: SpaceId.nullable(),
  /** The last submission's summary. */
  summary: z.string(),
  accepted_by_kind: acceptedByKind,
  accepted_by_id: z.union([UserId, AgentId]).nullable(),
  accepted_at: timestamp,
});
export type DispatchResult = z.infer<typeof dispatchResult>;


export const dispatchRollupLink = z.union([
  z.strictObject({
    visible: z.literal(true),
    card_id: DispatchCardId,
    work_item_id: WorkItemId,
    title: z.string(),
    status: dispatchStatus,
    accepted_at: timestamp.nullable(),
  }),
  z.strictObject({ visible: z.literal(false) }),
]);

/** A parent work item's rollup: a note and the links computed on read (no content copied). */
export const dispatchRollup = z.strictObject({
  id: DispatchRollupId,
  parent_work_item_id: WorkItemId,
  space_id: SpaceId.nullable(),
  note: z.string().nullable(),
  note_by: dispatchParty.nullable(),
  can_edit: z.boolean(),
  links: dispatchRollupLink.array(),
  version,
  updated_at: timestamp,
});
export type DispatchRollup = z.infer<typeof dispatchRollup>;

/** The error codes a dispatch route answers besides 401/403/404. */
export const dispatchErrorCode = z.enum(['CARD_CHANGED', 'TRANSFER_PENDING', 'TRANSFER_CAP', 'HANDLED_BEFORE',
  'TARGET_CANNOT_READ', 'CARD_WORDS_LIMITED', 'REASON_REQUIRED', 'RETURNED_BY_TARGET', 'NOT_ALLOWED_NOW', 'NOT_SUBMITTED',
  'LOCAL_CONTENT_CONFIRM', 'KEY_IN_TEXT']);
