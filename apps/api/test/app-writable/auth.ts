import type { AppWritable } from '../app-writable-check.ts';

const noRls = (table: string, writer: string) =>
  `no RLS on "${table}" (sign-in service table); only better-auth writes it (${writer}, auth.ts)`;
const userWriter = 'Google sign-in creates and updates the row';

export default [
  {
    table: 'invitation', columns: ['status'],
    readBy: {
      br_apply_first_core_invitation: 'applies only the marked invitation with i.status = \'accepted\', set in ' +
        'this transaction (i.xmin); the marker (first_core_invitations) is not writable for the API',
      br_apply_invitation: 'applies only an invitation with i.status = \'accepted\'',
      br_cancel_inviter_invitations: 'trigger on member_tiers: when the inviter leaves or is lowered, cancels their ' +
        'rows WHERE i.status = \'pending\' (only the ones the new tier may no longer invite into)',
      br_cancel_stale_core_invitations: 'cancels rows WHERE i.status = \'pending\'',
      br_cancel_stale_invitations: 'cancels rows WHERE i.status = \'pending\' that 116 refuses on accept',
      br_first_core_invitation_open: 'open only while the marked invitation has i.status = \'pending\'; another ' +
        'status only closes it',
      br_member_default_tier: 'starts the new member at guest only when an invitation of the same company, accepted ' +
        'in this transaction (i.xmin), has i.status = \'accepted\' and tier guest; the invitation_guard trigger lets ' +
        'only the invitee accept it',
      br_remove_member_rows: 'cancels the leaving person\'s rows WHERE i.status = \'pending\'',
      br_stale_core_invitation_tenants: 'lists companies with rows WHERE i.status = \'pending\'',
      br_stale_invitation_tenants: 'lists companies with rows WHERE i.status = \'pending\'',
    },
    why: 'GRANT UPDATE (status) only; trigger invitation_guard: the signed-in user in the invitation\'s ' +
      'company, pending -> canceled by its inviter or a core member, pending -> accepted (unexpired) and back only by ' +
      'the invitee (verified email), no other column may change',
  },
  {
    table: 'user', columns: ['createdAt'],
    readBy: {
      br_admin_successor: 'breaks ties between candidates of the same tier and updated_at by u."createdAt"',
      br_join_as_fixture: 'only mentions "createdAt" of the new member row (now()) and the word user in its error ' +
        'message; never reads "user"',
    },
    why: noRls('user', userWriter) + '; set on create',
  },
  {
    table: 'user', columns: ['email'],
    readBy: {
      br_apply_first_core_invitation: 'matches the marked invitation to the caller by lower(u.email) = ' +
        'lower(i.email) and u.id = br_user()',
      br_apply_invitation: 'matches the invitation to the caller by lower(u.email) = lower(i.email) and u.id = br_user()',
      br_departed_may_sign_in: 'finds the person who left within the grace by lower(u.email), the address Google ' +
        'or GitHub just verified; returns only a yes or no, and the session it allows has no workspace',
      br_invitation_inviter_may_invite: 'matches the invitation to the caller by lower(u.email) = lower(i.email) and ' +
        'u.id = br_user(); returns only a yes or no',
      br_is_first_core_invitation: 'matches the invitation to the caller by lower(u.email) = lower(i.email) and ' +
        'u.id = br_user(); returns only a yes or no',
      br_kb_resolve_share: 'turns "user:<email>" into a user id, only for members of this company ("member" join)',
      br_member_default_tier: 'matches the guest invitation to the new member by lower(u.email) = lower(i.email); the ' +
        'invitation must be accepted in this transaction, which only the invitee with that verified email can do',
      br_remove_member_rows: 'cancels the leaving person\'s pending invitations matched by email',
    },
    why: noRls('user', userWriter) + '; UNIQUE, comes from the Google profile; the only public auth routes are sign-in, ' +
      'callback, get-session and sign-out (authRoutes), so there is no change-email route',
  },
  {
    table: 'user', columns: ['emailVerified'],
    readBy: {
      br_apply_first_core_invitation: 'applies the marked invitation only when the caller\'s u."emailVerified" is true',
      br_apply_invitation: 'applies an invitation only when the caller\'s u."emailVerified" is true',
      br_departed_may_sign_in: 'answers yes only when u."emailVerified" is true',
      br_invitation_inviter_may_invite: 'answers only when the caller\'s u."emailVerified" is true, else false',
      br_is_first_core_invitation: 'answers only when the caller\'s u."emailVerified" is true, else false',
    },
    why: noRls('user', userWriter) + '; validateUserInfo only lets in a Google profile with emailVerified true',
  },
  {
    table: 'user', columns: ['id'],
    readBy: {
      br_departed_may_sign_in: 'joins u.id = member_departures.user_id, which the app cannot write',
      br_a2a_expire_groups: 'through br_a2a_merge, only the word user and the key id in the merged run\'s handoff ' +
        'chain JSON ({kind: user, id: asker}); never reads "user"',
      br_a2a_reply_started: 'through plain helper br_a2a_speak_started, the same chain JSON as ' +
        'br_release_agent_held; never reads "user"',
      br_post_agent_reply: 'through br_a2a_merge, the same chain JSON as br_a2a_expire_groups; never reads "user"',
      br_release_agent_held: 'through plain helper br_a2a_speak_started, only the word user and the key id in ' +
        'the chain root\'s handoff JSON ({kind: user, id: author}, as in 178); never reads "user"',
      br_kb_setup_preview_acls: 'only mentions the word user (an entry of a source list, type = \'user\') and id of ' +
        'lists, spaces and documents; never reads "user"',
      br_dispatch_in_company: 'only mentions the word user (p_kind = \'user\', then "member"."userId") and ' +
        'agents a.id; never reads "user"',
      br_dispatch_confirm_owner: 'only mentions the word user (assignee_kind = \'user\') and id of cards, agents ' +
        'and work items; never reads "user"',
      br_dispatch_party: 'only mentions the word user (dispatcher_kind = \'user\', \'user:\' handler keys) and ' +
        'id of cards and agents; never reads "user"',
      br_make_computer_use_grant: 'only mentions id of approvals, bridges, grants and agents (br_own_agent) and the ' +
        'word user in br_user() and user_id; never reads "user"',
      br_make_mcp_grant: 'only mentions id of approvals, tasks, bridges, grants and agents (br_own_agent) and the ' +
        'word user in br_user() and user_id; never reads "user"',
      br_use_computer_use_grant: 'only mentions id of tasks, bridges, grants and agents (br_own_agent) and the word ' +
        'user in br_user() and user_id; never reads "user"',
      br_use_mcp_grant: 'only mentions id of tasks, bridges, grants and agents (br_own_agent) and the word user ' +
        'in br_user() and user_id; never reads "user"',
      br_dispatch_rollup_reader: 'only mentions the word user (dispatcher_kind = \'user\', br_user()) and id ' +
        'of work items, cards and agents; never reads "user"',
      br_dispatch_task_due: 'only mentions the word user (actor_kind = \'user\') and id of cards and tasks; ' +
        'never reads "user"',
      br_dispatch_task_guard: 'only mentions the word user (actor_kind = \'user\' in br_dispatch_task_next) and id ' +
        'of cards and tasks; never reads "user"',
      br_dispatch_reclaimable: 'only mentions the word user (assignee_kind = \'user\') and id of cards, agents ' +
        'and work items; never reads "user"',
      br_stop_waiting_card_batch: 'only mentions the word user (actor_kind = \'user\' for its event and in ' +
        'br_dispatch_task_next) and id of cards, tasks, events and transfer requests; never reads "user"',
      br_stop_waiting_cards: 'only mentions the word user (actor_kind = \'user\' for its event and in ' +
        'br_dispatch_task_next) and id of cards, tasks, events and transfer requests; never reads "user"',
      br_notify: 'the same words through br_dispatch_party_of, plus "member"."userId" for the recipient; never ' +
        'reads "user"',
      br_notify_system: 'the same words through br_dispatch_party_of, plus "member"."userId" for the recipient; ' +
        'never reads "user"',
      br_dispatch_overdue: 'only mentions the word user (dispatcher_kind and assignee_kind = \'user\', \'user:\' ' +
        'handler keys) and id of cards, plus "member"."userId" for the recipient; never reads "user"',
      br_dispatch_auto_accepted_people: 'only mentions the word user (dispatcher_kind and assignee_kind = ' +
        '\'user\') and id of cards, plus "member"."userId" for each person; never reads "user"',
      br_admin_successor: 'joins u.id = t.user_id for the tie-break by "createdAt"',
      br_post_agent_message: 'only the word user and the key id in the reply handoff\'s chain JSON ' +
        '({kind: user, id: owner}); never reads "user"',
      br_authz_org_unit: 'only mentions the word user (member_kind = \'user\') and id of unit and agent rows; ' +
        'never reads "user"',
      br_can_add_member: 'only mentions the word user (member_kind = \'user\') and id of channels and units; ' +
        'never reads "user"',
      br_can_list_unit: 'only mentions the word user (member_kind = \'user\') and u.id of org_units; never reads "user"',
      br_channel_unit_member_guard: 'trigger channel_members_unit_guard: only mentions the word user (member_kind = \'user\') ' +
        'and c.id of channels; never reads "user"',
      br_org_unit_level_check: 'only mentions the word user (member_kind = \'user\') and id of units; never reads "user"',
      br_org_unit_member_guard: 'only mentions the word user (member_kind = \'user\') and id of units and agents; ' +
        'never reads "user"',
      br_unit_add_ok: 'only mentions the word user (p_kind = \'user\') and id of units and agents; never reads "user"',
      br_unit_lead_of: 'only mentions the word user (member_kind = \'user\') and u.id of org_units; never reads "user"',
      br_apply_first_core_invitation: 'requires u.id = br_user() (the caller) for the invitation email',
      br_is_first_core_invitation: 'requires u.id = br_user() (the caller) for the invitation email; returns ' +
        'only a yes or no',
      br_apply_invitation: 'requires u.id = br_user() (the caller) for the invitation email',
      br_departed_tenants: 'only mentions id of tenants (t.id) and the word user of br_user(); never reads "user"',
      br_invitation_inviter_may_invite: 'requires u.id = br_user() (the caller) for the invitation email; returns ' +
        'only a yes or no',
      br_join_as_fixture: 'only mentions id of the new member row (gen_random_uuid()) and the word user in its error ' +
        'message; never reads "user"',
      br_kb_can_add: 'only mentions the word user (member_kind = \'user\' for unit members) and id of ' +
        'kb_spaces and kb_sources (sp.id, src.id); never reads "user"',
      br_kb_can_manage: 'only mentions the word user for unit members and share subjects, and id of ' +
        'kb_docs, kb_spaces, and kb_sources; never reads "user"',
      br_kb_can_read: 'only mentions id of kb_docs and kb_spaces (d.id, s.id); never reads "user"',
      br_remove_task_output: 'only mentions the word user (staff_messages.role = \'user\') and id of other ' +
        'tables; never reads "user"',
      br_kb_can_see_space: 'only mentions the word user (member_kind = \'user\') and s.id of kb_spaces; ' +
        'never reads "user"',
      br_kb_share_on_mention: 'only mentions id of kb_docs and kb_spaces and the share subject \'user\'; never ' +
        'reads "user"',
      br_kb_share_on_request: 'only mentions id of requests, kb_docs and kb_spaces and the share subject \'user\'; ' +
        'never reads "user"',
      br_kb_share_revoke: 'only mentions id of kb_docs and kb_spaces and the share subject \'user\'; through ' +
        'br_kb_resolve_share (a definer, listed here) it only learns whether the frontmatter still names p_user',
      br_kb_move_readers: 'joins u.id = member_tiers.user_id of the caller\'s own company, for the names of people who ' +
        'may read a moved document; no permission depends on it',
      br_kb_users_can_read: 'only mentions id of kb_docs and kb_spaces (d.id, s.id) and the share subject \'user\'; ' +
        'never reads "user"',
      br_kb_resolve_share: 'returns u.id for "user:<email>" joined to "member" of this company',
      br_member_default_tier: 'joins u.id = NEW."userId" (the new member) to find their guest invitation by email',
      br_remove_member_rows: 'requires u.id = p_user (the leaving person) to find their invitations',
      br_set_task_status_message: 'through plain helper br_task_status_text: joins u.id = t.origin_user_id (the asker) ' +
        'and b.id = t.taken_over_by (the colleague who took it over, 106) for the names in the status sentence; the ' +
        'task is the caller\'s own (t.origin_user_id = br_user()) or the one the caller took over ' +
        '(t.taken_over_by = br_user()); neither column has an UPDATE grant',
      br_set_task_status_message_id: 'through br_task_status_text, same join u.id = t.origin_user_id, to build the ' +
        'waiting sentence it compares with the posted message',
      br_takeover_begin: 'through plain helper br_task_status_text, same joins u.id = t.origin_user_id and b.id = ' +
        't.taken_over_by, for the 「…已取消。」 line of each sub-task it stopped; neither column ' +
        'has an UPDATE grant',
      br_takeover_notice: 'joins b.id = t.taken_over_by (the caller, who took the task over) for the name in the ' +
        'asker\'s notice line; taken_over_by has no UPDATE grant',
      br_agent_may_approve: 'through plain helper br_agent_approver_ok, only mentions id of agents and the word ' +
        'user in br_user(), user_id and subject = \'user\'; never reads "user"',
      br_approval_approver_may: 'only mentions id of approvals, the same helper and the word user in br_user() and ' +
        'origin_user_id; never reads "user"',
    },
    why: noRls('user', userWriter) + '; primary key usr_<uuid>; foreign keys from "member", member_tiers, "session" ' +
      'and "account" have no ON UPDATE CASCADE, so changing a referenced id fails',
  },
  {
    table: 'user', columns: ['name'],
    readBy: {
      br_departed_tenants: 'only mentions name of tenants (t.name, the workspace name it lists); never reads "user"',
      br_kb_move_readers: 'returns the names of people who may read a document after a move, to someone who may move ' +
        'it; a name is shown as data and decides nothing',
      br_make_computer_use_grant: 'only reads the app\'s name from the card (computer_use->\'app\'->>\'name\'); ' +
        'never reads "user"',
      br_kb_resolve_share: 'only mentions name of channels and groups (c.name, g.name); matches users by email, not name',
      br_remove_task_output: 'only mentions the word user (staff_messages.role = \'user\') and attachments.name; ' +
        'never reads "user"',
      br_set_task_status_message: 'through plain helper br_task_status_text: writes coalesce(u.name, \'\') of the asker ' +
        'into the status message body (an agent_summary the app cannot edit itself), and after a takeover ' +
        'coalesce(b.name, \'\') of the colleague who took it over; see the open point in why',
      br_set_task_status_message_id: 'through br_task_status_text: the posted body must equal the waiting sentence with ' +
        'the asker\'s name, so a name changed in between only makes the recording fail (returns false)',
      br_takeover_begin: 'through br_task_status_text: writes coalesce(u.name, \'\') of the asker into the status line ' +
        'of each sub-task it stopped (an agent_summary the taker cannot write directly), the same sentence the cancel ' +
        'route writes; see the open point in why',
      br_takeover_notice: 'writes coalesce(b.name, \'\') of the colleague who took the task over into the asker\'s ' +
        '幕僚 notice line (a staff_messages row the taker cannot write directly); see the open point in why',
    },
    why: noRls('user', userWriter) + '; display name from the Google profile. Open point for security: ' +
      'with no RLS the database lets the app role change any person\'s name, and br_set_task_status_message writes ' +
      'that name into a message the app cannot edit directly; only the API (Google profile sync) limits it',
  },
  {
    table: 'account', columns: ['createdAt'],
    readBy: {
      br_join_as_fixture: 'only mentions the word account in its error messages (\'a fixture account joins ' +
        '...\') and "createdAt" of the new member row; never reads "account"',
    },
    why: noRls('account', 'Google link; update hook keepOnlyDriveGrant, tokens encrypted') + '; set on create',
  },
  {
    table: 'account', columns: ['id'],
    readBy: {
      br_post_agent_reply: 'through plain helper br_agent_held_sentence, only the lock word \'account\' (a p_lock category); ' +
        'never reads "account"',
      br_post_agent_held: 'only the lock word \'account\' (a category of p_lock, as in contracts agentMessageLock); never reads "account"' +
        ', and agent_tasks.id of the caller\'s own task',
      br_join_as_fixture: 'only mentions the word account in its error messages (\'a fixture account joins ' +
        '...\') and id of the new member row; never reads "account"',
    },
    why: noRls('account', 'Google link; update hook keepOnlyDriveGrant, tokens encrypted') + '; primary key',
  },
  {
    table: 'account', columns: ['userId'],
    readBy: {
      br_join_as_fixture: 'only mentions the word account in its error messages (\'a fixture account joins ' +
        '...\') and "userId" of the new member row; never reads "account"',
    },
    why: noRls('account', 'Google link; update hook keepOnlyDriveGrant, tokens encrypted') + '; references "user"',
  },
  {
    table: 'session', columns: ['id'],
    readBy: {
      br_kb_purge: 'only mentions the word session in an error message (\'not this session\'\'s workspace\') and kb_docs.id',
      br_remove_member_rows: 'only mentions id of other tables (a.id, d.id, s.id, u.id); deletes sessions by "userId"',
      br_stop_mine: 'only mentions the word session in an error message (\'session required\') and agent_tasks.id',
      br_takeover_begin: 'only mentions the word session in an error message (\'session required\') and id of tasks, ' +
        'handoffs, agents, channels and cards',
      br_takeover_link: 'only mentions the word session in an error message (\'session required\') and agent_tasks.id',
    },
    why: noRls('session', 'session create hook binds the company') + '; primary key',
  },
  {
    table: 'session', columns: ['userId'],
    readBy: {
      br_remove_member_rows: 'signs the leaving person out: DELETE FROM "session" WHERE "userId" = p_user',
      br_takeover_begin: 'only mentions "member"."userId" (whether the asker is still in the company); never reads ' +
        '"session"',
    },
    why: noRls('session', 'session create hook binds the company') + '; references "user"',
  },
  {
    table: 'account', columns: ['accessToken', 'accessTokenExpiresAt', 'accountId', 'idToken', 'password', 'providerId',
      'refreshToken', 'refreshTokenExpiresAt', 'scope', 'updatedAt'], readBy: {},
    why: noRls('account', 'Google link; update hook keepOnlyDriveGrant, tokens encrypted') + '; no definer mentions ' +
      'these columns (cross-check above)',
  },
  {
    table: 'session', columns: ['activeOrganizationId', 'createdAt', 'expiresAt', 'ipAddress', 'token', 'updatedAt', 'userAgent'],
    readBy: {},
    why: noRls('session', 'session create hook binds the company') + '; no definer mentions these columns (cross-check ' +
      'above); br_tenant() comes from the request setting, not from this table',
  },
  {
    table: 'user', columns: ['image', 'updatedAt'], readBy: {},
    why: noRls('user', userWriter) + '; no definer mentions these columns (cross-check above)',
  },
  {
    table: 'verification', columns: ['createdAt', 'expiresAt', 'id', 'identifier', 'updatedAt', 'value'], readBy: {},
    why: noRls('verification', 'OAuth state') + '; no definer mentions these columns (cross-check above)',
  },
] satisfies AppWritable[];
