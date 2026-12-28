import type { AppWritable } from '../app-writable-check.ts';

const notifyParty = (table: string) => 'through plain helper br_notify_party it reads ' + table + ' only for ' +
  'origin_user_id and task_id (the asker is the party); the status it names is dispatch_cards.status, not this column';
const approvalOwn = 'policy approval_update: USING and WITH CHECK tenant_id = br_tenant() AND origin_user_id = br_user(), ' +
  'so only the person whose task asked decides their own approval; column grants (008, 013, 034, 134) are status, ' +
  'decided_by, decided_at, delivered_at, consumed_at, note, scope, desktop_proof; CHECK limits status';
const makesGrant = 'br_make_computer_use_grant makes the caller\'s own Computer Use grant from a card that is theirs, approved by them, ';
const makesMcpGrant = 'br_make_mcp_grant makes the caller\'s own grant of one MCP tool from a card that is theirs, approved by them, ';
const usesGrant = 'br_use_computer_use_grant lets a step of the caller\'s own task through ';
const usesMcpGrant = 'br_use_mcp_grant lets a call of the caller\'s own MCP tool, in their own task, through ';
const cardOwn = 'policy decision_card_own: USING and WITH CHECK tenant_id = br_tenant() AND origin_user_id = br_user(); ' +
  'column grant (034) is status, answer, outcome, answered_at, delivered_at; CHECK limits status';
const bridgeOwn = 'policy bridge_own: USING and WITH CHECK tenant_id = br_tenant() AND owner_id = br_user(), so only the ' +
  'owner of a bridge changes it; column grants (008, 134, 200) are accounts, last_seen_at, revoked_at, ' +
  'desktop_key_mismatch, computer_use_enabled, pairing_seen_at (desktop_key has none: it is set at pairing only)';
const stopsOnly = (fn: string, what: string, returned = '') => `${fn} picks ${what} of finished tasks the caller ` +
  'may stop (their own, an agent they own, or the whole company as admin) and sets them to stopped; a row whose ' +
  `status is outside that list is left alone${returned}`;

export default [
  {
    table: 'approvals', columns: ['decided_at'],
    readBy: {
      br_stop_approvals: 'only writes decided_at = now() when it stops an approval; never reads it',
      br_takeover_begin: 'same as br_stop_approvals, through the shared body br_stop_approval_rows (106)',
    },
    why: approvalOwn,
  },
  {
    table: 'approvals', columns: ['decided_by'],
    readBy: {
      br_make_computer_use_grant: makesGrant + 'so decided_by = br_user()',
      br_make_mcp_grant: makesMcpGrant + 'so decided_by = br_user()',
      br_stop_approvals: 'only writes decided_by = br_user() when it stops an approval; never reads it',
      br_takeover_begin: 'same as br_stop_approvals, through br_stop_approval_rows: decided_by is the colleague who ' +
        'took the task over',
      br_approval_approver_may: 'reads who approved the caller\'s own card (tenant = br_tenant(), origin_user_id = ' +
        'br_user()) to ask whether that person may still approve. The API needs this yes and the permission ' +
        'service\'s yes for the same person, so a changed decided_by cannot widen who may approve (the database does ' +
        'not stop the app role writing it); the answer is only yes or no',
    },
    why: approvalOwn,
  },
  {
    table: 'approvals', columns: ['status'],
    readBy: {
      br_remove_task_output: 'only names agent_tasks.status (is the task finished); never reads this column',
      br_make_computer_use_grant: makesGrant + 'WHERE status = approved; a CHECK (134) keeps a computer_use card from being approved ' +
        'without a proof, and the API checks that proof in the same transaction',
      br_make_mcp_grant: makesMcpGrant + 'WHERE status = approved',
      br_stop_approvals: stopsOnly('br_stop_approvals', 'approvals WHERE status IN (pending, kept)',
        '; the old status (pending or kept) is returned as from_status'),
      br_takeover_begin: 'judges approval_wait from the asker\'s card: a pending card older than the threshold, or an ' +
        'expired one on a task cancelled by timeout; then stops pending and kept cards through br_stop_approval_rows. ' +
        'Only the asker sets her own card\'s status, so at most she makes her own task look stuck',
      br_notify: notifyParty('approvals'),
    },
    why: approvalOwn,
  },
  {
    table: 'bridges', columns: ['last_seen_at'],
    readBy: {
      br_kb_bridge_online: 'tells whether p_user has a bridge seen within p_online_secs in this company',
      br_sweep_bridge_tasks: 'treats bridges seen within p_online_secs as online and moves the other tasks back; ' +
        'a later last_seen_at only keeps the owner\'s own tasks waiting on their own bridge',
      br_takeover_begin: 'a task waiting for its asker\'s Bridge is taken over only when none of her bridges was seen ' +
        'in the last 10 seconds; only the owner sets it, so at most she makes her own task look stuck',
    },
    why: bridgeOwn + '; the API writes now() on heartbeat (orchestration-routes.ts:561, :662), and the value only ' +
      'affects the owner\'s own tasks',
  },
  {
    table: 'bridges', columns: ['revoked_at'],
    readBy: {
      br_bridge_by_token: 'finds a bridge by token hash only WHERE revoked_at IS NULL',
      br_bridge_left_member: 'tells a revoked bridge of someone who left (revoked_at IS NOT NULL and no "member" row)',
      br_kb_bridge_online: 'counts only bridges WHERE revoked_at IS NULL',
      br_make_computer_use_grant: makesGrant + 'only on their own bridge WHERE revoked_at IS NULL',
      br_make_mcp_grant: makesMcpGrant + 'only on their own bridge WHERE revoked_at IS NULL',
      br_remove_member_rows: 'revokes the leaving person\'s bridges (SET revoked_at = now() WHERE revoked_at IS NULL)',
      br_sweep_bridge_tasks: 'counts only bridges WHERE revoked_at IS NULL as online',
      br_takeover_begin: 'counts only the asker\'s bridges WHERE revoked_at IS NULL as online',
      br_use_computer_use_grant: usesGrant + 'only on their own bridge WHERE revoked_at IS NULL',
      br_use_mcp_grant: usesMcpGrant + 'only on their own bridge WHERE revoked_at IS NULL',
    },
    why: bridgeOwn + '; the API only writes coalesce(revoked_at, now()) (orchestration-routes.ts:569), and trigger ' +
      'bridges_revoked_final (188) makes revoking final: a revoked_at that is set changes neither to NULL nor to another time',
  },
  {
    table: 'decision_cards', columns: ['status'],
    readBy: {
      br_release_agent_ask: 'approves only the caller\'s own pending card; the owner may end their ' +
        'card anyway, and setting it back to pending only lets them post their own text again, each time counted',
      br_post_agent_held: 'posts the fixed sentence only while a card holding a draft of the caller\'s own task ' +
        'is pending; a person keeping their own card pending only repeats that fixed sentence about their own task',
      br_remove_task_output: 'only names agent_tasks.status (is the task finished); never reads this column',
      br_stop_decision_cards: stopsOnly('br_stop_decision_cards', 'cards WHERE status = pending'),
      br_takeover_begin: 'stops pending cards of the tasks it just stopped, through the shared body ' +
        'br_stop_decision_card_rows (106); a card the asker moved off pending is left alone',
      br_notify: notifyParty('decision_cards'),
    },
    why: cardOwn,
  },
  {
    table: 'approvals', columns: ['note'],
    readBy: { br_remove_task_output: 'clears takeovers.note (the Agent\'s words); the asker\'s note here stays' },
    why: approvalOwn,
  },
  {
    table: 'decision_cards', columns: ['answer'],
    readBy: {
      br_remove_task_output: 'finds the chosen option by answer.option_id, to clear its words from the asker\'s ' +
        '「決定：…」 row, and rewrites option_id to option_N. An asker who changed their own answer in the database could ' +
        'only keep those words in their own conversation; a removal allows nothing new',
    },
    why: cardOwn,
  },
  {
    table: 'decision_cards', columns: ['outcome'],
    readBy: {
      br_remove_task_output: 'only names the key outcome of the JSON it returns; never reads this column',
      br_takeover_begin: 'outcome is only the name of its own result column (taken_over, not_found, ' +
        'not_allowed); never reads decision_cards.outcome',
    },
    why: cardOwn,
  },
  {
    table: 'bridges', columns: ['computer_use_enabled'],
    readBy: {
      br_make_computer_use_grant: makesGrant + 'only while that bridge says the switch is on',
      br_use_computer_use_grant: usesGrant + 'only while that bridge says the switch is on',
    },
    why: bridgeOwn + '; what the owner\'s own bridge reports: it can only let the owner\'s own tasks go on on that Mac',
  },
  {
    table: 'bridges', columns: ['desktop_key_mismatch'],
    readBy: {
      br_make_computer_use_grant: makesGrant + 'only while that bridge says its key matches',
      br_make_mcp_grant: makesMcpGrant + 'only while that bridge says its key matches',
      br_use_computer_use_grant: usesGrant + 'only while that bridge says its key matches',
      br_use_mcp_grant: usesMcpGrant + 'only while that bridge says its key matches',
    },
    why: bridgeOwn + '; what the owner\'s own bridge reports: it can only let the owner\'s own tasks go on on that Mac',
  },
  {
    table: 'approvals', columns: ['desktop_proof'],
    readBy: { br_make_computer_use_grant: makesGrant + 'only when the card has a proof (desktop_proof IS NOT NULL)' },
    why: approvalOwn + '; a CHECK (134) limits the proof\'s format; the API writes it only after checking the proof',
  },
  {
    table: 'approvals', columns: ['scope'],
    readBy: {
      br_make_computer_use_grant: makesGrant + 'only with scope conversation_app',
      br_make_mcp_grant: makesMcpGrant + 'only with scope conversation_tool, which a CHECK (182) keeps off a card without a proof',
    },
    why: approvalOwn + '; a CHECK (134, 182) limits scope; the API writes it only with a checked proof',
  },
  {
    table: 'approvals', columns: ['consumed_at', 'delivered_at'], readBy: {},
    why: approvalOwn + '; no definer mentions these columns (cross-check above)',
  },
  {
    table: 'bridges', columns: ['accounts'], readBy: {},
    why: bridgeOwn + '; no definer mentions this column (cross-check above); the bridge\'s account summary',
  },
  {
    table: 'bridges', columns: ['device_capabilities'], readBy: {},
    why: bridgeOwn + '; column grant (144); no definer mentions this column (cross-check above); the tools the ' +
      'bridge reports on heartbeat (orchestration-routes.ts:566), CHECK limits it to the three known names',
  },
  {
    table: 'bridges', columns: ['pairing_seen_at'], readBy: {},
    why: bridgeOwn + '; no definer mentions this column (cross-check above); when the owner closed the notice of the new ' +
      'pairing: it only shows or hides that notice to the owner',
  },
  {
    table: 'bridge_pair_requests', columns: ['confirmed_at', 'expires_at', 'signed_in_at'], readBy: {},
    why: 'policy bridge_pair_request_own: USING and WITH CHECK tenant_id = br_tenant() AND user_id = br_user(), so only ' +
      'the person who asked changes their own request; no definer mentions this table (cross-check above). The API sets ' +
      'these after the provider sign-in and the button (pair-confirm.ts) and trusts them when it adds the Bridge; the ' +
      'database does not stop the app role from setting them on that person\'s own row, which could only pair a Bridge ' +
      'for that same person. CHECKs (200): expires_at at most 20 minutes after created_at, confirmed_at only with signed_in_at',
  },
  {
    table: 'decision_cards', columns: ['answered_at', 'delivered_at'], readBy: {},
    why: cardOwn + '; no definer mentions these columns (cross-check above)',
  },
  {
    table: 'task_instructions', columns: ['delivered_at'], readBy: {},
    why: 'policy task_instruction_own: USING and WITH CHECK tenant_id = br_tenant() AND origin_user_id = br_user(); ' +
      'column grant (033) is delivered_at only; no definer mentions it (cross-check above)',
  },
] satisfies AppWritable[];
