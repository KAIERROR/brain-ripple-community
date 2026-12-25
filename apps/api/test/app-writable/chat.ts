import type { AppWritable } from '../app-writable-check.ts';

const removalDecide = 'policy message_removal_decide: USING tenant_id = br_tenant() AND br_is_admin() AND status = ' +
  '\'pending\' (a decision is made once); WITH CHECK decided_by = br_user() OR status = \'expired\', sole_core only ' +
  'while br_core_tier_tenure() has one row; CHECK (status <> \'removed\' OR sole_core OR decided_by <> requested_by) ' +
  'keeps it a two-person decision';
const topicOwn = 'policy topic_read_position_own: USING and WITH CHECK tenant_id = br_tenant() AND user_id = br_user(), ' +
  'so a person only writes their own read positions; FOREIGN KEY (tenant_id, channel_id) to channels';
const topicMove = (what: string) => `copies ${what} of read positions of the renamed topic (WHERE tenant_id = ` +
  'br_tenant() AND channel_id AND topic of the removed message) to the new topic name, keeping the later position; ' +
  'each person only ever wrote their own rows, so the move cannot reach or raise anyone else\'s';
const messageEdit = 'policy message_edit: USING and WITH CHECK tenant_id = br_tenant() AND kind = \'user\' AND ' +
  'author_id = br_user() (USING also br_can_read_channel); column grant (004) is body and edited_at only; trigger ' +
  'messages_tombstone_final keeps a removed message removed';
const dmAuthor = 'policy dm_message_author_change: own messages (author_id = br_user()) in a DM the person is in ' +
  '(br_is_dm_member), WITH CHECK also br_dm_peer_present unless deleting; column grant (042) is body, edited_at, ' +
  'deleted_at, deleted_by; trigger dm_messages_tombstone_final keeps a deleted message deleted';

const channelCounter = 'policy channel_counter: USING tenant_id = br_tenant() AND br_channel_role(tenant_id, id) IS NOT ' +
  'NULL (a member of the channel), WITH CHECK tenant_id = br_tenant(); column grant (004)';

export default [
  {
    table: 'attachments', columns: ['task_id'],
    readBy: {
      br_attachment_sweep_tenants: 'lists companies with files to sweep: task_id IS NULL older than 24 hours, or a ' +
        'task_id that joins a finished task past retention',
      br_purge_attachments: 'deletes files with task_id IS NULL after 24 hours, and files whose task_id joins an ' +
        'agent_tasks row past retention. A task_id that joins no task is never swept (see the open point in why)',
      br_purge_member_attachments: 'an admin deletes a person\'s files with task_id IS NULL and counts the ones with ' +
        'a task_id',
      br_remove_task_attachment: 'a core member removes a task\'s file; task_id finds the task whose asker is ' +
        'told and whose runner can no longer fetch it. Open point for security: a file owner who points their ' +
        'own file at another task makes the removal notice go to that task\'s asker (wording only, nothing is read)',
    },
    why: 'policy attachment_own: USING and WITH CHECK tenant_id = br_tenant() AND owner_id = br_user(), so only the ' +
      'owner sets it on their own file; column grant (033) is task_id only. Open point for security: ' +
      'task_id has no foreign key, so an owner can set an id that joins no task and keep their own file past retention',
  },
  {
    table: 'channels', columns: ['updated_at'],
    readBy: {
      br_post_agent_ask: 'through plain helper br_agent_ask_item, work_items.updated_at only, never ' +
        'this column',
      br_disable_auto_speak_on_guest_join: 'trigger on channel_members; only writes updated_at = now() when a guest join ' +
        'turns the Agent auto-speak switch off; never reads it',
      br_set_channel_agent_auto_speak: 'only writes updated_at = now() when the channel owner turns the switch on or off; ' +
        'never reads it',
      br_takeover_begin: 'only locks the channel row (FOR NO KEY UPDATE) and writes agent_tasks.updated_at; ' +
        'never reads channels.updated_at',
      br_takeover_notice: 'only names agent_tasks.updated_at (the same-transaction check) and reads channels.name ' +
        'for the line; never reads channels.updated_at',
      br_kb_share_to_company: 'reads channels.data_level only; only writes kb_docs.updated_at = now() on the ' +
        'shared copy, never reads channels.updated_at',
      br_post_agent_reply: 'only names agent_message_targets.updated_at (replied, late or timeout); never reads ' +
        'channels.updated_at',
      br_release_agent_held: 'only names agent_message_targets.updated_at (held becomes replied or late); never ' +
        'reads channels.updated_at',
    },
    why: channelCounter,
  },
  {
    table: 'dm_files', columns: ['message_id'],
    readBy: {
      br_dm_file_sweep_tenants: 'lists companies with unsent files (message_id IS NULL, older than 24 hours) or files ' +
        'whose message is past br_dm_file_keep()',
      br_purge_dm_files: 'deletes unsent files after 24 hours and files whose dm_messages row is past br_dm_file_keep(); ' +
        'dm_messages.created_at is not writable by the API',
      br_purge_departed_dm_files: 'deletes by owner_id of people who left; only returns message_id for the count',
    },
    why: 'policy dm_file_attach: USING message_id IS NULL (attach once) and the owner (owner_id = br_user()) in the DM; ' +
      'WITH CHECK the message is the owner\'s own, not deleted, in the same DM (EXISTS dm_messages … author_id = br_user())',
  },
  {
    table: 'dm_messages', columns: ['deleted_at'],
    readBy: {
      br_purge_departed_dm_files: 'through plain helper br_count_expired_dm_files: bumps files_expired only on ' +
        'messages WHERE deleted_at IS NULL. The author deleting their own message only stops the "files expired" ' +
        'count on it; the files themselves are deleted either way',
      br_purge_dm_files: 'through br_count_expired_dm_files, same as above: a deleted message gets no expired count, ' +
        'and trigger dm_messages_tombstone_final keeps it deleted',
      br_kb_share_on_mention: 'shares only when the caller\'s own @ message has deleted_at IS NULL. The author ' +
        'deleting their own message only takes away their own way to share (trigger dm_messages_refs_gone also drops ' +
        'its refs), and a tombstone stays one (dm_messages_tombstone_final)',
    },
    why: dmAuthor,
  },
  {
    table: 'dm_messages', columns: ['body'],
    readBy: {
      br_search_messages: 'matches the search words (and, since 095, their bigrams) against body of DMs the caller is in ' +
        '(a dm_members row, 087) and returns ids only; a changed body is the author\'s own text',
    },
    why: dmAuthor,
  },
  {
    table: 'message_removals', columns: ['decided_at'],
    readBy: {
      br_remove_message: 'acts only on a request decided in this transaction (r.decided_at = transaction_timestamp()) ' +
        'by the caller (decided_by = br_user()) who is core (br_is_admin())',
    },
    why: removalDecide,
  },
  {
    table: 'message_removals', columns: ['decided_by'],
    readBy: {
      br_remove_message: 'acts only when r.decided_by = br_user(); the policy and CHECK make that a second core member, ' +
        'or the only one (sole_core)',
    },
    why: removalDecide,
  },
  {
    table: 'message_removals', columns: ['status'],
    readBy: {
      br_remove_message: 'acts only on r.status = \'removed\' decided in this transaction; a request can only leave ' +
        'pending once (USING status = \'pending\')',
    },
    why: removalDecide,
  },
  {
    table: 'messages', columns: ['body'],
    readBy: {
      br_a2a_reply_started: 'through plain helper br_a2a_speak_started, only names handoffs.body (the chain ' +
        'root\'s entry and first link); never reads messages.body',
      br_link_agent_message: 'only names handoffs.body (the task\'s channel), never this column',
      br_post_agent_ask: 'writes body of the new question and of its answer, both the server\'s own ' +
        'fixed sentences (br_agent_ask_question, br_agent_ask_answer); never reads a message\'s body',
      br_a2a_expire_groups: 'through br_a2a_merge, only writes body of the merged run\'s handoff; never reads ' +
        'messages.body (the API compiles the replies into the prompt, with RLS)',
      br_post_agent_reply: 'writes body of the new reply (the Bridge\'s text) and, through br_a2a_merge, of the ' +
        'merged run\'s handoff; never reads messages.body',
      br_post_agent_held: 'writes body of the held message, the server\'s fixed sentence for the category; ' +
        'never reads messages.body',
      br_release_agent_held: 'writes body of the caller\'s own held reply (agent_owner_id = br_user()), the text ' +
        'the owner approved; never reads messages.body. The API cannot edit agent_message rows (message_edit: kind = \'user\')',
      br_post_agent_message: 'writes body of the new Agent message (the Bridge\'s text) and of its reply ' +
        'handoffs; never reads messages.body',
      br_remove_message: 'writes body = \'\' on the removed message; it only reads body of handoffs, staff_messages and ' +
        'agent_summary_details, never messages.body',
      br_remove_task_output: 'only reads and rewrites body of staff_messages and agent_summary_details; it ' +
        'joins messages for id, channel_id, author_id, kind and created_at, never messages.body',
      br_message_not_empty: 'constraint trigger: refuses a live message whose body = \'\' when it has no ' +
        'channel_files row; it only reads body to refuse, never copies it. The author emptying their own text can only ' +
        'make their own message fail the check',
      br_search_messages: 'matches the search words (and, since 095, their bigrams) against body of channel messages the ' +
        'caller is a member of and returns ids only',
      br_set_task_result_message_id: 'only reads body of handoffs (h.body, the entry and context channel); checks the ' +
        'message\'s author, kind, channel and time, never messages.body',
      br_set_task_status_message: 'rewrites the status line of the caller\'s own agent_summary message, or after a ' +
        'takeover the line of the task the caller took over (only to the taken_over word); skips it when ' +
        'm.body already equals the new text. The API cannot edit agent_summary rows (message_edit: kind = \'user\')',
      br_set_task_status_message_id: 'links a task to its status message only when m.body equals the waiting status ' +
        'text and m.kind = \'agent_summary\'; the API cannot edit agent_summary bodies (message_edit: kind = \'user\')',
      br_takeover_begin: 'only reads body of handoffs (h.body->entry); checks only that the pressed message is not ' +
        'removed (deleted_at), never messages.body',
    },
    why: messageEdit,
  },
  {
    table: 'topic_read_positions', columns: ['channel_id'],
    readBy: { br_remove_message: topicMove('channel_id (it selects rows by it)') },
    why: topicOwn + '. Open point for security: a person can write their own row for a channel and topic ' +
      'they cannot read, and then sees the renamed topic if its first message is removed',
  },
  {
    table: 'topic_read_positions', columns: ['last_read_message_id'],
    readBy: { br_remove_message: topicMove('last_read_message_id') },
    why: topicOwn,
  },
  {
    table: 'topic_read_positions', columns: ['last_read_seq'],
    readBy: { br_remove_message: topicMove('last_read_seq (greatest of the two)') },
    why: topicOwn + '; CHECK (last_read_seq >= 0)',
  },
  {
    table: 'topic_read_positions', columns: ['tenant_id'],
    readBy: { br_remove_message: topicMove('tenant_id (it selects rows by tenant_id = br_tenant())') },
    why: topicOwn + '; WITH CHECK keeps tenant_id = br_tenant()',
  },
  {
    table: 'topic_read_positions', columns: ['topic'],
    readBy: { br_remove_message: topicMove('topic (it selects rows by the old name and writes the new one)') },
    why: topicOwn + '; CHECK (length(topic) BETWEEN 1 AND 60)',
  },
  {
    table: 'topic_read_positions', columns: ['updated_at'],
    readBy: { br_remove_message: topicMove('updated_at (greatest of the two)') },
    why: topicOwn,
  },
  {
    table: 'topic_read_positions', columns: ['user_id'],
    readBy: { br_remove_message: topicMove('user_id') },
    why: topicOwn + '; WITH CHECK keeps user_id = br_user()',
  },
  {
    table: 'channels', columns: ['last_seq'],
    readBy: {
      br_post_agent_ask: 'numbers the question and its answer (last_seq + 2), as br_post_agent_message ' +
        'numbers one; a member who moved the counter only makes their channel skip numbers or the insert fail on ' +
        'the unique seq',
      br_post_agent_reply: 'numbers the new reply (last_seq + 1), as br_post_agent_message; a member who moved ' +
        'the counter only leaves a gap or collides on the unique (channel_id, seq), which fails the insert',
      br_post_agent_held: 'numbers the held message (last_seq + 1), as br_post_agent_message',
      br_post_agent_message: 'numbers the new Agent message (last_seq + 1, as insertChannelMessage does); a member ' +
        'who moved the counter only leaves a gap or collides on the unique (channel_id, seq), which fails the insert',
    },
    why: channelCounter,
  },
  {
    table: 'dm_conversations', columns: ['last_message_at', 'last_seq'], readBy: {},
    why: 'policy dm_counter: USING and WITH CHECK tenant_id = br_tenant() AND br_user() is user_a or user_b, or one of ' +
      'a group DM\'s people (087); column grant (004); no definer mentions these columns (cross-check above)',
  },
  {
    table: 'dm_messages', columns: ['deleted_by', 'edited_at'], readBy: {},
    why: dmAuthor + '; no definer mentions these columns (cross-check above)',
  },
  {
    table: 'message_removals', columns: ['sole_core'], readBy: {},
    why: removalDecide + '; no definer mentions this column (cross-check above)',
  },
  {
    table: 'messages', columns: ['edited_at'], readBy: {},
    why: messageEdit + '; no definer mentions this column (cross-check above)',
  },
  {
    table: 'read_positions', columns: ['conversation_id', 'last_read_message_id', 'last_read_seq', 'scope', 'tenant_id',
      'updated_at', 'user_id'], readBy: {},
    why: 'policy read_position_own: USING and WITH CHECK tenant_id = br_tenant() AND user_id = br_user(), the person\'s ' +
      'own unread markers; no definer mentions these columns (cross-check above)',
  },
] satisfies AppWritable[];
