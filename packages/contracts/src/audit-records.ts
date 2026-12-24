import { z } from 'zod';
import { AgentId, AuditId, ChannelId, UserId } from './ids.ts';

const timestamp = z.iso.datetime({ offset: true });

/** Only the form of a name is checked. A client shows a name it does not know as a general entry, not as an error. */
export const auditActionName = z.string().max(64).regex(/^[a-z][a-z0-9_]*\.[a-z0-9_]+$/);

/** What the object is. The server takes it from the action, never from the start of the id. */
export const auditObjectKind = z.enum([
  'user', 'agent', 'group', 'channel', 'message', 'channel_file', 'org_unit',
  'goal', 'space', 'work_item', 'wait', 'source', 'decision', 'run_record',
  'task', 'approval', 'question', 'dispatch_card', 'promotion', 'schedule', 'table',
  'bridge', 'grant', 'mcp_change', 'mcp_mark', 'takeover', 'payment', 'level_raise', 'agent_pause',
  'change_request', 'member_request', 'access_request', 'invitation', 'permission_review',
  'kb_source', 'kb_space', 'kb_import_preview', 'tenant',
]);
export type AuditObjectKind = z.infer<typeof auditObjectKind>;

/**
 * blocked: the record itself says something was refused, sent back, or voided without being used.
 * other: everything else. It does not mean that anything succeeded.
 */
export const auditResult = z.enum(['blocked', 'other']);

/** The only keys that details can hold. The server allows fewer for each action, and leaves out the others silently. */
export const auditDetailKey = z.enum([
  'accepted', 'act', 'action_level', 'added_count', 'after', 'agent_count', 'approval_id', 'approved', 'author_id',
  'before', 'by_rule', 'cause', 'channel_count', 'classification', 'client', 'data_level', 'decision',
  'dropped_count', 'edited', 'enabled', 'exception', 'excluded_count', 'fields', 'first_core', 'first_setup',
  'folded', 'folder_count', 'from', 'from_level', 'from_user_id', 'grant_count', 'kind', 'late', 'lead_id',
  'max_level', 'member_count', 'member_id', 'member_kind', 'mention_count', 'message_count', 'outcome',
  'pattern_count', 'pause_scope', 'position_after', 'position_before', 'recipients', 'remedy', 'removed_count',
  'requester_id', 'return_code', 'review_count', 'review_kind', 'role', 'rows', 'runtime', 'schedule_count',
  'scope', 'service', 'size', 'source', 'source_id', 'stage', 'status', 'succession', 'target_id', 'target_kind',
  'task_count', 'task_id', 'tier', 'to', 'to_level', 'to_tier', 'to_user_id', 'tool_count', 'trigger',
  'turned_off', 'via',
]);
export type AuditDetailKey = z.infer<typeof auditDetailKey>;
const auditDetailValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.string().array()]);

export const auditRecordView = z.object({
  id: AuditId,
  recorded_at: timestamp,
  action: auditActionName,
  /** null: the system itself, or a failed sign-in by nobody known. For an Agent's work it is the person who asked. */
  actor_id: UserId.nullable(),
  /** null: this action has no object. An Agent the admin cannot see is agt_hidden, here and in every field below. */
  object: z.object({ kind: auditObjectKind, id: z.string() }).nullable(),
  /** null: the record names no Agent, which does not mean that no Agent did it. */
  agent_id: AgentId.nullable(),
  /** A channel, never a direct message. The admin may not be in it, so a client may have no name for it. */
  conversation_id: ChannelId.nullable(),
  result: auditResult,
  /** A code such as permission or expired, never free text. */
  reason: z.string().max(64).nullable(),
  details: z.partialRecord(auditDetailKey, auditDetailValue),
});
export type AuditRecordView = z.infer<typeof auditRecordView>;

export const auditPersonView = z.object({
  id: UserId,
  /** The name now, not at the time of the record. null: nobody has this id any more. */
  name: z.string().nullable(),
  /** left: not a member of this workspace now. */
  state: z.enum(['member', 'left']),
});

export const auditRecordPage = z.object({
  /** Newest first. */
  items: auditRecordView.array().max(100),
  /** Everybody named on this page, once each, without an email address. */
  people: auditPersonView.array(),
  /** The Agents named on this page that the admin can see now. */
  agents: z.object({ id: AgentId, name: z.string() }).array(),
  /** Send it back unchanged as cursor for older records. An opaque string: do not read it, keep it or use it elsewhere. */
  next_cursor: z.string().nullable(),
  /** true: the server stopped before it reached the end, so a short or empty page may not be the end. Go on with next_cursor. */
  scan_stopped: z.boolean(),
});
export type AuditRecordPage = z.infer<typeof auditRecordPage>;

/** A name repeated in the address means any of them: ?action=approval.decided&action=approval.requested */
export const auditRecordQuery = z.strictObject({
  action: auditActionName.array().max(50).optional(),
  exclude_action: auditActionName.array().max(50).optional(),
  actor_id: UserId.optional(),
  object_id: z.string().max(80).regex(/^[a-z]+_[A-Za-z0-9_:-]{1,75}$/).optional(),
  /** This moment and later. */
  from: timestamp.optional(),
  /** Before this moment. */
  to: timestamp.optional(),
  /** Only the records whose result is blocked. There is no filter for the others. */
  result: z.literal('blocked').optional(),
  /** next_cursor of the page before. */
  cursor: AuditId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).refine((query) => !query.from || !query.to || Date.parse(query.from) < Date.parse(query.to), {
  message: 'from must be before to',
});
export type AuditRecordQuery = z.infer<typeof auditRecordQuery>;

export const auditRecordApiPaths = { list: '/api/audit-records' } as const;
