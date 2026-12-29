import type { AppWritable } from '../app-writable-check.ts';

// member_tiers: GRANT UPDATE (tier, updated_by, updated_at) only (075; 014 granted the whole table). Policy
// tier_change: USING tenant_id = br_tenant() AND br_is_admin() AND user_id <> br_user() AND (tier <> 'core' OR
// br_is_workspace_admin()); WITH CHECK tenant_id = br_tenant() AND (tier <> 'core' OR br_is_workspace_admin()).
// Trigger member_tiers_keep_workspace_admin stops the workspace admin's row leaving core; PRIMARY KEY (tenant_id,
// user_id). Trigger member_tiers_stamp (075) sets updated_at, and updated_by when someone is signed in.
const tierChange = 'policy tier_change: only a core member (br_is_admin) changes another person\'s row in the same ' +
  'company, a core row only by the workspace admin (br_is_workspace_admin), WITH CHECK keeps tenant_id = br_tenant()';

export default [
  {
    table: 'member_tiers', columns: ['tier'],
    readBy: {
      br_link_agent_message: 'through plain helper br_agent_ask_item, the caller\'s tier must read the ' +
        'work item\'s level before its link is written; a tier changes only through the confirmed change',
      br_post_agent_ask: 'through plain helper br_agent_ask_item, the asker\'s tier, then the asked ' +
        'Agent\'s owner\'s, must read the work item\'s level; a tier changes only through the confirmed change',
      br_admin_channel_rows_above_tier: 'lists, for the workspace admin only and in their own company, the ' +
        'channel members whose tier does not read the channel level; a tier only changes through tier_change, and the ' +
        'list by itself changes nothing (br_admin_resolve_channel_row checks the row again and the API audits it)',
      br_a2a_merge_recheck: 'at the merged run\'s claim the asker\'s tier must read the channel\'s level, and ' +
        'through br_a2a_ceiling the run\'s ceiling may not exceed the asker\'s tier; a tier only changes through ' +
        'tier_change, and a wrong lower tier only refuses',
      br_admin_successor: 'orders candidates core, inner, outer; tiers are only set by tier_change (core rows by the ' +
        'workspace admin) and the caller\'s own row is excluded',
      br_agent_may_approve: 'through plain helper br_agent_approver_ok, reads the caller\'s own tier (at least ' +
        'inner, and the agent\'s position) to answer whether they may approve; a tier only changes through tier_change',
      br_apply_first_core_invitation: 'writes tier = core on the caller\'s row, only for the marked invitation ' +
        'of a company with no other member and no admin; it does not read member_tiers.tier',
      br_apply_invitation: 'writes tier = the invitation\'s tier for the caller, after checking a core invitation ' +
        'came from the workspace admin; it does not read member_tiers.tier',
      br_approval_approver_may: 'the same helper for whoever approved the caller\'s own card; it returns only yes or ' +
        'no, and a tier only changes through tier_change (admins, not their own row)',
      br_authz_tiers: 'returns each member\'s tier to the authorization sync; a tier only changes through tier_change ' +
        '(admins, not their own row, core only by the workspace admin)',
      br_authz_tiers_for_core: 'the same list for a core member of this workspace only (br_tier() = core, ' +
        'else 42501); a tier only changes through tier_change (admins, not their own row, core only by the workspace admin)',
      br_cancel_inviter_invitations: 'trigger member_tiers_cancel_inviter_invitations: compares NEW.tier with ' +
        'OLD.tier of the row being changed; a lower tier only cancels that person\'s pending invitations',
      br_cancel_stale_invitations: 'cancels pending invitations whose inviter\'s tier may no longer invite into ' +
        'them; nobody changes their own tier (tier_change), and 116 refuses those invitations anyway',
      br_stale_invitation_tenants: 'lists the companies with such an invitation, the same check, for the ' +
        'sync role only; it returns no tier',
      br_channel_floor: 'lowers a channel\'s floor to each member\'s tier ceiling (no row = guest) for an Agent ' +
        'reply\'s data ceiling; a tier only changes through tier_change, and a wrong lower tier only narrows',
      br_channel_has_guest: 'true when a member\'s tier is guest or missing, which refuses Agent messages there; ' +
        'a tier only changes through tier_change (admins, not their own row), and the check fails closed',
      br_a2a_recheck: 'the same reads as br_post_agent_message at the reply\'s claim (acceptance 4)',
      br_post_agent_message: 'through br_a2a_w1 and br_a2a_ceiling, the asker and the owner must read the ' +
        'channel\'s level and the reply\'s ceiling is their lowest tier; a tier only changes through tier_change, and a ' +
        'wrong lower tier only narrows',
      br_disable_auto_speak_on_guest_join: 'turns off the switch when a guest or tierless member is added; ' +
        'tier_change does not let the caller choose their own tier, and this trigger can only turn the switch off',
      br_channel_member_level_ok: 'policy member_add_level: reads the added person\'s tier to check it reads the ' +
        'channel level; a tier only changes through tier_change, and an exception needs the workspace admin',
      br_dispatch_party: 'through br_dispatch_tier_reads a party must hold a tier at least the card ' +
        'and work item level; nobody changes their own tier (tier_change USING user_id <> br_user()), and a lower tier ' +
        'only takes a card away',
      br_dispatch_rollup_reader: 'through br_dispatch_tier_reads the reader must hold a tier at least the ' +
        'parent work item\'s level; the caller cannot change their own tier, and a lower tier only takes the rollup away',
      br_dispatch_reclaimable: 'through br_dispatch_tier_reads the asker must still hold the card and work item ' +
        'level and the executor (a person, or the owner of a personal Agent) must no longer; nobody changes their own ' +
        'tier, and a lower executor tier only lets the card\'s asker take it back',
      br_dispatch_reads_level: 'the read policy of dispatch_cards asks br_dispatch_tier_reads for ' +
        'the caller\'s own tier against the card and work item level; the caller cannot change their own tier',
      br_notify: 'through br_dispatch_party_of (br_dispatch_tier_reads), the same tier rule as br_dispatch_party ' +
        'for the sender and each recipient; a lower tier only takes a card\'s notifications away',
      br_dispatch_overdue: 'br_dispatch_tier_reads for each recipient of an overdue reminder, the same tier rule ' +
        'as br_dispatch_party; nobody changes their own tier, and a lower tier only takes the reminder away',
      br_notify_system: 'through br_dispatch_party_of (br_dispatch_tier_reads), the same tier rule as ' +
        'br_dispatch_party for who gets an overdue reminder; a lower tier only takes the reminder away',
      br_dispatch_auto_accepted_people: 'through br_dispatch_party_of (br_dispatch_tier_reads), the same tier ' +
        'rule for who hears of an automatic acceptance; a lower tier only takes the notification away',
      br_core_tier_tenure: 'lists rows WHERE t.tier = \'core\'; core can only be granted or taken by the workspace admin',
      br_invitation_inviter_may_invite: 'reads the inviter\'s tier to answer whether they may still invite into the ' +
        'invitation\'s tier; a yes or no for the invitee only, who could not read that row (014 tier_read)',
      br_kb_can_read: 'compares the caller\'s tier with the document level; nobody can change their own tier ' +
        '(tier_change USING user_id <> br_user())',
      br_kb_share_on_mention: 'reads the tier of each person in the conversation to skip anyone below the ' +
        'document level; a tier only changes through tier_change, never by the person themselves',
      br_kb_share_on_request: 'reads the tier of the person who asked to skip a share below the document level; ' +
        'a tier only changes through tier_change, never by the person themselves',
      br_kb_users_can_read: 'compares each person\'s tier with the document level, only in the caller\'s company ' +
        '(p_tenant = br_tenant()); nobody can change their own tier (tier_change USING user_id <> br_user())',
      br_kb_move_readers: 'compares each member\'s tier with the level of a document before and after a move, only in the ' +
        'caller\'s company (br_tenant()) and only for a document the caller may edit; it returns no tier, and nobody can ' +
        'change their own (tier_change USING user_id <> br_user())',
      br_memory_channel_has_guest: 'returns whether a readable channel in the caller\'s company has any guest. ' +
        'It returns no tier or member ID. Tiers only change through tier_change',
      br_keep_workspace_admin: 'trigger member_tiers_keep_workspace_admin: refuses when NEW.tier <> core on the ' +
        'admin\'s row (the guard itself); it reads the value the caller is writing, which is the point of the check',
      br_join_as_fixture: 'writes tier = p_tier for the caller\'s own new member row; refuses unless the cluster has ' +
        'the role brain_ripple_fixtures (local and CI databases only, init.sql; the app role cannot create roles)',
      br_kb_can_add: 'compares the caller\'s own tier with the target space (outer or more to add outside ' +
        'personal spaces) and with the level being added; nobody can change their own tier (tier_change USING ' +
        'user_id <> br_user())',
      br_kb_can_manage: '(took over br_kb_can_edit\'s tier check): the caller\'s own tier. In a personal space ' +
        'only the owner manages and no tier is asked; elsewhere the caller needs at least outer, and a company-wide ' +
        'space, membership of its channel or unit, or a share with the edit role; nobody can change their own tier ' +
        '(tier_change USING user_id <> br_user())',
      br_kb_can_purge: '2.6: outside personal spaces only the caller\'s own core tier may purge; nobody can ' +
        'change their own tier (tier_change USING user_id <> br_user()) and core is granted only by the workspace admin',
      br_kb_can_read_revision: 'compares the caller\'s own tier with an old version\'s level before showing it ' +
        '(outside the owner\'s personal space); nobody can change their own tier (tier_change USING user_id <> br_user())',
      br_kb_can_share_to: 'reads the caller\'s own tier (refuses guest, caps the share level at it) for the ' +
        'share and the list of spaces; nobody can change their own tier (tier_change USING user_id <> br_user())',
      br_kb_can_see_space: 'compares the caller\'s own tier with the space level (br_kb_level_tier); ' +
        'nobody can change their own tier (tier_change USING user_id <> br_user())',
      br_org_unit_level_check: 'trigger org_units_level_check: refuses a data level above what a unit lead\'s ' +
        'tier may read; nobody changes their own tier (tier_change USING user_id <> br_user())',
      br_org_unit_member_guard: 'trigger org_unit_members_guard: 負責人降成訪客或讀不到單位等級時，`br_unit_lead` 回 false; ' +
        'on insert it reads the stored tier, which only tier_change changes (core by the workspace admin)',
      br_unit_add_ok: 'policy helper: checks the added person\'s tier (a lead is not a guest, the unit level is ' +
        'readable); tiers only change through tier_change',
      br_unit_lead_of: 'M-1 effective lead: a lead row counts only while that person\'s tier is not guest and may ' +
        'read the unit level; nobody changes their own tier (tier_change USING user_id <> br_user())',
      br_kb_is_core: 'EXISTS a core row for p_user; core is granted only by the workspace admin',
      br_kb_share_to_company: 'reads the caller\'s own tier (refuses guest before any lock; br_kb_can_share_to caps the level); ' +
        'nobody can change their own tier (tier_change USING user_id <> br_user())',
      br_kb_space_level_limit: 'a personal space\'s ceiling is at most its owner\'s clearance, whatever max_level says; ' +
        'the owner cannot raise their own tier (tier_change USING user_id <> br_user()), and another core member ' +
        'raising it only lets the owner keep more in the owner\'s own space',
      br_kb_above_limit: 'compares a personal document with its owner\'s tier to set the held mark; the owner cannot change ' +
        'their own tier (tier_change USING user_id <> br_user())',
      br_kb_allow_owner: 'the workspace admin only: finds which documents of the folder are above the new owner\'s tier; the ' +
        'owner cannot change their own tier (tier_change USING user_id <> br_user())',
      br_kb_owner_tier_changed: 'trigger member_tiers_recheck_spaces: a lower tier than before ends what the person was allowed ' +
        'above it; any change marks their documents again. Nothing is allowed here',
      br_member_default_tier: 'writes core for an owner or admin "member" row, else outer, on insert only',
      br_read_rank: 'returns the caller\'s own tier as a read rank for the Work Graph policies and for who writes a rollup note ' +
        '(br_dispatch_rollup_guard: inner and core); the caller ' +
        'cannot change their own tier (tier_change USING user_id <> br_user()), and raising another person is an admin\'s ' +
        'tier change, which already widens what that person reads everywhere',
      br_reads_space: 'a guest\'s item or wait opens a space only when its creator\'s tier is core, inner ' +
        'or outer (a guest cannot open a space to another guest); the creator cannot change their own tier ' +
        '(tier_change USING user_id <> br_user()), and raising someone above guest is an admin\'s tier change',
      br_remove_member: 'refuses to remove a core member unless the caller is the workspace admin; core is set only ' +
        'by the workspace admin',
      br_tier: 'returns the caller\'s own tier, which the caller cannot change (tier_change USING user_id <> br_user())',
      br_transfer_workspace_admin: 'requires the new admin\'s row to be core; core rows change only by the ' +
        'workspace admin, who is the caller here',
      br_request_member_change: 'reads the caller\'s own tier for who they may ask about, and keeps the subject\'s tier ' +
        'on the request without telling it; a request grants nothing, and nobody changes their own tier (tier_change)',
      br_void_stale_member_changes: 'ends open member requests whose subject or requester now has another tier than ' +
        'recorded; a changed tier can only end a request, never open or apply one',
      br_change_draft_facts: 'part of one hash of what a prepared change rests on, so a changed tier only ends the draft',
      br_create_change_draft: 'reads the subject\'s tier to refuse a core member and to remember it on the draft, without ' +
        'telling it; a draft grants nothing, and the tier policies are asked again when its person presses it',
      br_void_stale_change_drafts: 'ends open drafts whose subject or requester now has another tier than recorded; a ' +
        'changed tier can only end a draft, never open or apply one',
    },
    why: tierChange + '; trigger member_tiers_keep_workspace_admin keeps the workspace admin core, and ' +
      'member_tiers_first_core_admin names the first core member admin',
  },
  {
    table: 'member_tiers', columns: ['updated_at'],
    readBy: {
      br_link_agent_message: 'through plain helper br_agent_ask_item, work_items.updated_at only, ' +
        'never this column',
      br_post_agent_ask: 'through plain helper br_agent_ask_item, work_items.updated_at only, never ' +
        'this column',
      br_admin_successor: 'orders candidates of the same tier by t.updated_at (earliest first). A core member can set ' +
        'it on another person\'s non-core row and so reorder inner or outer candidates; core rows only the workspace ' +
        'admin, who is the one being succeeded',
      br_apply_first_core_invitation: 'only writes updated_at = now() on the caller\'s row; never reads it',
      br_apply_invitation: 'only writes updated_at = now() on the caller\'s row; never reads it',
      br_core_tier_tenure: 'returns t.updated_at of core rows (how long each has been core, members.ts:117); core rows ' +
        'can only be changed by the workspace admin',
      br_disable_auto_speak_on_guest_join: 'reads member_tiers.tier of the joining person; only mentions ' +
        'channels.updated_at (SET updated_at = now()), never member_tiers.updated_at',
      br_first_core_admin: 'trigger on member_tiers; only mentions tenant_settings.updated_at (SET updated_at = now()), ' +
        'never reads member_tiers.updated_at',
      br_kb_share_to_company: 'reads only tier of the caller\'s own row; the updated_at it names is ' +
        'kb_docs.updated_at = now() on the shared copy, never member_tiers.updated_at',
      br_transfer_workspace_admin: 'only mentions tenant_settings.updated_at (SET updated_at = now()); never reads ' +
        'member_tiers.updated_at',
    },
    why: tierChange + '; the API writes clock_timestamp() (members.ts:370, workspace-admin.ts:27) and the value only ' +
      'orders people of the same tier',
  },
  {
    table: 'member_tiers', columns: ['updated_by'],
    readBy: {
      br_apply_first_core_invitation: 'only writes updated_by = NULL on the caller\'s row; never reads it',
      br_apply_invitation: 'only writes updated_by = the invitation\'s inviterId on the caller\'s row; never reads it',
    },
    why: tierChange + '; a label of who changed the tier, no definer decides anything on it',
  },
  {
    table: 'tenant_settings', columns: ['updated_at'],
    readBy: {
      br_apply_invitation: 'reads tenant_settings.admin_user_id only (a core invitation must come from the workspace ' +
        'admin) and writes member_tiers.updated_at = now(); never reads tenant_settings.updated_at',
      br_first_core_admin: 'only writes updated_at = now() when it names the first admin; never reads it',
      br_transfer_workspace_admin: 'only writes updated_at = now() with the new admin_user_id; never reads it',
    },
    why: 'policy settings_change: only a core member (br_is_admin) of the company, WITH CHECK tenant_id = br_tenant(); ' +
      'column grant (049) leaves admin_user_id and tenant_id out, so the admin can only be changed by the definers',
  },
  {
    table: 'tenant_settings', columns: ['hidden_tiers'],
    readBy: {
      br_request_member_change: 'refuses a request for a tier the company hides; only a core member changes the list ' +
        '(settings_change), and it can only refuse more or fewer requests, which a core member decides anyway',
      br_create_change_draft: 'prepares nothing for a tier the company hides; the change itself asks the list again when ' +
        'its person presses it (assertTierVisible)',
    },
    why: 'policy settings_change: only a core member (br_is_admin) of the company, WITH CHECK tenant_id = br_tenant(); ' +
      'CHECK constraint on hidden_tiers limits the values and leaves core out',
  },
  {
    table: 'level_raises', columns: ['decided_at'],
    readBy: {
      br_stop_level_raises: 'only writes decided_at = now() when it expires a pending raise; never reads it',
      br_takeover_begin: 'same as br_stop_level_raises, through the shared body br_stop_level_raise_rows (106)',
    },
    why: 'policy level_raise_own: USING and WITH CHECK tenant_id = br_tenant() AND origin_user_id = br_user(), so ' +
      'only the person who asked changes their own raise; column grant (033) is status, decided_at, delivered_at',
  },
  {
    table: 'level_raises', columns: ['status'],
    readBy: {
      br_remove_task_output: 'only names agent_tasks.status (is the task finished); never reads this column',
      br_notify: 'through plain helper br_notify_party it reads level_raises only for origin_user_id and ' +
        'task_id (the asker is the party); the status it names is dispatch_cards.status, not this column',
      br_stop_level_raises: 'expires rows WHERE r.status = \'pending\' of finished tasks; a row the asker already ' +
        'moved off pending is skipped, which only stops it expiring something that is no longer waiting',
      br_takeover_begin: 'same as br_stop_level_raises, through br_stop_level_raise_rows, for the tasks it just stopped',
    },
    why: 'policy level_raise_own: only the asker\'s own rows in their company (tenant_id = br_tenant() AND ' +
      'origin_user_id = br_user(), USING and WITH CHECK); CHECK constraint on status limits the values',
  },
  {
    table: 'tenant_settings', columns: ['ai_exclude', 'tier_labels'], readBy: {},
    why: 'policy settings_change: only a core member (br_is_admin) of the company, WITH CHECK tenant_id = br_tenant(); ' +
      'no definer mentions these columns (cross-check above); display labels and the AI exclusion list',
  },
  {
    table: 'level_raises', columns: ['delivered_at'], readBy: {},
    why: 'policy level_raise_own: only the asker\'s own rows in their company; no definer mentions this column ' +
      '(cross-check above); a delivery timestamp',
  },
] satisfies AppWritable[];
