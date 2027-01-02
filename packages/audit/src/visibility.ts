// Copyright (c) 2026 貝爾科技有限公司
import type { auditActions } from './schema.ts';

export type AuditAction = (typeof auditActions)[number];
export type AuditMetadata = Readonly<Record<string, unknown>>;
export type AuditValue = string | number | boolean | null | string[];

/** The workspace admin sees it: an object of this kind (null: none is given) and these metadata keys. */
const always = <const Kind extends string | null, const Keys extends readonly string[]>(object: Kind, ...keys: Keys) =>
  ({ show: 'always' as const, object, keys });
/** As above, but only while the admin can open the object itself, and unless shownByContent leaves the record out. */
const readable = <const Kind extends string, const Keys extends readonly string[]>(object: Kind, ...keys: Keys) =>
  ({ show: 'readable' as const, object, keys });
/** Not returned, such as a person's own activity, a thing whose page no longer opens, or a record that does not tell whose it is. */
const later = { show: 'later' } as const;
/** Not returned: the records of a direct message itself, of its messages and of its files. */
const never = { show: 'never' } as const;

type Rule = { show: 'always' | 'readable'; object: string | null; keys: readonly string[] } | typeof later | typeof never;

/**
 * What the workspace admin gets of each kind of audit record. An action left out does not compile, and a key left out is
 * dropped from the answer: a new action or key must be placed here before this list gives it.
 */
export const auditVisibility = {
  'auth.login': always(null, 'client'),
  'auth.logout': always(null),
  'auth.login_failed': always(null, 'stage'),
  'goal.created': readable('goal'),
  'goal.status_changed': readable('goal', 'from', 'to'),
  'space.created': readable('space'),
  'space.status_changed': readable('space', 'from', 'to'),
  'work_item.created': readable('work_item'),
  'work_item.status_changed': readable('work_item', 'from', 'to'),
  'work_item.claimed': readable('work_item', 'from', 'to', 'agent_id'),
  'work_item.released': readable('work_item', 'from', 'to', 'agent_id'),
  'wait.created': readable('wait'),
  'wait.status_changed': readable('wait', 'from', 'to'),
  'decision.created': readable('decision'),
  'decision.status_changed': readable('decision', 'from', 'to'),
  'source.created': readable('source'),
  'run_record.created': readable('run_record'),
  'run_record.status_changed': readable('run_record', 'from', 'to'),
  'channel.created': always('channel'),
  'channel.member_added': always('channel', 'conversation_id', 'member_id', 'exception', 'reason'),
  'channel.agent_auto_speak_changed': always('channel', 'from', 'to'),
  'channel.member_removed': always('channel', 'conversation_id', 'member_id', 'reason'),
  'message.created': readable('message', 'conversation_id', 'mention_count'),
  'message.edited': readable('message', 'conversation_id', 'mention_count'),
  'dm.created': never,
  'dm_message.created': never,
  'dm_message.edited': never,
  'dm_message.deleted': never,
  'dm_file.uploaded': never,
  'dm_file.deleted': never,
  'channel_file.uploaded': readable('channel_file', 'conversation_id', 'size'),
  'channel_file.deleted': later,
  'channel_file.downloaded': readable('channel_file', 'conversation_id', 'data_level', 'via'),
  'agent.created': readable('agent', 'kind', 'runtime'),
  'agent.updated': readable('agent', 'fields'),
  'agent.grants_changed': readable('agent', 'grant_count', 'excluded_count'),
  'group.created': always('group', 'member_count'),
  'group.member_added': always('group', 'member_id'),
  'group.member_removed': always('group', 'member_id'),
  'handoff.created': later,
  'task.status_changed': later,
  'approval.requested': always('approval', 'task_id', 'action_level'),
  'approval.decided': always('approval', 'from', 'to', 'reason'),
  'agent.emergency_stop': always(null, 'scope', 'task_count', 'schedule_count'),
  'approval.reaction_refused': always('approval', 'task_id', 'action_level'),
  'approval.delivery_refused': always('approval', 'task_id'),
  'bridge.paired': always('bridge'),
  'bridge.revoked': always('bridge'),
  'bridge.desktop_key_mismatch': always('bridge'),
  'computer_use.step_allowed': always('task', 'act', 'via'),
  'computer_use.grant_made': always('grant', 'approval_id'),
  'computer_use.grant_ended': always('grant', 'end_reason'),
  'computer_use.step_voided': always('approval', 'task_id'),
  'mcp.call_voided': always('approval', 'task_id'),
  'mcp.call_allowed': always('task'),
  'mcp.grant_made': always('grant'),
  'mcp.call_allowed_by_mark': always('task', 'via'),
  'mcp.server_accepted': always('mcp_change', 'tool_count', 'turned_off'),
  // Not server_key: it is a hash of the address without a secret, so a known address tells which service somebody used.
  'mcp.server_off': always(null, 'turned_off'),
  'mcp.tool_marked': always('mcp_mark'),
  'mcp.mark_revoked': always('mcp_mark', 'reason'),
  'member.tier_changed': always('user', 'before', 'after', 'succession'),
  'member.revoked': always('user', 'tier'),
  'tenant.tiers_display_changed': always(null),
  'tenant.admin_designee_changed': later,
  'member.tier_change_requested': always('change_request', 'target_id', 'kind', 'to_tier'),
  'member.tier_change_cooling': always('change_request', 'target_id', 'kind', 'to_tier'),
  'member.tier_change_confirmed': always('change_request', 'target_id', 'kind', 'to_tier'),
  'member.tier_change_rejected': always('change_request', 'target_id', 'kind', 'to_tier'),
  'member.tier_change_withdrawn': always('change_request', 'target_id', 'kind', 'to_tier'),
  'member.tier_change_expired': always('change_request', 'target_id', 'kind', 'to_tier'),
  'member.tier_change_void': always('change_request', 'target_id', 'kind', 'to_tier'),
  'member_request.created': always('member_request', 'member_id', 'requester_id', 'to_tier', 'outcome'),
  'member_request.applied': always('member_request', 'member_id', 'requester_id', 'to_tier', 'outcome'),
  'member_request.declined': always('member_request', 'member_id', 'requester_id', 'to_tier', 'outcome'),
  'member_request.withdrawn': always('member_request', 'member_id', 'requester_id', 'to_tier', 'outcome'),
  'member_request.expired': always('member_request', 'member_id', 'requester_id', 'to_tier'),
  'member_request.void': always('member_request', 'member_id', 'requester_id', 'to_tier'),
  'member_request.comment_removed': always('member_request', 'author_id'),
  // A change that a staff agent prepared for its own person. Whom it is about is given only once it was made: before that nothing
  // happened to them, and only the person who asked can open the draft. A refusal names the task, for there is no draft then.
  'change_draft.created': always('change_draft', 'change_kind', 'agent_id'),
  'change_draft.refused': always('task', 'change_kind', 'agent_id', 'reason'),
  'change_draft.applied': always('change_draft', 'change_kind', 'agent_id', 'member_id'),
  'change_draft.cancelled': always('change_draft', 'change_kind', 'agent_id'),
  'change_draft.expired': always('change_draft', 'change_kind', 'agent_id'),
  'change_draft.void': always('change_draft', 'change_kind', 'agent_id'),
  'access_request.created': always('access_request', 'kind', 'requester_id'),
  'access_request.granted': always('access_request', 'kind', 'requester_id'),
  'access_request.declined': always('access_request', 'kind', 'requester_id'),
  'access_request.withdrawn': always('access_request', 'kind', 'requester_id'),
  'access_request.expired': always('access_request', 'kind', 'requester_id'),
  'access_request.void': always('access_request', 'kind', 'requester_id'),
  'invitation.created': always('invitation', 'tier', 'channel_count'),
  'invitation.canceled': always('invitation', 'reason'),
  'invitation.accepted': always('invitation', 'tier', 'channel_count', 'first_core'),
  'invitation.first_core_created': always('invitation', 'reason'),
  'workspace.admin_transferred': always('tenant', 'from_user_id', 'to_user_id', 'reason'),
  'member.left': always('user', 'tier'),
  'task.engine_changed': later,
  'kb.source_created': always('kb_source'),
  'kb.source_updated': always('kb_source', 'fields'),
  'kb.sync_triggered': always('kb_source', 'outcome'),
  'kb.import_requested': always('kb_source', 'outcome'),
  'kb.space_updated': always('kb_space', 'classification', 'max_level', 'first_setup'),
  'kb.import_preview_created': always('kb_import_preview', 'source_id', 'folder_count'),
  'kb.import_preview_applied': always('kb_import_preview'),
  'kb.import_preview_void': always('kb_import_preview', 'reason'),
  'kb.doc_shared_to_company': later,
  'kb.doc_edited': later,
  'kb.doc_restored': later,
  'kb.personal_space_purged': later,
  'kb.departed_export': later,
  'kb.doc_archived': later,
  'kb.doc_trashed': later,
  'kb.doc_untrashed': later,
  'kb.doc_moved': later,
  'kb.doc_renamed': later,
  'kb.doc_purged': later,
  'kb.doc_held': later,
  'kb.owner_allowance_ended': later,
  'kb.link_repairs_confirmed': later,
  'kb.link_repairs_written': later,
  'drive.linked': always(null),
  'drive.unlinked': always('user'),
  'drive.revoke_failed': always('user'),
  'drive.file_read': later,
  'agent.position_changed': readable('agent', 'position_before', 'position_after'),
  'agent.position_change_requested': always('change_request', 'target_id', 'kind', 'to_tier'),
  'agent.position_change_confirmed': always('change_request', 'target_id', 'kind', 'to_tier'),
  'agent.position_change_rejected': always('change_request', 'target_id', 'kind', 'to_tier'),
  'agent.position_change_withdrawn': always('change_request', 'target_id', 'kind', 'to_tier'),
  'agent.position_change_expired': always('change_request', 'target_id', 'kind', 'to_tier'),
  'agent.position_change_void': always('change_request', 'target_id', 'kind', 'to_tier'),
  'authz.d1_migrated': always('tenant', 'agent_count', 'review_count', 'dropped_count'),
  'authz.d1_review_confirmed': always('permission_review', 'agent_id', 'review_kind', 'remedy'),
  'authz.d1_review_dropped': always('permission_review', 'agent_id', 'review_kind', 'remedy'),
  'authz.agent_refused': always('agent', 'agent_id', 'stage', 'reason'),
  'level_raise.requested': always('level_raise', 'task_id', 'from_level', 'to_level'),
  'level_raise.decided': always('level_raise', 'task_id', 'from_level', 'to_level', 'status', 'via'),
  'task.instruction_added': later,
  'attachment.uploaded': later,
  'attachment.deleted': later,
  'attachment.downloaded': later,
  'dm_file.downloaded': never,
  'kb.doc_opened': later,
  'access.denied': readable('channel_file', 'kind', 'conversation_id'),
  'task.level_raised': always('task', 'from', 'to', 'cause'),
  'kb.passages_delivered': later,
  'attachment.purged': later,
  'schedule.created': readable('schedule'),
  'schedule.updated': readable('schedule', 'fields'),
  'schedule.deleted': later,
  'schedule.fired': readable('schedule', 'trigger', 'status'),
  'schedule.completed': readable('schedule'),
  'schedule.webhook_token_rotated': readable('schedule'),
  'schedule.folded': readable('schedule', 'trigger', 'folded'),
  'skill.created': later,
  'skill.updated': later,
  'skill.restored': later,
  'skill.deleted': later,
  'skill.installed': later,
  'skill.uninstalled': later,
  'decision_card.requested': later,
  'decision_card.decided': later,
  'approval.resubmitted': always('approval', 'task_id', 'approval_id'),
  'decision_card.timed_out': later,
  'kb.question_answered': later,
  'kb.exclude_changed': always(null, 'pattern_count', 'added_count', 'removed_count'),
  'task.local_refused': always('task', 'reason'),
  'message.removal_requested': always('message', 'conversation_id', 'reason'),
  'message.removal_rejected': always('message', 'conversation_id', 'reason'),
  'message.removal_withdrawn': always('message', 'conversation_id', 'reason'),
  'message.removal_expired': always('message', 'conversation_id', 'reason'),
  'message.removed': always('message', 'conversation_id', 'reason'),
  'task.secret_masked': always('task', 'source'),
  'a2a.dispatched': always('task', 'channel_id', 'agent_id', 'decision', 'reason'),
  'a2a.claim_checked': always('task', 'channel_id', 'agent_id', 'decision', 'reason'),
  'task.output_removed': later,
  'task.attachment_removed': later,
  'staff_plan.created': later,
  'staff_plan.fallback': later,
  'staff_plan.proposed': later,
  'staff_plan.confirmed': later,
  'staff_plan.cancelled': later,
  'a2a.replied': always('task', 'channel_id', 'decision', 'reason', 'late'),
  'a2a.merged': always('task', 'channel_id', 'decision', 'reason', 'late'),
  'a2a.held': always('task', 'channel_id', 'decision', 'reason', 'late'),
  'a2a.released': always('message', 'channel_id', 'decision', 'reason', 'late', 'edited'),
  'a2a.asked': always('task', 'channel_id', 'decision', 'reason'),
  'a2a.ask_released': always('question', 'channel_id', 'decision', 'reason', 'edited'),
  'agent.paused': always('agent_pause', 'pause_scope', 'agent_id', 'channel_id'),
  'agent.unpaused': always('agent_pause', 'pause_scope', 'agent_id', 'channel_id'),
  'takeover.requested': always('takeover', 'task_id', 'reason'),
  'takeover.decided': always('takeover', 'task_id', 'outcome', 'reason'),
  'takeover.reopened': always('takeover', 'task_id', 'to'),
  'payment.requested': always('payment', 'task_id'),
  'payment.card_fill_allowed': always('payment', 'task_id'),
  'payment.submitted': always('payment', 'task_id'),
  'payment.voided': always('payment', 'task_id', 'reason'),
  'tenant.external_service_changed': always('tenant', 'service', 'enabled'),
  'task.external_service_used': always('task', 'service'),
  'task.external_service_unexpected': always('task', 'service', 'reason'),
  'task.external_service_refused': always('task', 'service', 'refused'),
  'promotion.requested': readable('promotion', 'target_kind', 'message_count'),
  'promotion.accepted': readable('promotion', 'target_kind', 'message_count'),
  'promotion.declined': readable('promotion', 'target_kind', 'message_count'),
  'promotion.withdrawn': readable('promotion', 'target_kind', 'message_count'),
  'promotion.expired': readable('promotion', 'target_kind', 'message_count'),
  'kb.doc_shared_by_mention': later,
  'kb.share_revoked': later,
  'org_unit.created': always('org_unit', 'kind', 'channel_id', 'lead_id', 'data_level'),
  'org_unit.renamed': always('org_unit'),
  'org_unit.archived': always('org_unit'),
  'org_unit.unarchived': always('org_unit'),
  'org_unit.member_added': always('org_unit', 'member_kind', 'member_id', 'role'),
  'org_unit.member_removed': always('org_unit', 'member_kind', 'member_id', 'role'),
  'org_unit.lead_vacated': always('org_unit', 'member_id'),
  'dispatch.created': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted', 'agent_id'),
  'dispatch.accepted': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted', 'agent_id'),
  'dispatch.returned': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted', 'agent_id'),
  'dispatch.redispatched': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted', 'agent_id'),
  'dispatch.transfer_requested': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted',
    'agent_id'),
  'dispatch.transfer_decided': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted',
    'agent_id'),
  'dispatch.transfer_withdrawn': readable('dispatch_card', 'status'),
  'dispatch.submitted': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted', 'agent_id'),
  'dispatch.stopped': readable('dispatch_card', 'status'),
  'dispatch.cap_blocked': always('dispatch_card', 'status', 'agent_id'),
  'dispatch.confirmed': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted', 'agent_id'),
  'dispatch.reviewed': readable('dispatch_card', 'status', 'accepted', 'agent_id', 'refused'),
  'dispatch.review_asked_origin': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted',
    'agent_id'),
  'dispatch.auto_accepted': readable('dispatch_card', 'status'),
  'dispatch.self_completed': readable('dispatch_card', 'status', 'return_code', 'approved', 'by_rule', 'accepted',
    'agent_id'),
  'dispatch.archived': readable('dispatch_card', 'status'),
  'dispatch.rollup_noted': later,
  'dispatch.task_refused': always('dispatch_card', 'status', 'agent_id', 'refusal'),
  'table.created': readable('table', 'scope', 'channel_id', 'data_level', 'agent_id'),
  'table.renamed': readable('table'),
  'table.level_changed': readable('table', 'from', 'to'),
  'table.archived': later,
  'table.column_added': readable('table', 'kind'),
  'table.column_updated': readable('table', 'fields'),
  'table.column_removed': readable('table'),
  'table.rows_added': readable('table', 'rows', 'agent_id'),
  'table.row_updated': readable('table', 'agent_id'),
  'task.taken_over': later,
  'task.takeover_refused': later,
  'memory.created': later,
  'memory.updated': later,
  'memory.pinned': later,
  'memory.unpinned': later,
  'memory.deleted': later,
  'memory.rejected': later,
  'memory.confirmed': later,
  'memory.refused': later,
  'dispatch.overdue_notified': readable('dispatch_card', 'recipients'),
} as const satisfies Record<AuditAction, Rule>;

type Rules = typeof auditVisibility;
type ShownRule = Extract<Rules[AuditAction], { object: unknown }>;
/** The kinds of object that the rules name. The kind is taken from the action alone. */
export type AuditShownKind = NonNullable<ShownRule['object']>;
/** The kinds that a readable rule names: for these there is a check that the admin can open the object. */
export type AuditReadableKind = Extract<ShownRule, { show: 'readable' }>['object'];

const fixedKeys = ['agent_id', 'conversation_id', 'channel_id', 'reason', 'refused', 'refusal', 'end_reason'] as const;
type FixedKey = (typeof fixedKeys)[number];
export type AuditShownKey = Exclude<ShownRule['keys'][number], FixedKey>;
const isFixed = (key: string): key is FixedKey => (fixedKeys as readonly string[]).includes(key);

/** The rule of an action that can be shown. Any other name, known or not, has none. */
export function auditShownRule(action: string): ShownRule | undefined {
  if (!Object.hasOwn(auditVisibility, action)) return undefined;
  const rule = auditVisibility[action as AuditAction];
  return 'object' in rule ? rule : undefined;
}

export const shownAuditActions = (Object.keys(auditVisibility) as AuditAction[]).filter((action) => auditShownRule(action));

const blockedActions: readonly string[] = [
  'auth.login_failed', 'access.denied', 'approval.reaction_refused', 'approval.delivery_refused', 'task.local_refused',
  'computer_use.step_voided', 'mcp.call_voided', 'authz.agent_refused', 'dispatch.cap_blocked', 'dispatch.task_refused',
  'payment.voided', 'change_draft.refused', 'task.external_service_refused',
] satisfies AuditAction[];

/** blocked: a refusal or voiding listed here. other: every other record, even a decline or a return. It does not mean success. */
export function auditOutcome(action: string, metadata: AuditMetadata): 'blocked' | 'other' {
  const blocked = blockedActions.includes(action)
    || (action.startsWith('a2a.') && metadata.decision === 'refused')
    || (action === 'dispatch.reviewed' && typeof metadata.refused === 'string')
    || (action === 'approval.decided' && metadata.to === 'rejected');
  return blocked ? 'blocked' : 'other';
}

/** Two kinds of record are left out for what they say: an access.denied not of a channel file, a promotion.* not made in a channel. */
function shownByContent(action: string, metadata: AuditMetadata) {
  if (action === 'access.denied') return metadata.kind === 'channel_file';
  if (action.startsWith('promotion.')) return metadata.source_kind === 'channel';
  return true;
}

function shownValue(value: unknown): value is AuditValue {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));
}

export interface AuditParts {
  agentId: string | null;
  /** A channel, never a direct message or a task. */
  conversationId: string | null;
  reason: string | null;
  details: (readonly [AuditShownKey, AuditValue])[];
}

/** What the rule of the action lets out of the metadata, or undefined when the record is not shown at all. */
export function auditParts(action: string, metadata: AuditMetadata): AuditParts | undefined {
  const rule = auditShownRule(action);
  if (!rule || !shownByContent(action, metadata)) return undefined;
  const allowed: readonly (AuditShownKey | FixedKey)[] = rule.keys;
  const text = (key: FixedKey, format: RegExp) => {
    const value = allowed.includes(key) ? metadata[key] : undefined;
    return typeof value === 'string' && format.test(value) ? value : null;
  };
  const channel = /^chn_[A-Za-z0-9_-]{1,64}$/;
  const code = /^[a-z0-9_]{1,64}$/;
  const reason = text('reason', code) ?? text('refused', code) ?? text('refusal', code) ?? text('end_reason', code);
  const details: AuditParts['details'] = [];
  for (const key of allowed) {
    const value = metadata[key];
    if (!isFixed(key) && shownValue(value)) details.push([key, value]);
  }
  return {
    agentId: text('agent_id', /^agt_[A-Za-z0-9_-]{1,64}$/),
    conversationId: text('conversation_id', channel) ?? text('channel_id', channel),
    // The Bridge of the asking task is told only 'permission' for a limited source; the admin is told the same.
    reason: reason === 'limited_source' ? 'permission' : reason,
    details,
  };
}
