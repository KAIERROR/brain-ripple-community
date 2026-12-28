import type { AppWritable } from '../app-writable-check.ts';

// task_update (FOR UPDATE, USING and WITH CHECK): tenant_id = br_tenant() AND origin_user_id = br_user(). Only the
// asker's session changes a task (the orchestrator and the Bridge result path run as the asker), the row stays in its
// company, and origin_user_id, agent_id, runtime, handoff_id, status_message_id and the five takeover columns (106:
// result_message_id, taken_over_by, taken_over_task_id, taken_over_from_task_id, taken_over_from_user_id) have no
// UPDATE grant.
const asker = 'policy task_update (USING and WITH CHECK tenant_id = br_tenant() AND origin_user_id = br_user()): only ' +
  'the asker\'s session changes a task and it stays in its company; origin_user_id, agent_id, runtime, handoff_id, ' +
  'status_message_id and the takeover columns (result_message_id, taken_over_by, taken_over_task_id, ' +
  'taken_over_from_task_id, taken_over_from_user_id) have no UPDATE grant';
const takeoverJudges = (what: string) => `br_takeover_begin ${what}; only the asker can set it, on her own task, so ` +
  'at most she lets a colleague in the channel take over her own task';
const takeoverStops = 'br_takeover_begin sets this column on the task taken over and its open sub-tasks; it writes the ' +
  'value, it does not trust the old one';
const takeoverLink = (what: string) => `br_takeover_link requires ${what} on the old task, the mark br_takeover_begin ` +
  'leaves in the same transaction; the old task is someone else\'s, which the caller cannot write (task_update), and ' +
  'the asker setting it on her own task only lets a colleague link to it';
// What the stop functions do: they read status to pick the open tasks, then write the stopped state.
const stopWrites = (fn: string) => `${fn} sets this column on the open tasks it stops (emergency stop); it writes the ` +
  'value, it does not trust the old one';
// the claim that refused a reply task ends the wait for its answer.
const refuses = 'br_a2a_refuse marks the question of the caller\'s own reply task refused when that task failed for ' +
  'permission; an asker setting this on their own reply task only ends the wait for their own Agent\'s answer';
// a removed question is not answered any more.
const questionRemoved = 'br_a2a_question_removed (core members only, after the question was removed) cancels that ' +
  'question\'s open reply tasks: it writes this column';
// The attachment retention clock: coalesce(finished_at, least(updated_at, created_at + retention)).
const retention = (fn: string) => `${fn} times attachment retention from coalesce(finished_at, least(updated_at, ` +
  'created_at + retention)); only the asker can change it, for the attachments linked to this task (the API links ' +
  'only the caller\'s own: src/dm.ts:232 under attachment_own, but the database lets a person point their own ' +
  'attachment at another task). Open point for ' +
  'security: a finished_at in the future keeps the asker\'s own files past retention, like attachments.task_id';
// the answers to numbered batches of events go a day after their task ended.
const batchesEnd = 'br_purge_task_event_batches deletes the kept answers of a task that ended over a day ago; an asker setting ' +
  'this on their own task only has the answers of that task go sooner or later';

/** No trigger keeps these two from going down: only the API writes them, and it only ever raises them (task-levels.ts). */
const onlyRaised = asker + '; the API only raises it (task-levels.ts). An asker who lowered it on their own task would only let ' +
  'their own calls through under a grant of their own';

export default [
  {
    table: 'agent_tasks', columns: ['claimed_by_bridge'],
    readBy: {
      br_sweep_bridge_tasks: 'puts a Bridge task back in the queue when its claiming Bridge is offline or it runs with ' +
        'no Bridge; it then clears claimed_by_bridge. Only the asker can set it, on their own task, and trigger ' +
        'agent_tasks_first_claim keeps first_claimed_at once set, so the task still counts as sent',
      br_use_computer_use_grant: 'finds the bridge the caller\'s own task runs on; the grant must name the same one',
      br_use_mcp_grant: 'the same for a call of the caller\'s own MCP tool; the grant must name the same bridge',
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['data_level'],
    readBy: {
      br_link_agent_message: 'through plain helper br_agent_ask_item, work_items.data_level only (no ' +
        'UPDATE grant), never this column',
      br_post_agent_ask: 'through plain helper br_agent_ask_item, work_items.data_level only (no ' +
        'UPDATE grant), never this column; the asking task\'s level is read by br_post_agent_message, listed here',
      br_release_agent_ask: 'the held question\'s task level, compared with the channel floor before ' +
        'the owner\'s text is posted; trigger agent_tasks_levels_only_rise: the asker cannot lower it, and a raise only ' +
        'refuses more',
      br_a2a_expire_groups: 'through plain helper br_a2a_merge, the merged run gets the asking task\'s level as its ' +
        'level and ceiling; the asker can only raise their own task\'s level (agent_tasks_levels_only_rise), and the run\'s ' +
        'claim refuses a ceiling above the asker\'s tier and the channel (br_a2a_merge_recheck, level)',
      br_a2a_merge_recheck: 'never reads this column; it compares the merged run\'s a2a_data_ceiling (no UPDATE ' +
        'grant) with br_a2a_ceiling of the asker and the channel, whose helpers name channels.data_level',
      br_post_agent_reply: 'through br_a2a_merge, the same as br_a2a_expire_groups when the last awaited reply ' +
        'merges the group; through br_a2a_recheck and br_a2a_merge_recheck, the reads listed for them',
      br_a2a_recheck: 'never reads this column; it reads the reply task\'s a2a_data_ceiling (no UPDATE grant) and ' +
        'its plain helpers name channels.data_level (br_a2a_w1, br_channel_floor)',
      br_approval_data_level: 'returns the task\'s data level to the person who asked for the approval; trigger ' +
        'agent_tasks_levels_only_rise refuses any lowering, so a change only makes the approval stricter',
      br_post_agent_message: 'the asking task\'s level is one of four bounds of a reply\'s data ceiling (the least ' +
        'of the asker\'s tier, the owner\'s tier and the channel floor too); the asker can only raise their own task\'s ' +
        'level (agent_tasks_levels_only_rise), never past the tier and channel bounds',
      br_notify: 'reads agent_tasks only for origin_user_id (br_notify_party); the data_level it names is ' +
        'dispatch_cards.data_level and work_items.data_level (br_dispatch_party_of through br_dispatch_tier_reads), not this column',
      br_make_mcp_grant: 'makes no grant from a card of a confidential or secret task',
      br_use_mcp_grant: 'lets no call of a confidential or secret task through without a card',
    },
    why: asker + '; trigger agent_tasks_levels_only_rise: the data level never goes down',
  },
  {
    table: 'agent_tasks', columns: ['drive_touched'],
    readBy: {
      br_make_mcp_grant: 'makes no grant from a card of a task that has touched Drive',
      br_use_mcp_grant: 'lets no call of a task that has touched Drive through without a card',
    },
    why: onlyRaised,
  },
  {
    table: 'agent_tasks', columns: ['kb_level'],
    readBy: {
      br_make_mcp_grant: 'makes no grant from a card of a task that read a confidential or secret document',
      br_use_mcp_grant: 'lets no call of a task that read a confidential or secret document through without a card',
    },
    why: onlyRaised,
  },
  {
    table: 'agent_tasks', columns: ['error_kind'],
    readBy: {
      br_a2a_question_removed: questionRemoved, br_a2a_refuse: refuses,
      br_remove_task_output: 'a core member removes a finished task\'s output; error_kind only picks whether the ' +
        'request summary line quotes error_message (no fixed reason) or nothing. The asker can change it only on their ' +
        'own task, so at most their own request summary is replaced whole instead of in place',
      br_stop_mine: stopWrites('br_stop_mine'), br_stop_tenant: stopWrites('br_stop_tenant'),
      br_takeover_begin: takeoverJudges('takes a cancelled task only with error_kind = \'timeout\' and an expired ' +
        'approval card; it then writes error_kind = \'other\''),
      br_takeover_link: takeoverLink('error_kind = \'other\''),
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['error_message'],
    readBy: {
      br_a2a_question_removed: questionRemoved,
      br_remove_task_output: 'finds the 幕僚 notices and request summary line that quote this text and replaces ' +
        'them with the label, then overwrites error_message itself. Matches stay within this task (task_id) and its own ' +
        'request (request_id has no UPDATE grant), so an asker changing it only changes what is found in their own work',
      br_stop_mine: stopWrites('br_stop_mine'), br_stop_tenant: stopWrites('br_stop_tenant'),
      br_takeover_begin: takeoverStops, br_takeover_link: takeoverLink('error_message = \'已由同事接手。\''),
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['finished_at'],
    readBy: {
      br_a2a_question_removed: questionRemoved,
      br_remove_task_output: 'through br_find_task_copies (169), when some events may no longer name the cards (a task older than 30 days, or one ' +
        'removed before): the end of the time ' +
        'in which the Agent wrote on cards. Only cards of the same asker count, so an asker changing it only changes which ' +
        'words of that Agent on their own cards are cleared',
      br_attachment_sweep_tenants: retention('br_attachment_sweep_tenants'),
      br_purge_attachments: retention('br_purge_attachments'),
      br_purge_task_event_batches: batchesEnd,
      br_stop_mine: stopWrites('br_stop_mine'),
      br_stop_tenant: stopWrites('br_stop_tenant'),
      br_takeover_begin: takeoverStops,
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['lease_until'],
    readBy: {
      br_a2a_question_removed: questionRemoved,
      br_stop_mine: stopWrites('br_stop_mine'),
      br_stop_tenant: stopWrites('br_stop_tenant'),
      br_sweep_bridge_tasks: 'clears lease_until when it puts a stale Bridge task back in the queue; writes, does not ' +
        'read it',
      br_takeover_begin: takeoverStops,
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['local_touched'],
    readBy: {
      br_takeover_begin: takeoverJudges('refuses a task that already touched the asker\'s own computer (local_touched)'),
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['message_id'],
    readBy: {
      br_link_agent_message: 'only names message_object_refs.message_id of the link it writes, never ' +
        'this column',
      br_a2a_reply_started: 'only names agent_message_targets.message_id (the question) and, through plain ' +
        'helper br_a2a_speak_started, the chain root\'s handoff entry message_id; never reads this column',
      br_post_agent_ask: 'only names message_id as a key of the JSON it returns, never this column',
      br_release_agent_ask: 'only tests message_id as a key of what br_post_agent_message returned, ' +
        'never this column',
      br_a2a_question_removed: 'only names agent_ask_groups.message_id and agent_message_targets.message_id ' +
        '(the removed question); it picks tasks by a2a_message_id (no UPDATE grant), never by this column',
      br_a2a_group_tenants: 'through plain helper br_a2a_group_due, only names agent_ask_groups.message_id and ' +
        'agent_message_targets.message_id; never reads this column',
      br_stop_mine: 'only names agent_ask_groups.message_id (the question whose asker stops); never reads this column',
      br_release_agent_held: 'only names agent_ask_groups.message_id, agent_message_targets.message_id and the ' +
        'chain root\'s handoff entry message_id; never reads this column',
      br_a2a_expire_groups: 'only names agent_ask_groups.message_id, agent_message_targets.message_id and the ' +
        'merged run\'s handoff entry message_id; never reads this column',
      br_post_agent_reply: 'only names agent_ask_groups.message_id, agent_message_targets.message_id and the ' +
        'merged run\'s handoff entry message_id; it reads the task\'s a2a_message_id (no UPDATE grant), never this column',
      br_post_agent_message: 'only names message_id in the new reply handoff\'s entry and in ' +
        'agent_message_targets; never reads this column',
      br_lock_message_tasks: 'only names the handoff\'s entry message_id (h.body->entry->>message_id), not this column; ' +
        'tasks are joined by handoff_id, which has no UPDATE grant',
      br_remove_message: 'only names message_removals, message_edits, message_mentions and agent_summary_details ' +
        'message_id and the handoff\'s entry message_id; tasks are joined by handoff_id (no UPDATE grant)',
      br_remove_task_output: 'only names agent_summary_details.message_id and messages.id (the channel summaries it ' +
        'rewrites), not this column',
      br_set_task_status_message: 'message_id is only the name of a column it returns; it joins the task by ' +
        'status_message_id, which has no UPDATE grant',
      br_set_task_status_message_id: 'only names agent_summary_details.message_id; it sets status_message_id itself ' +
        'after checking the message (author, kind, channel, text)',
      br_takeover_begin: 'only names p_message_id and the handoff\'s entry message_id; it finds the task by ' +
        'status_message_id or result_message_id, which have no UPDATE grant',
      br_takeover_link: 'only compares the two handoffs\' entry message_id (hn.body, ho.body); never this column',
    },
    why: asker + '; the Agent DM reply message (033), read by API code only',
  },
  {
    table: 'agent_tasks', columns: ['result'],
    readBy: {
      br_remove_task_output: 'finds the Agent DM 幕僚 notice that starts with the answer (strpos(result, body) = ' +
        '1, rows of this task only) and replaces it with the label, then overwrites result itself. The asker changing ' +
        'it only changes which of their own task\'s notices match',
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['retry_at'],
    readBy: {
      br_a2a_question_removed: questionRemoved,
      br_stop_mine: stopWrites('br_stop_mine'), br_stop_tenant: stopWrites('br_stop_tenant'),
      br_takeover_begin: takeoverStops,
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['status'],
    readBy: {
      br_purge_task_event_batches: batchesEnd,
      br_link_agent_message: 'through plain helper br_agent_ask_item, work_items.status only; it asks ' +
        'that the task is the caller\'s own, not its status',
      br_post_agent_ask: 'asks only for the caller\'s own running task, as br_post_agent_message; the ' +
        'API also requires the Bridge that holds it',
      br_release_agent_ask: 'the caller\'s own task that waits on its own held question\'s card; set ' +
        'to running for br_post_agent_message and back to awaiting_decision in the same call, as decisions.ts ' +
        'could itself',
      br_release_agent_held: 'the caller\'s own task that waits on its own held reply\'s card; set to running for ' +
        'br_count_agent_mentions and back to awaiting_decision in the same call, as br_release_agent_ask',
      br_create_change_draft: 'only names staff_change_drafts.status (d.status = open), for the limits; never reads ' +
        'agent_tasks.status',
      br_dispatch_cap_hit: 'only names dispatch_cards.status (c.status <> needs_confirm); it counts a card\'s later ' +
        'tasks whatever their status. The other status it names is the card\'s too (c.status = stopped)',
      br_dispatch_task_due: 'names a dispatch card\'s unfinished tasks to stop, and whether the last one ended (the card ' +
        'then gets another after a redo, or its asker a notice), to the card\'s own asker or the sweep; the asker can only ' +
        'finish their own',
      br_dispatch_task_guard: 'lets another task of a card be made once the last one ended and the work was sent ' +
        'back (br_dispatch_task_next); an asker finishing their own task only gets their own card\'s next task, and the ' +
        'fourth redo by an Agent still opens none',
      br_a2a_group_tenants: 'through plain helper br_a2a_group_due, lists companies with a question no asked Agent ' +
        'can answer any more (no open reply task); someone setting their own reply task finished only ends the wait for ' +
        'their own Agent\'s answer, and setting it open keeps the wait until the deadline at most',
      br_a2a_expire_groups: 'through br_a2a_merge, only writes status queued on the new merged run; never reads ' +
        'this column',
      br_post_agent_reply: 'answers only for the caller\'s own running task, as br_post_agent_message; the API ' +
        'also requires the task be claimed by the calling Bridge and running, so the asker\'s own status write adds nothing',
      br_notify: 'through plain helper br_notify_party it reads agent_tasks only for origin_user_id (a task and ' +
        'a card\'s task: the asker); the status it names is dispatch_cards.status (through br_dispatch_party_of), not this column',
      br_task_wait_enter: 'counts an entry only for the asker (t.origin_user_id = br_user()) while the task is in ' +
        'that wait (t.status = p_status); an asker setting their own task\'s status only raises their own count, which ' +
        'at most sends them the fixed stuck-twice sentence about their own task once',
      br_bridge_sweep_tenants: 'lists companies with an open Bridge task for the sweep; an asker setting their own task ' +
        'open only makes the sweep visit their own company',
      br_a2a_question_removed: questionRemoved + ' for the open ones and returns the status before for the audit; an asker ' +
        'who finished their own reply task has nothing left to cancel',
      br_a2a_refuse: refuses,
      br_post_agent_held: 'posts the fixed sentence only for the caller\'s own task that waits on a confirm ' +
        'card holding a draft; the asker\'s own status write adds nothing beyond what they may already do with it',
      br_post_agent_message: 'speaks only for the caller\'s own running task; the API also requires the task be ' +
        'claimed by the calling Bridge and running (orchestration-routes.ts events), so the asker\'s own status write ' +
        'adds nothing beyond what they may already do with that task',
      br_count_agent_mentions: 'counts personal mentions only on the asker\'s own task while it is running (k.status = ' +
        '\'running\'); an asker who sets their own task back to running only lets their own finished task be counted',
      br_refresh_agent_status: 'shows the agent busy or waiting while it has open tasks; an asker can change only ' +
        'their own tasks, so at most the shown status of an agent is wrong until the next refresh (display only)',
      br_remove_message: 'reports each task the removed message started with its status; the API only skips the ' +
        'asker\'s notice for finished ones (message-removal.ts finishedStates), so a changed status only affects the ' +
        'asker\'s own notice',
      br_remove_task_attachment: 'returns the task\'s status so the API can tell the asker whether a running ' +
        'task lost a file; the asker can change only their own task, so at most their own notice is worded wrong',
      br_remove_task_output: 'refuses tasks that are not finished (status not in the final set). An asker ' +
        'marking their own open task finished only lets a core member remove that asker\'s own output earlier',
      br_set_task_result_message_id: 'records a result summary only for the caller\'s own ended task; an asker ' +
        'marking her own task ended only lets her point it at her own summary in its channel',
      br_set_task_status_message: 'only names "status" in its own error text (unknown status word); it takes the ' +
        'status word as a parameter and does not read this column',
      br_count_open_tasks: 'counts the company\'s open tasks and answers a core member with one number; an asker ' +
        'marking their own task finished only lowers that number, and br_stop_tenant would not stop the task either',
      br_make_computer_use_grant: 'only names status of approvals (p.status = approved); never reads ' +
        'agent_tasks.status',
      br_make_mcp_grant: 'only names status of approvals (p.status = approved); never reads agent_tasks.status',
      br_stop_approvals: 'stops pending approvals of finished tasks the caller asked or owns the agent of (or all, for ' +
        'a core member); an asker finishing their own task only stops their own approvals',
      br_stop_decision_cards: 'stops pending decision cards of finished tasks; the asker can only finish their own',
      br_stop_level_raises: 'expires pending level raises of finished tasks; the asker can only finish their own',
      br_stop_mine: 'picks the caller\'s open tasks (or their agents\' tasks) to stop, then writes stopped; an asker ' +
        'who already finished their own task has nothing to stop',
      br_stop_takeovers: 'cancels waiting takeover cards of finished tasks; the asker can only finish their own',
      br_stop_tenant: 'picks every open task of the company for a core member\'s emergency stop, then writes stopped; ' +
        'a task its asker marked finished is not open any more',
      br_stop_waiting_card_batch: 'a core member\'s stop: it stops a waiting card that still has an open task, and ' +
        'through br_dispatch_task_next one whose Agent would get a task now; an asker finishing their own task only ' +
        'changes whether their own card is stopped or left for its next task, which the guard still checks',
      br_stop_waiting_cards: 'a core member\'s stop: it stops a waiting card that still has an open task, and ' +
        'through br_dispatch_task_next one whose Agent would get a task now; an asker finishing their own task only ' +
        'changes whether their own card is stopped or left for its next task, which the guard still checks',
      br_sweep_bridge_tasks: 'picks stale Bridge tasks (running, awaiting_approval, awaiting_decision, queued) and puts ' +
        'them back in the queue; only the asker\'s own tasks move',
      br_takeover_begin: takeoverJudges('decides the case from status (failed, waiting_bridge, open, ' +
        'awaiting_approval, cancelled) and stops the open sub-tasks; it then writes cancelled'),
      br_takeover_link: takeoverLink('status = \'cancelled\''),
    },
    why: asker + '. Open point for security: the database has no status-transition guard, so the asker ' +
      'may set any status of their own task; the transitions are checked in API code only',
  },
  {
    table: 'agent_tasks', columns: ['summary'],
    readBy: {
      br_remove_task_output: 'replaces this text with the label in this task\'s 幕僚 notices, its request ' +
        'summary, and channel summaries that name the task or that the same asker\'s work posted after it started; then ' +
        'overwrites summary itself. An asker setting a common word as their summary only blanks it in their own ' +
        'work\'s notices and summaries, and only when a core member removes that task. Open point for security',
    },
    why: asker + '; trigger agent_tasks_levels_only_rise keeps summary_level from going down',
  },
  {
    table: 'agent_tasks', columns: ['updated_at'],
    readBy: {
      br_link_agent_message: 'through plain helper br_agent_ask_item, work_items.updated_at only, ' +
        'never this column',
      br_post_agent_ask: 'through plain helper br_agent_ask_item, work_items.updated_at only, never ' +
        'this column',
      br_remove_task_output: 'only names dispatch_rollups.updated_at (through br_find_task_copies, 169), not this column',
      br_dispatch_task_due: 'through br_dispatch_task_next, whether a cancelled or stopped task ended after the work ' +
        'was sent back (then no other is opened); only the asker\'s own task, for their own card',
      br_dispatch_task_guard: 'the same question (br_dispatch_task_next), before a card\'s task is made',
      br_release_agent_held: 'only names agent_message_targets.updated_at (held becomes replied or late), not ' +
        'this column',
      br_a2a_expire_groups: 'only names agent_message_targets.updated_at (waiting Agents become timeout), not ' +
        'this column',
      br_post_agent_reply: 'only names agent_message_targets.updated_at (replied, late or timeout), not this column',
      br_attachment_sweep_tenants: retention('br_attachment_sweep_tenants'),
      br_purge_attachments: retention('br_purge_attachments'),
      br_remove_message: 'only names topic_read_positions.updated_at (moving read positions to the renamed topic), ' +
        'not this column',
      br_a2a_question_removed: questionRemoved,
      br_a2a_refuse: 'writes agent_message_targets.updated_at; never reads this column',
      br_stop_mine: stopWrites('br_stop_mine'),
      br_stop_tenant: stopWrites('br_stop_tenant'),
      br_stop_waiting_card_batch: 'through br_dispatch_task_next, whether a cancelled or stopped task ended after the ' +
        'work was sent back; only the asker\'s own task, for their own card, whose next task the guard still checks',
      br_stop_waiting_cards: 'through br_dispatch_task_next, whether a cancelled or stopped task ended after the ' +
        'work was sent back; only the asker\'s own task, for their own card, whose next task the guard still checks',
      br_sweep_bridge_tasks: 'sets updated_at when it puts a stale Bridge task back in the queue; writes, does not ' +
        'read it',
      br_takeover_begin: takeoverStops,
      br_takeover_link: takeoverLink('updated_at = now() (the transaction\'s time)'),
      br_takeover_notice: 'requires updated_at = now() and taken_over_by = br_user(): only the colleague who took the ' +
        'task over in this same transaction may write the asker\'s one notice line; the asker can move updated_at but ' +
        'cannot set taken_over_by (no UPDATE grant), so the check cannot be met for someone else\'s task',
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['account'],
    readBy: {
      br_post_agent_held: 'only the lock word \'account\' (a category of p_lock, as in contracts agentMessageLock); never reads "account"',
      br_post_agent_reply: 'through plain helper br_agent_held_sentence, only the lock word \'account\' (a p_lock category); ' +
        'never reads "account"',
    },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['engine'],
    readBy: { br_remove_task_output: 'only mentions the word engine in a comment; never reads this column' },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['progress'],
    readBy: { br_remove_task_output: 'only writes progress = NULL when it clears a finished task; never reads it' },
    why: asker,
  },
  {
    table: 'agent_tasks', columns: ['claimed_local'],
    readBy: {
      br_make_computer_use_grant: 'through plain helper br_task_conversation: a grant is made only for the ' +
        'caller\'s own task claimed as local (t.origin_user_id = br_user() AND t.claimed_local). An asker setting it on ' +
        'their own task gains nothing more: the card must still be theirs, approved by them with a desktop proof, and ' +
        'the Bridge their own, paired with a desktop key, switch on and key matching',
      br_make_mcp_grant: 'through br_task_conversation, the same rule for a grant of one MCP tool',
      br_use_computer_use_grant: 'through br_task_conversation, the same rule at each step; the grant also ' +
        'names the Bridge, so a step of a task on another Mac never matches it',
      br_use_mcp_grant: 'through br_task_conversation, the same rule at each call of an MCP tool',
      br_takeover_begin: takeoverJudges('refuses a task the asker claimed to run on her own computer (claimed_local)'),
    },
    why: asker + '; set when a local Bridge claims the task (orchestration.ts claim)',
  },
  {
    table: 'agent_tasks', columns: ['limited_touched'],
    readBy: {
      br_a2a_expire_groups: 'through plain helper br_a2a_merge, reads it on the run that asked and on the runs whose ' +
        'replies count, and puts it on the new merged run when any of them has it; the asker of each of those runs can ' +
        'only turn it on, so at most the merged run is marked too and answers fewer Agents',
      br_post_agent_reply: 'through br_a2a_settle and br_a2a_merge, the same as br_a2a_expire_groups when the last ' +
        'awaited reply merges the group',
    },
    why: asker + '; trigger agent_tasks_limited_stays (168) keeps limited_touched on: a change can set the mark, never ' +
      'take it off',
  },
  {
    table: 'agent_tasks', columns: ['people_touched'],
    readBy: {
      br_create_change_draft: 'prepares a change only for a task that already carries the mark, so what the run learned ' +
        'stays with the asker; an asker setting it on their own task only keeps more of it to themselves',
      br_task_people_inherited: 'a task that takes over from a marked one starts marked; it only adds the mark',
    },
    why: asker + '; trigger agent_tasks_people_stays keeps the mark on once it is set',
  },
  {
    table: 'agent_tasks', columns: ['action_ceiling', 'computer_use_seen',
      'kb_read', 'kb_refs', 'local_notes_read', 'model_used', 'restart_hold', 'restart_hold_at', 'run_record_id',
      'memory_saves', 'skill_id', 'stream_seq', 'summary_level', 'tool_calls'], readBy: {},
    why: asker + '; no definer mentions these columns (cross-check above); trigger agent_tasks_levels_only_rise keeps ' +
      'summary_level from going down, and agent_tasks_local_notes_stays keeps local_notes_read on. Open point for security: action_ceiling is CHECKed to A0–A3 only, and ' +
      'the API raises it only after an approved level raise (dm.ts:451). memory_saves (089) only counts the asker\'s own ' +
      'task\'s saves (MM-6, CHECK 0–5); lowering it lets the asker\'s own Agent save more notes for the asker only',
  },
] satisfies AppWritable[];
