// Copyright (c) 2026 貝爾科技有限公司
import { z } from 'zod';
import { assertNoCredentialFields, assertNoCredentialPatterns } from './credentials.ts';
import { maskRuleCodes } from './secret-mask.ts';

export const auditActions = [
  'auth.login', 'auth.logout', 'auth.login_failed',
  'goal.created', 'goal.status_changed',
  'space.created', 'space.status_changed',
  'work_item.created', 'work_item.status_changed',
  'work_item.claimed', 'work_item.released',
  'wait.created', 'wait.status_changed',
  'decision.created', 'decision.status_changed',
  'source.created',
  'run_record.created', 'run_record.status_changed',
  'channel.created', 'channel.member_added', 'channel.agent_auto_speak_changed',
  'channel.member_removed',
  'message.created', 'message.edited',
  'dm.created', 'dm_message.created',
  'dm_message.edited', 'dm_message.deleted', 'dm_file.uploaded', 'dm_file.deleted',
  'channel_file.uploaded', 'channel_file.deleted', 'channel_file.downloaded',
  'agent.created', 'agent.updated', 'agent.grants_changed',
  'group.created', 'group.member_added', 'group.member_removed',
  'handoff.created', 'task.status_changed', 'approval.requested', 'approval.decided', 'agent.emergency_stop',
  'approval.reaction_refused', 'approval.delivery_refused',
  'bridge.paired', 'bridge.revoked',
  'bridge.desktop_key_mismatch',
  'computer_use.step_allowed', 'computer_use.grant_made', 'computer_use.grant_ended',
  'computer_use.step_voided',
  'mcp.call_voided',
  'mcp.call_allowed',
  // a grant of one MCP tool made from an approved card (object = the grant); its end is computer_use.grant_ended.
  'mcp.grant_made',
  'mcp.call_allowed_by_mark',
  'mcp.server_accepted', 'mcp.server_off', 'mcp.tool_marked', 'mcp.mark_revoked',
  'member.tier_changed', 'member.revoked', 'tenant.tiers_display_changed', 'tenant.admin_designee_changed',
  'member.tier_change_requested', 'member.tier_change_cooling', 'member.tier_change_confirmed',
  'member.tier_change_rejected', 'member.tier_change_withdrawn', 'member.tier_change_expired', 'member.tier_change_void',
  // Requests to raise a tier: ids, the tier asked for and how it ended. Never a comment's text, nor the channel.
  'member_request.created', 'member_request.applied', 'member_request.declined', 'member_request.withdrawn',
  'member_request.expired', 'member_request.void', 'member_request.comment_removed',
  // Requests to see a channel or a personal document: ids and the kind only, never which channel or document.
  'change_draft.created', 'change_draft.refused', 'change_draft.applied', 'change_draft.cancelled',
  'change_draft.expired', 'change_draft.void',
  'access_request.created', 'access_request.granted', 'access_request.declined', 'access_request.withdrawn',
  'access_request.expired', 'access_request.void',
  'invitation.created', 'invitation.canceled', 'invitation.accepted',
  'invitation.first_core_created',
  'workspace.admin_transferred', 'member.left',
  'task.engine_changed',
  'kb.source_created', 'kb.source_updated', 'kb.sync_triggered', 'kb.import_requested', 'kb.space_updated',
  'kb.import_preview_created', 'kb.import_preview_applied', 'kb.import_preview_void',
  'kb.doc_shared_to_company',
  'kb.doc_edited', 'kb.doc_restored',
  'kb.personal_space_purged',
  'kb.departed_export',
  'kb.doc_archived', 'kb.doc_trashed', 'kb.doc_untrashed',
  'kb.doc_moved',
  'kb.doc_renamed',
  'kb.doc_purged',
  'kb.doc_held', 'kb.owner_allowance_ended',
  'kb.link_repairs_confirmed', 'kb.link_repairs_written',
  'drive.linked', 'drive.unlinked', 'drive.revoke_failed', 'drive.file_read',
  'agent.position_changed', 'agent.position_change_requested', 'agent.position_change_confirmed',
  'agent.position_change_rejected', 'agent.position_change_withdrawn', 'agent.position_change_expired',
  'agent.position_change_void',
  'authz.d1_migrated', 'authz.d1_review_confirmed', 'authz.d1_review_dropped', 'authz.agent_refused',
  'level_raise.requested', 'level_raise.decided', 'task.instruction_added', 'attachment.uploaded', 'attachment.deleted',
  'attachment.downloaded', 'dm_file.downloaded', 'kb.doc_opened', 'access.denied', 'task.level_raised',
  // Knowledge passages handed to an Agent, one entry per document and delivery. Never titles or text.
  'kb.passages_delivered',
  'attachment.purged',
  'schedule.created', 'schedule.updated', 'schedule.deleted', 'schedule.fired', 'schedule.completed',
  'schedule.webhook_token_rotated', 'schedule.folded',
  'skill.created', 'skill.updated', 'skill.restored', 'skill.deleted', 'skill.installed', 'skill.uninstalled',
  'decision_card.requested', 'decision_card.decided', 'approval.resubmitted',
  'decision_card.timed_out',
  'kb.question_answered',
  'kb.exclude_changed',
  'task.local_refused',
  'message.removal_requested', 'message.removal_rejected', 'message.removal_withdrawn', 'message.removal_expired',
  'message.removed',
  'task.secret_masked',
  // an Agent message asked another Agent (object = the asking task), and the claim of a reply task checked W-1
  // again (object = the reply task). Ids, the decision, its reason code and the data ceiling only (AI-7, AG-9).
  'a2a.dispatched', 'a2a.claim_checked',
  'task.output_removed', 'task.attachment_removed',
  'staff_plan.created', 'staff_plan.fallback',
  'staff_plan.proposed', 'staff_plan.confirmed', 'staff_plan.cancelled',
  // a reply task (or the asker's merged run) answered an Agent message (object = the answering task), and an
  // ask group closed at its deadline (object = the merged task). Ids, the decision and its reason code only (AI-7).
  'a2a.replied', 'a2a.merged',
  'a2a.held', 'a2a.released',
  // Agent to Agent: a fixed question about a work item, posted or refused (object = the asking task; one record each, the code and
  // the item id only when well formed), and the owner's approval of a held question (object = the card; never the text).
  'a2a.asked', 'a2a.ask_released',
  // Agent to Agent: a pause added or lifted (object = the pause; scope and ids only).
  'agent.paused', 'agent.unpaused',
  // 「請你接手」 cards and payment approvals: ids, the site's origin, the reason, amounts in minor units and the
  // currency. Never a card number, a security code, what the person typed or the Agent's note.
  'takeover.requested', 'takeover.decided', 'takeover.reopened',
  'payment.requested', 'payment.card_fill_allowed', 'payment.submitted', 'payment.voided',
  'tenant.external_service_changed',
  'task.external_service_used', 'task.external_service_unexpected',
  'task.external_service_refused',
  'promotion.requested', 'promotion.accepted', 'promotion.declined', 'promotion.withdrawn', 'promotion.expired',
  'kb.doc_shared_by_mention',
  'kb.share_revoked',
  'org_unit.created', 'org_unit.renamed', 'org_unit.archived', 'org_unit.unarchived',
  'org_unit.member_added', 'org_unit.member_removed', 'org_unit.lead_vacated',
  'dispatch.created', 'dispatch.accepted', 'dispatch.returned', 'dispatch.redispatched', 'dispatch.transfer_requested',
  'dispatch.transfer_decided', 'dispatch.transfer_withdrawn', 'dispatch.submitted', 'dispatch.stopped', 'dispatch.cap_blocked',
  'dispatch.confirmed', 'dispatch.reviewed', 'dispatch.review_asked_origin', 'dispatch.auto_accepted', 'dispatch.self_completed',
  'dispatch.archived', 'dispatch.rollup_noted', 'dispatch.task_refused',
  // shared tables (object = the table): its shape and level, column ids and kinds, never a name or a cell.
  'table.created', 'table.renamed', 'table.level_changed', 'table.archived',
  'table.column_added', 'table.column_updated', 'table.column_removed',
  // an Agent's rows into a table (count only) and its change of one row (the row id); people's cell edits are not
  // audited one by one. The agent and the task are named on these and on an Agent's table.created.
  'table.rows_added', 'table.row_updated',
  'task.taken_over', 'task.takeover_refused',
  'memory.created', 'memory.updated', 'memory.pinned', 'memory.unpinned', 'memory.deleted', 'memory.rejected',
  'memory.confirmed', 'memory.refused',
  'dispatch.overdue_notified',
] as const;

export const auditSystemActions = [
  'access_request.expired',
  'agent.position_change_expired',
  'agent.position_change_void',
  'change_draft.expired',
  'change_draft.void',
  'decision_card.timed_out',
  'member.tier_change_expired',
  'member.tier_change_void',
  'member_request.expired',
  'member_request.void',
  'message.removal_expired',
  'schedule.fired',
] as const satisfies readonly (typeof auditActions)[number][];

const state = z.string().regex(/^[a-z_]{1,24}$/);
const kbRepo = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);
const tier = z.enum(['core', 'inner', 'outer', 'guest']);
const dataLevel = z.enum(['public', 'internal', 'confidential', 'secret']);
const objectId = z.string().regex(/^[a-z]+_[A-Za-z0-9_-]{4,64}$/);
const importPreviewId = z.string().regex(/^kip_[0-9a-f]{32}$/);
const importItemCount = z.number().int().nonnegative().max(50);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const webOrigin = z.string().max(300).regex(/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const minorUnits = z.number().int().nonnegative().max(100_000_000_000);
const memoryExternalCode = z.string()
  .regex(/^(webhook|no_tool_record|drive|local|guest_channel|a2a|dispatched|tool:[A-Za-z0-9_.-]{1,100})$/);
// Chat audit records carry IDs and sizes only, never message text or topic names.
const metadata = z.union([
  z.strictObject({ from: state, to: state }),
  z.strictObject({ from: state, to: state, agent_id: objectId }),
  z.strictObject({ from: state, to: state, reason: z.enum(['task_ended', 'permission', 'emergency_stop']) }),
  z.strictObject({ act: z.enum(['read', 'click', 'type', 'key', 'scroll', 'navigate', 'launch', 'fill']), bundle_id: z.string().min(1).max(255),
    via: z.literal('app_setting') }),
  z.strictObject({ act: z.enum(['read', 'click', 'type', 'key', 'scroll', 'navigate', 'launch', 'fill']), bundle_id: z.string().min(1).max(255),
    via: z.literal('grant'), grant_id: objectId }),
  z.strictObject({ approval_id: objectId, bundle_id: z.string().min(1).max(255) }),
  z.strictObject({ server_key: z.string().regex(/^[0-9a-f]{32}$/), tool: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
    grant_id: objectId }),
  z.strictObject({ server_key: z.string().regex(/^[0-9a-f]{32}$/), tool: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
    via: z.literal('mark') }),
  // MCP changes the person confirmed on their Mac: what server and tool, never a target nor an argument.
  z.strictObject({ server_key: z.string().regex(/^[0-9a-f]{32}$/), tool_count: z.number().int().nonnegative().max(500),
    turned_off: z.number().int().nonnegative().max(500) }),
  z.strictObject({ server_key: z.string().regex(/^[0-9a-f]{32}$/), turned_off: z.number().int().nonnegative().max(500) }),
  z.strictObject({ server_key: z.string().regex(/^[0-9a-f]{32}$/), tool: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
    mark_id: objectId }),
  z.strictObject({ server_key: z.string().regex(/^[0-9a-f]{32}$/), tool: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
    mark_id: objectId, reason: z.enum(['schema_changed', 'tool_off']) }),
  z.strictObject({ end_reason: z.enum(['taken_back', 'replaced', 'expired', 'new_conversation', 'new_pairing', 'bridge_revoked',
    'switch_off', 'key_mismatch', 'emergency_stop']) }),
  z.strictObject({ stage: z.enum(['callback', 'sign_in', 'desktop_redeem']) }),
  z.strictObject({ client: z.literal('desktop') }),
  z.strictObject({
    conversation_id: objectId,
    member_id: objectId.optional(),
    mention_count: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({ member_id: objectId }),
  z.strictObject({ conversation_id: objectId, member_id: objectId, exception: z.literal(true) }),
  z.strictObject({ conversation_id: objectId, member_id: objectId, exception: z.literal(true), reason: z.literal('tier_sweep') }),
  z.strictObject({ conversation_id: objectId, member_id: objectId, reason: z.enum(['tier_lowered', 'tier_sweep']) }),
  z.strictObject({ kind: z.enum(['department', 'project']), channel_id: objectId, lead_id: objectId,
    data_level: z.enum(['public', 'internal', 'confidential', 'secret']) }),
  z.strictObject({ member_kind: z.enum(['user', 'agent']), member_id: objectId, role: z.enum(['lead', 'member']) }),
  z.strictObject({ status: state, return_code: z.enum(['no_access', 'no_time', 'unclear', 'not_mine', 'other']).optional(),
    approved: z.boolean().optional(), by_rule: z.literal(true).optional(), reclaimed: z.literal(true).optional(),
    transfer_withdrawn: z.boolean().optional(), stopped: z.literal(true).optional(), agent_id: objectId.optional(),
    upstream: z.literal(true).optional(),
    // dispatch.task_refused: why no task was opened for agent_id, which holds the card.
    refusal: z.enum(['asker_cannot_read', 'not_usable', 'not_assignable', 'over_ceiling', 'cloud_agent', 'ended', 'redo_limit']).optional() }),
  z.strictObject({ status: state, accepted: z.boolean().optional(), cleared: z.literal(true).optional(),
    agent_id: objectId.optional() }),
  z.strictObject({ refused: z.enum(['not_reviewer', 'card_changed', 'not_submitted', 'reason_required', 'not_found']) }),
  z.strictObject({ recipients: z.number().int().min(1).max(16) }),
  z.strictObject({ conversation_id: objectId, previous_body_hmac: sha256 }),
  z.strictObject({ conversation_id: objectId, file_count: z.number().int().min(0).max(5) }),
  z.strictObject({ conversation_id: objectId, size: z.number().int().positive() }),
  z.strictObject({ data_level: dataLevel, via: z.literal('web'), rev: z.number().int().positive().optional() }),
  z.strictObject({ data_level: dataLevel, via: z.enum(['bridge', 'agent']), task_id: objectId, agent_id: objectId }),
  z.strictObject({ conversation_id: objectId, data_level: dataLevel.optional(), via: z.literal('web') }),
  z.strictObject({ kind: z.enum(['attachment', 'kb_doc']), result: z.literal('not_accessible') }),
  // A task's level rises: with a shared table here, with the knowledge base or Drive below.
  z.strictObject({ from: dataLevel, to: dataLevel, cause: z.literal('table') }),
  z.strictObject({ kind: z.enum(['dm_file', 'channel_file']), result: z.literal('not_accessible'), conversation_id: objectId }),
  z.strictObject({ from: dataLevel, to: dataLevel, cause: z.enum(['kb', 'drive']) }),
  // Passages handed over with a claim or as search results.
  z.strictObject({ data_level: dataLevel, via: z.enum(['claim', 'search']), task_id: objectId, agent_id: objectId }),
  z.strictObject({ conversation_id: objectId, shared_count: z.number().int().nonnegative(),
    skipped_count: z.number().int().nonnegative() }),
  z.strictObject({ user_id: objectId, removed_count: z.number().int().positive(),
    removed_via: z.enum(['sync', 'mention', 'request']).array().min(1).max(3) }),
  z.strictObject({ member_count: z.number().int().nonnegative() }),
  z.strictObject({ grant_count: z.number().int().nonnegative().nullable(), excluded_count: z.number().int().nonnegative().nullable().optional(),
    guest_ask_before: z.boolean().optional(), guest_ask_after: z.boolean().optional() }),
  z.strictObject({ before: tier, after: tier, sole_core: z.literal(true).optional(), succession: z.literal(true).optional() }),
  z.strictObject({ from_user_id: objectId.nullable(), to_user_id: objectId, reason: z.enum(['handover', 'leave', 'bell_tech']) }),
  z.strictObject({ reason: z.enum(['inviter_demoted', 'inviter_removed', 'inviter_lost_right', 'bell_tech']) }),
  z.strictObject({ target_id: objectId, kind: z.enum(['downgrade', 'remove', 'promote', 'scope']), to_tier: tier.nullable() }),
  z.strictObject({ member_id: objectId, requester_id: objectId, to_tier: tier, outcome: z.enum(['tier', 'channel']).optional() }),
  // A change a staff agent prepared: which agent and what kind, never an email address or a channel.
  z.strictObject({ change_kind: z.enum(['tier', 'channel', 'invite']), agent_id: objectId, member_id: objectId.optional() }),
  z.strictObject({ agent_id: objectId, change_kind: z.enum(['tier', 'channel', 'invite']).optional(),
    reason: z.enum(['not_here', 'one_per_run', 'limit', 'duplicate', 'not_found']) }),
  // A request to see a channel or a personal document: never which one, so the audit log does not show a personal document exists.
  z.strictObject({ kind: z.enum(['channel', 'doc']), requester_id: objectId }),
  z.strictObject({ comment_id: objectId, author_id: objectId }),
  z.strictObject({ position_before: tier.nullable(), position_after: tier, sole_core: z.literal(true).optional() }),
  z.strictObject({ agent_id: objectId, review_kind: z.enum(['approve_grant', 'channel_grant', 'role_grant', 'widened']),
    batch_id: z.string().regex(/^bat_[a-f0-9]{32}$/).optional(),
    remedy: z.enum(['exclude', 'position', 'channel_scope']).optional() }),
  z.strictObject({ agent_count: z.number().int().nonnegative(), review_count: z.number().int().nonnegative(),
    dropped_count: z.number().int().nonnegative(), sole_core: z.literal(true).optional() }),
  z.strictObject({ agent_id: objectId, stage: z.enum(['assign', 'claim', 'handoff']),
    reason: z.enum(['position_mismatch', 'chain_owner', 'chain_reach']) }),
  z.strictObject({ tier, channel_count: z.number().int().nonnegative().optional(),
    skipped_channel_count: z.number().int().nonnegative().optional(), first_core: z.literal(true).optional() }),
  z.strictObject({
    kind: z.enum(['staff', 'personal', 'team']),
    runtime: z.enum(['bridge', 'cloud']),
    prompt_length: z.number().int().nonnegative(),
    prompt_sha256: sha256,
    grant_count: z.number().int().nonnegative(),
    template_id: z.string().regex(/^[a-z0-9-]{1,64}$/).nullable(),
  }),
  z.strictObject({
    fields: z.enum(['name', 'system_prompt', 'model', 'scope', 'capability', 'open_to_outer', 'guest_ask', 'channel_scope_id',
      'reasoning_effort', 'fallback_models', 'avatar', 'title', 'accept_agent_questions']).array().min(1),
    accept_agent_questions: z.boolean().optional(),
    prompt_length: z.number().int().nonnegative().optional(),
    prompt_sha256: sha256.optional(),
    sole_core: z.literal(true).optional(),
  }),
  z.strictObject({
    task_id: objectId,
    to_agent_id: objectId,
    hop: z.number().int().min(1).max(10),
    action_level: z.enum(['A0', 'A1', 'A2', 'A3']),
    data_level: z.enum(['public', 'internal', 'confidential', 'secret']),
    parent_task_id: objectId.nullable(),
  }),
  z.strictObject({ task_id: objectId, action_level: z.literal('A3') }),
  z.strictObject({ scope: z.enum(['mine', 'tenant']), task_count: z.number().int().nonnegative(),
    schedule_count: z.number().int().nonnegative() }),
  z.strictObject({
    engine: z.enum(['claude', 'codex', 'gemini', 'mock']),
    account: z.enum(['personal', 'company']),
    model: z.string().regex(/^$|^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/),
  }),
  z.strictObject({}),
  // table.created (level_changed uses from/to above; renamed and archived carry nothing).
  z.strictObject({
    scope: z.enum(['personal', 'channel', 'tenant']), channel_id: objectId.nullable(),
    data_level: z.enum(['public', 'internal', 'confidential', 'secret']), columns: z.number().int().min(0).max(30),
    agent_id: objectId.optional(), task_id: objectId.optional(),
  }),
  // table.rows_added and table.row_updated by an Agent.
  z.strictObject({ rows: z.number().int().min(1).max(50), agent_id: objectId, task_id: objectId }),
  z.strictObject({ row_id: objectId, agent_id: objectId, task_id: objectId }),
  // table.column_added, table.column_updated (which fields changed), table.column_removed.
  z.strictObject({
    column_id: objectId,
    kind: z.enum(['text', 'number', 'date', 'checkbox', 'select', 'person', 'url']).optional(),
    fields: z.array(z.enum(['kind', 'name', 'options', 'position', 'required'])).max(5).optional(),
  }),
  z.strictObject({ repo: kbRepo, sync_user_id: objectId.optional() }),
  z.strictObject({ fields: z.array(state).max(6) }),
  z.strictObject({ outcome: state }),
  z.strictObject({ kind: state, classification: z.enum(['public', 'internal', 'confidential', 'secret']).nullable(),
    max_level: z.enum(['public', 'internal', 'confidential', 'secret']).nullable().optional(),
    first_setup: z.literal(true).optional(), looks_personal: z.boolean().optional(),
    above_owner_level: z.literal(true).optional(), preview_id: importPreviewId.optional(),
    // The folder was frozen: its owner left, or is a member again and it is not unfrozen yet.
    owner_left: z.literal(true).optional() }),
  // An import preview: numbers when it is made; who would newly read something, by id, when it is applied.
  z.strictObject({ preview_id: importPreviewId, source_id: objectId, folder_count: z.number().int().min(1).max(50),
    new_readers: importItemCount, below_suggestion: importItemCount, source_unreadable: importItemCount }),
  z.strictObject({ preview_id: importPreviewId,
    confirmed: z.strictObject({ item_id: z.string().regex(/^ksp_[0-9a-f]{24}:[a-z_]{1,32}$/),
      kind: z.enum(['new_readers', 'below_suggestion', 'source_unreadable']) }).array().max(150),
    space_ids: z.string().regex(/^ksp_[0-9a-f]{24}$/).array().min(1).max(50),
    new_reader_ids: objectId.array(), hidden_readers: z.number().int().nonnegative(),
    hidden_new_readers: z.number().int().nonnegative() }),
  z.strictObject({ preview_id: importPreviewId, reason: z.enum(['stale', 'tier_changed', 'expired']) }),
  // kb.link_repairs_written has only rev: the version says what changed, the record never which file or document it was about.
  z.strictObject({ rev: z.number().int().positive(), from_rev: z.number().int().positive().optional() }),
  z.strictObject({ space_id: z.string().regex(/^ksp_[0-9a-f]{24}$/), doc_count: z.number().int().positive() }),
  // kb.departed_export: which part of how many (older rows have neither), how many documents and how many bytes of zip.
  z.strictObject({ doc_count: z.number().int().nonnegative(), bytes: z.number().int().positive(),
    part: z.number().int().positive().optional(), part_count: z.number().int().positive().optional() }),
  z.strictObject({ rev: z.number().int().positive(), archived: z.boolean() }),
  z.strictObject({ rev: z.number().int().positive(), from_space_id: objectId, to_space_id: objectId,
    from_level: z.enum(['public', 'internal', 'confidential', 'secret']),
    to_level: z.enum(['public', 'internal', 'confidential', 'secret']),
    operation_id: z.string().regex(/^kbo_[0-9a-f]{24}$/), updated_doc_count: z.number().int().min(0).optional(),
    // Whether somebody reads the document since the move who did not before. Records from before it was asked have none.
    readers_grew: z.boolean().optional() }),
  z.strictObject({ rev: z.number().int().positive(), from_path_hash: z.string().regex(/^[0-9a-f]{64}$/),
    to_path_hash: z.string().regex(/^[0-9a-f]{64}$/), operation_id: z.string().regex(/^kbo_[0-9a-f]{24}$/),
    updated_doc_count: z.number().int().min(0) }),
  z.strictObject({ doc_id: objectId, space_id: objectId, revision_count: z.number().int().min(0) }),
  // kb.doc_held: the document is the object; no path and no title.
  z.strictObject({ space_id: objectId, data_level: z.enum(['public', 'internal', 'confidential', 'secret']) }),
  // kb.owner_allowance_ended: the space is the object; how many documents, never which.
  z.strictObject({ space_id: objectId, doc_count: z.number().int().positive(),
    reason: z.enum(['level_raised', 'space_changed', 'owner_changed', 'owner_tier_lowered', 'owner_left']) }),
  // kb.link_repairs_confirmed: how many, never which file or document they were about.
  z.strictObject({ closed_repair_count: z.number().int().positive() }),
  z.strictObject({ admin_user_id: objectId.nullable() }),
  z.strictObject({ drive_file_id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/) }),
  z.strictObject({
    task_id: objectId, from_level: z.enum(['A0', 'A1', 'A2']), to_level: z.enum(['A1', 'A2', 'A3']),
    status: z.enum(['approved', 'rejected', 'expired']).optional(),
    via: z.enum(['button', 'reaction']).optional(),
  }),
  z.strictObject({ task_id: objectId, delivery: z.enum(['live', 'restart']) }),
  z.strictObject({
    mime_type: z.enum(['text/plain', 'text/markdown', 'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']),
    size: z.number().int().positive(), data_level: z.enum(['public', 'internal', 'confidential', 'secret']),
  }),
  z.strictObject({
    reason: z.enum(['unsent_expired', 'retention']),
    files: z.number().int().nonnegative(),
  }),
  z.strictObject({
    reason: z.enum(['member_left', 'member_request']),
    files: z.number().int().nonnegative(),
    kept_sent: z.number().int().nonnegative(),
  }),
  z.strictObject({
    trigger: z.enum(['cron', 'event', 'condition', 'webhook', 'test']),
    status: z.enum(['queued', 'waiting_owner', 'running', 'succeeded', 'failed', 'blocked_policy']),
  }),
  z.strictObject({
    trigger: z.enum(['cron', 'event', 'condition', 'webhook']),
    run_id: z.string().regex(/^run_[A-Za-z0-9_-]{1,64}$/),
    folded: z.number().int().positive(),
  }),
  z.strictObject({
    version: z.number().int().min(1),
    previous_version: z.number().int().min(1).optional(),
    restored_from: z.number().int().min(1).optional(),
    agent_id: objectId.optional(),
    agent_kind: z.enum(['staff', 'personal']).optional(),
    instructions_length: z.number().int().nonnegative().optional(),
    uninstalled_agent_ids: objectId.array().max(1000).optional(),
    name_length: z.number().int().nonnegative(),
    description_length: z.number().int().nonnegative(),
    body_length: z.number().int().nonnegative(),
    body_sha256: sha256,
  }),
  z.strictObject({
    task_id: objectId, options: z.number().int().min(2).max(4), on_timeout: z.enum(['stay', 'recommended', 'cancel']),
    due_in_minutes: z.number().int().positive(),
  }),
  z.strictObject({
    task_id: objectId.optional(),
    outcome: z.enum(['answered', 'timeout_recommended', 'timeout_cancel', 'stay', 'stopped']),
  }),
  z.strictObject({ task_id: objectId, approval_id: objectId }),
  z.strictObject({ task_id: objectId }),
  z.strictObject({ reason: z.enum(['handoff_other_agent', 'handoff_other_agent_notes', 'channel', 'other_person']) }),
  z.strictObject({
    has_source: z.boolean(),
    citation_count: z.number().int().nonnegative().max(1000),
  }),
  z.strictObject({
    conversation_id: objectId,
    request_id: z.string().regex(/^mrm_[a-f0-9]{32}$/),
    reason: z.enum(['credential', 'personal_data', 'confidential', 'other']),
    sole_core: z.literal(true).optional(),
    task_count: z.number().int().nonnegative().optional(),
    running_task_count: z.number().int().nonnegative().optional(),
    sent_task_count: z.number().int().nonnegative().optional(),
    summary_count: z.number().int().nonnegative().optional(),
    unlinked_summary_count: z.number().int().nonnegative().optional(),
    topic_message_count: z.number().int().nonnegative().optional(),
    promoted_object_count: z.number().int().nonnegative().optional(),
    memory_count: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    task_id: objectId,
    reason: z.enum(['credential', 'personal_data', 'confidential', 'other']),
    single_actor: z.literal(true),
    // output: 幕僚 notices, channel summaries and streamed text events replaced or deleted with it.
    staff_message_count: z.number().int().nonnegative().optional(),
    summary_count: z.number().int().nonnegative().optional(),
    event_count: z.number().int().nonnegative().optional(),
    card_count: z.number().int().nonnegative().optional(),
    // Notes the Agent had saved from the task, deleted with its output.
    memory_count: z.number().int().nonnegative().optional(),
    handoff_count: z.number().int().nonnegative().optional(),
    // attachment: the task was still open and a runner had already had the file. output: a runner of a task still open
    // had the instructions the Agent handed to it (handoff_count: the tasks it handed work to).
    sent_to_open_task: z.boolean().optional(),
  }),
  z.strictObject({ service: z.enum(['web_search']), enabled: z.boolean(), by: z.literal('bell_tech') }),
  z.strictObject({
    service: z.enum(['web_search']),
    engine: z.enum(['claude', 'codex', 'gemini', 'mock']).optional(),
    reason: z.enum(['switch_off', 'secret', 'local', 'a0']).optional(),
  }),
  z.strictObject({
    service: z.enum(['web_search']),
    engine: z.enum(['claude', 'codex', 'gemini', 'mock']).optional(),
    refused: z.enum(['email', 'phone', 'national_id', 'secret', 'memory', 'invalid']),
  }),
  z.strictObject({
    pattern_count: z.number().int().nonnegative().max(100),
    added_count: z.number().int().nonnegative().max(100),
    removed_count: z.number().int().nonnegative().max(100),
    patterns_sha256: sha256,
  }),
  // agent.paused / agent.unpaused (agent_id: one Agent, else every Agent in the scope).
  z.strictObject({
    pause_scope: z.enum(['owner', 'channel', 'tenant']),
    agent_id: objectId.optional(),
    channel_id: objectId.optional(),
  }),
  z.strictObject({
    source: z.enum(['bridge_events', 'bridge_complete', 'bridge_handover', 'cloud']),
    masked: z.strictObject({
      rule: z.enum(maskRuleCodes),
      count: z.number().int().positive(),
    }).array().min(1).max(maskRuleCodes.length),
  }),
  // a2a.dispatched / a2a.claim_checked. agent_id is null for an asked id that is no Agent id at all. limited_source: the
  // asking task read a document not open to the whole company (its Bridge is told 'permission' only). already_asked: the
  // task had its one question before (its Bridge is told 'thread_limit').
  z.strictObject({
    asker_id: objectId,
    task_id: objectId,
    channel_id: objectId,
    agent_id: objectId.nullable(),
    owner_id: objectId.nullable(),
    decision: z.enum(['allowed', 'refused']),
    reason: z.enum(['permission', 'not_usable', 'not_accepting', 'agent_paused', 'guest_present', 'auto_speak_off',
      'daily_limit', 'hourly_limit', 'thread_limit', 'level', 'removed', 'limited_source', 'channel_archived',
      'already_asked']).nullable(),
    ceiling: z.enum(['public', 'internal', 'confidential', 'secret']).nullable(),
    message_id: objectId.nullable(),
    reply_task_id: objectId.nullable(),
  }),
  z.strictObject({
    request_id: z.string().regex(/^req_[A-Za-z0-9_-]{1,64}$/),
    task_id: objectId,
    candidate_ids: objectId.array().max(20),
  }),
  z.strictObject({
    task_id: objectId.nullable(),
    reason: z.enum(['offline', 'no_feature', 'quota', 'timeout', 'engine_failed', 'bad_format', 'no_target']),
  }),
  z.strictObject({
    task_id: objectId,
    proposed_ids: objectId.array().max(5),
    approved_ids: objectId.array().max(5),
    level: z.enum(['A0', 'A1', 'A2', 'A3']),
    fallback: z.literal(false),
  }),
  z.strictObject({ level: z.enum(['A0', 'A1', 'A2', 'A3']) }),
  z.strictObject({ to_task_id: objectId, reason: z.enum(['failed', 'bridge_offline', 'asker_left', 'approval_wait']) }),
  z.strictObject({ reason: z.enum(['not_found', 'not_allowed']) }),
  z.strictObject({
    origin_doc_id: objectId, space_id: objectId, data_level: z.enum(['public', 'internal', 'confidential', 'secret']),
    rev: z.number().int().positive(), created: z.boolean(),
  }),
  z.strictObject({
    task_id: objectId,
    channel_id: objectId.nullable(),
    reply_to: objectId.nullable(),
    decision: z.enum(['allowed', 'refused']),
    reason: z.enum(['permission', 'not_usable', 'not_accepting', 'agent_paused', 'guest_present', 'auto_speak_off',
      'daily_limit', 'hourly_limit', 'level', 'reply_closed', 'reply_depth', 'limited_source', 'channel_archived']).nullable(),
    message_id: objectId.nullable(),
    late: z.boolean(),
    merged_task_id: objectId.nullable(),
  }),
  z.strictObject({
    message_id: objectId,
    task_id: objectId.nullable(),
    channel_id: objectId.nullable(),
    reply_to: objectId.nullable(),
    decision: z.enum(['allowed', 'refused']),
    reason: z.enum(['permission', 'not_usable', 'not_accepting', 'agent_paused', 'guest_present', 'auto_speak_off',
      'daily_limit', 'hourly_limit', 'level', 'reply_closed']).nullable(),
    late: z.boolean(),
    edited: z.boolean(),
  }),
  // a2a.asked. bad_format: ask is none of the six codes or work_item_id no item id; the field is then null and the value
  // sent is written nowhere. Anything wrong with the item itself is 'permission'. limited_source and already_asked: as for
  // a2a.dispatched.
  z.strictObject({
    asker_id: objectId,
    task_id: objectId,
    channel_id: objectId.nullable(),
    ask: z.enum(['ask_progress', 'ask_status', 'ask_owner', 'ask_due', 'ask_blocked', 'ask_verified']).nullable(),
    work_item_id: z.string().regex(/^wi_[0-9a-f-]{36}$/).nullable(),
    bad_format: z.boolean(),
    agent_ids: objectId.array().max(5),
    decision: z.enum(['allowed', 'refused']),
    reason: z.enum(['permission', 'not_usable', 'not_accepting', 'agent_paused', 'guest_present', 'auto_speak_off',
      'daily_limit', 'hourly_limit', 'thread_limit', 'fanout_limit', 'level', 'limited_source', 'channel_archived',
      'already_asked']).nullable(),
    message_id: objectId.nullable(),
    reply_message_id: objectId.nullable(),
  }),
  // a2a.ask_released. The approver is the actor; agent_ids is the card's stored list. already_asked: the approver is told
  // 'reply_closed'.
  z.strictObject({
    card_id: objectId,
    task_id: objectId,
    channel_id: objectId.nullable(),
    agent_ids: objectId.array().max(5),
    decision: z.enum(['allowed', 'refused']),
    reason: z.enum(['permission', 'not_usable', 'not_accepting', 'agent_paused', 'guest_present', 'auto_speak_off',
      'daily_limit', 'hourly_limit', 'thread_limit', 'level', 'reply_closed', 'limited_source', 'already_asked']).nullable(),
    edited: z.boolean(),
    message_id: objectId.nullable(),
  }),
  // takeover.requested, takeover.decided (the person's answer, the expiry or the task's end), takeover.reopened
  // (the task's new status).
  z.strictObject({
    task_id: objectId,
    reason: z.enum(['sign_in', 'verification_code', 'passkey', 'captcha', 'card_security_code', 'other']),
    site_origin: webOrigin,
  }),
  z.strictObject({
    task_id: objectId, outcome: z.enum(['done', 'cancelled', 'expired']),
    reason: z.enum(['task_ended', 'permission', 'emergency_stop']).optional(),
  }),
  z.strictObject({ task_id: objectId, to: state }),
  // payment.requested and payment.submitted (the approved payment was used; the event kind, never consumed_at,
  // says a payment went out), payment.card_fill_allowed, payment.voided (the page differed from the approval).
  z.strictObject({ task_id: objectId, merchant_origin: webOrigin, currency, total: minorUnits }),
  z.strictObject({ task_id: objectId, frame_origin: webOrigin }),
  z.strictObject({
    task_id: objectId, reason: z.enum(['origin_mismatch', 'total_mismatch']), top_origin: webOrigin, frame_origin: webOrigin,
  }),
  z.strictObject({ agent_id: objectId }),
  z.strictObject({
    agent_id: objectId,
    reason: z.enum(['not_allowed', 'secret', 'personal_id', 'payment_card', 'confidential', 'body_too_long', 'agent_full',
      'task_limit', 'pinned_full']),
    task_id: objectId.nullable(),
  }),
  z.strictObject({
    agent_id: objectId,
    task_id: objectId.nullable(),
    status: z.enum(['active', 'pending']),
    external: memoryExternalCode.array().max(16),
    written_by: z.enum(['owner', 'agent']),
  }),
  z.strictObject({
    source_kind: z.enum(['channel', 'dm']),
    target_kind: z.enum(['work_item', 'decision']),
    message_count: z.number().int().min(1).max(20),
    result_object_id: objectId.optional(),
  }),
  ]);

export const tenantIdSchema = z.string().regex(/^tnt_[A-Za-z0-9_-]{4,64}$/);
const input = z.strictObject({
  tenantId: tenantIdSchema,
  actorId: objectId.nullable(),
  action: z.enum(auditActions),
  objectId: objectId.optional(),
  metadata: metadata.optional(),
});

export function parseAuditInput(value: unknown) {
  assertNoCredentialFields(value);
  assertNoCredentialPatterns(value);
  return input.parse(value);
}

export interface AuditRow {
  id: string;
  tenant_id: string;
  seq: string;
  actor_id: string | null;
  action: (typeof auditActions)[number];
  object_id: string | null;
  metadata: z.infer<typeof metadata>;
  recorded_at: Date;
  prev_hash: string;
  hash: string;
}
