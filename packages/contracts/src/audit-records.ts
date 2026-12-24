import { z } from 'zod';

import { AgentId, AuditId, UserId } from './ids.ts';

/** Audit records as the workspace admin reads them: `GET /api/audit-records`. */

const timestamp = z.iso.datetime({ offset: true });

/** Only the shape of an event name is checked. A screen that does not know a name shows a general row, not an error. */
export const auditActionName = z.string().max(64).regex(/^[a-z][a-z0-9_]*\.[a-z0-9_]+$/);

/** What kind of thing a record is about. The server decides it by the event, never by the start of the id. */
export const auditObjectKind = z.enum([
  'user', 'agent', 'group', 'channel', 'message', 'channel_file', 'org_unit',
  'goal', 'space', 'work_item', 'wait', 'source', 'decision', 'run_record',
  'task', 'approval', 'question', 'dispatch_card', 'promotion', 'schedule', 'table',
  'bridge', 'grant', 'mcp_change', 'mcp_mark', 'takeover', 'payment', 'level_raise', 'agent_pause',
  'change_request', 'member_request', 'access_request', 'invitation', 'permission_review',
  'kb_source', 'kb_space', 'kb_import_preview', 'tenant',
]);
export type AuditObjectKind = z.infer<typeof auditObjectKind>;

/** `blocked`: this record itself says that something was refused, sent back or voided. `other`: every other record. It does not mean success. */
export const auditResult = z.enum(['blocked', 'other']);

/** The only keys that `details` can have. The server narrows them further for each event. */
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
  /** Who did it. Null: the system did, or a sign-in failed before it was known who it was. For an Agent's work: the person who asked. */
  actor_id: UserId.nullable(),
  /** Null: this kind of event is about nothing in particular. An Agent that the reader cannot see is `agt_hidden`. */
  object: z.object({ kind: auditObjectKind, id: z.string() }).nullable(),
  /** Set only when the record names an Agent. Null does not say that no Agent was involved. */
  agent_id: AgentId.nullable(),
  conversation_id: z.string().regex(/^chn_[A-Za-z0-9_-]{1,64}$/).nullable(),
  /** The tool of an MCP server. Only the events about such tools have one. */
  tool: z.string().nullable(),
  result: auditResult,
  /** A code, for example `permission`. */
  reason: z.string().max(64).nullable(),
  details: z.partialRecord(auditDetailKey, auditDetailValue),
});
export type AuditRecordView = z.infer<typeof auditRecordView>;

export const auditPersonView = z.object({
  id: UserId,
  /** The name now, not at the time of the record. Null: not found. */
  name: z.string().nullable(),
  /** `left`: not a member of this workspace now. */
  state: z.enum(['member', 'left']),
});
export type AuditPersonView = z.infer<typeof auditPersonView>;

export const auditRecordPage = z.object({
  /** Newest first. */
  items: auditRecordView.array().max(100),
  /** Each person that this page mentions, once. */
  people: auditPersonView.array(),
  /** Each Agent that this page mentions and the reader can see. */
  agents: z.object({ id: AgentId, name: z.string() }).array(),
  /** Set when there may be older records. Send it back as it is, as `cursor`; it says nothing else. */
  next_cursor: AuditId.nullable(),
  /** True: this request stopped at its limit before the end of the range. The page may then be short or empty. */
  scan_stopped: z.boolean(),
});
export type AuditRecordPage = z.infer<typeof auditRecordPage>;

/** A repeated name in the address means any of these: `?action=mcp.call_allowed&action=approval.decided`. */
export const auditRecordQuery = z.strictObject({
  action: auditActionName.array().max(50).optional(),
  exclude_action: auditActionName.array().max(50).optional(),
  actor_id: UserId.optional(),
  object_id: z.string().max(80).regex(/^[a-z]+_[A-Za-z0-9_:-]{1,75}$/).optional(),
  /** This moment included. */
  from: timestamp.optional(),
  /** This moment not included. */
  to: timestamp.optional(),
  tool: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).optional(),
  result: z.literal('blocked').optional(),
  cursor: AuditId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).refine(query => !query.from || !query.to || Date.parse(query.from) < Date.parse(query.to), {
  message: 'from must be before to',
});
export type AuditRecordQuery = z.infer<typeof auditRecordQuery>;

/** Answers 400, 401, 403, 429 or 503 besides the page. After 401, 403 or 503 a screen keeps no records. */
export const auditRecordApiPaths = { list: '/api/audit-records' } as const;
