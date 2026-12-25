import type { AppWritable } from '../app-writable-check.ts';

// agent_update (FOR UPDATE): USING tenant_id = br_tenant() AND ((kind <> 'team' AND owner_id = br_user()) OR
// (kind = 'team' AND br_is_admin())), WITH CHECK tenant_id = br_tenant(). owner_id, kind and tenant_id have no UPDATE
// grant, so a person changes only their own agents and core members only company agents, and neither moves a row.
const update = 'policy agent_update (USING tenant_id = br_tenant() AND ((kind <> team AND owner_id = br_user()) OR (kind = ' +
  'team AND br_is_admin())), WITH CHECK tenant_id = br_tenant()); owner_id, kind and tenant_id have no UPDATE grant, so ' +
  'a person edits only their own agents, a core member only company agents, and no row changes owner, kind or company';
// The position columns: CHECKs agents_position_team and agents_channel_scope_team keep them NULL on anything but a
// company agent, the scope is a channel of the same company (agents_channel_scope_fkey) and only the workspace admin
// sets core (trigger agents_core_by_admin, 049).
const position = update + '; CHECKs agents_position_team and agents_channel_scope_team keep position_tier and ' +
  'channel_scope_id NULL except on company agents, agents_channel_scope_fkey keeps the scope a channel of the same ' +
  'company, and trigger agents_core_by_admin lets only the workspace admin set core. trigger ' +
  'agents_two_person (080) refuses a promotion, a first position above what the S4 flags map to, or a wider scope ' +
  'unless the sole core member or a second core member\'s confirmation in the same transaction stands behind it ' +
  '(members.ts:277, :289)';
const sync = 'br_authz_agent builds the snapshot authz-sync pushes to OpenFGA (who may ask or assign the agent); the ' +
  'pushed value is exactly what a permitted editor chose (policy agent_update), so the definer adds no right';

// br_a2a_target returns an asked Agent's id, kind, owner, scope channel, accept_agent_questions and name to
// the Agent-to-Agent dispatch, because agent_read hides other people's personal Agents. Every value is one
// the Agent's own owner (or core, for a company agent) set through agent_update; the dispatch re-checks the asker's
// right to use the Agent separately (not_usable), so the definer adds no right.
// The two functions that make a grant for the whole conversation read agents only for kind and owner_id, through plain
// helper br_own_agent (205): the person's own 幕僚 or personal Agent, else the grant is refused.
const ownAgentOnly = 'reads agents only for a.kind and a.owner_id through plain helper br_own_agent (205: a grant for the ' +
  'whole conversation only with the person\'s own staff or personal Agent), neither of which the app role can change';

const a2aTarget = 'returned to the Agent-to-Agent dispatch for an asked Agent (agent_read hides other ' +
  'people\'s personal Agents); the value is the owner\'s own choice through agent_update, and the dispatch checks the ' +
  'asker may use the Agent separately';

export default [
  {
    table: 'agents', columns: ['accept_agent_questions'],
    readBy: {
      br_a2a_recheck: 'through br_a2a_w1, (a) of W-1 at the reply\'s claim; set by the Agent\'s owner, and false ' +
        'only refuses (not_accepting)',
      br_a2a_target: a2aTarget + '; false only refuses questions (not_accepting), so a wrong value never opens access',
      br_post_agent_message: 'through br_a2a_w1, (a) of W-1: whether another person\'s personal Agent takes the ' +
        'question; the owner\'s own setting through agent_update, and only asked after (b) and (c) hold (N-3)',
    },
    why: update + '; default true; grant in migration 119',
  },
  {
    table: 'agents', columns: ['channel_scope_id'],
    readBy: {
      br_a2a_target: a2aTarget + '; the dispatch keeps a company agent to its scope channel',
      br_authz_agent: sync + '; a scope must be a channel of the same company (agents_channel_scope_fkey)',
      br_authz_unsynced_agents: 'answers, of the agent ids it is given (at most 1000) and only inside the caller\'s company, ' +
        'which team agents still wait for an unpushed authz change (their scope channel among them), so the request ' +
        'answers 503 for those; a changed scope only changes which channel\'s pending push re-queues the agent',
      br_tier_change_agent: 'returned to the tier-change sweep, which voids an open scope change whose starting scope ' +
        'no longer matches (members.ts unusable); every member already reads company agents (policy agent_read)',
      br_agent_may_approve: 'through plain helper br_agent_approver_ok, answers only whether the caller may approve ' +
        'a high-risk action of this agent: a company agent with a scope approves only through members of that channel; ' +
        'the scope must be a channel of the same company (agents_channel_scope_fkey), and a wrong one only narrows',
      br_approval_approver_may: 'the same helper for whoever approved the caller\'s own card (approval_read rule), ' +
        'to know whether they still may; it returns only yes or no, and a changed scope only narrows who may',
    },
    why: position,
  },
  {
    table: 'agents', columns: ['guest_ask'],
    readBy: { br_authz_agent: sync + '; only core members can change it on company agents' },
    why: update,
  },
  {
    table: 'agents', columns: ['name'],
    readBy: {
      br_post_agent_ask: 'only the word name in a comment (the answer never holds one); from agents it ' +
        'reads kind and owner_id',
      br_a2a_target: a2aTarget + '; display only (the asked Agent\'s name on the message)',
      br_make_computer_use_grant: 'only names the App\'s name on the card (computer_use->app->>name), never agents.name; ' +
        ownAgentOnly,
      br_takeover_begin: 'joins agents only for a.kind of the pressed task\'s Agent (a.id = t.agent_id); the names it ' +
        'reads are "user".name through br_task_status_text (u.name, b.name), never agents.name',
      br_tier_change_agent: 'returns a company agent\'s name to show on an open tier change; display only, and every ' +
        'member already reads company agents (policy agent_read)',
    },
    why: update + '; CHECK keeps the name 1 to 60 characters',
  },
  {
    table: 'agents', columns: ['open_to_outer'],
    readBy: { br_authz_agent: sync + '; only core members can change it on company agents' },
    why: update + '; trigger agents_two_person (080) refuses turning it off on a company agent with no ' +
      'position, since D1 maps it to the first position (agents.ts PATCH answers 400 first)',
  },
  {
    table: 'agents', columns: ['position_tier'],
    readBy: {
      br_dispatch_reclaimable: 'for a company Agent that executes a card, a position below the card or work ' +
        'item level lets the card\'s asker (only them) take the card back to returned. Only core members change a company ' +
        'Agent\'s position (members.ts, migration 080 agents_two_person), and a lower one only narrows what the Agent reads ' +
        'and takes this card away from it; it never widens what anyone reads',
      br_agent_core_by_admin: 'trigger agents_core_by_admin (BEFORE INSERT OR UPDATE OF position_tier, NEW = core): ' +
        'reads OLD.position_tier to refuse a new core position unless the caller is the workspace admin. OLD is the ' +
        'stored row; this is the guard, not a reader that trusts the value',
      br_agent_positions: 'returns the positions of the company agents on a task chain, so a task is limited to ' +
        'min(asker, every agent); a lower position only narrows, a higher one needs a core member and core the ' +
        'workspace admin (trigger agents_core_by_admin)',
      br_authz_agent: sync + '; core only through the workspace admin (trigger agents_core_by_admin)',
      br_tier_change_agent: 'returned to the tier-change sweep, which voids an open promotion whose starting position ' +
        'no longer matches (members.ts unusable); every member already reads company agents (policy agent_read)',
      br_agent_may_approve: 'through plain helper br_agent_approver_ok, compares the caller\'s tier with a company ' +
        'agent\'s position (and any agent needs at least inner); it only answers yes or no about the caller, and a ' +
        'position changes only by a core member ' +
        '(core by the workspace admin, trigger agents_core_by_admin)',
      br_approval_approver_may: 'the same comparison for whoever approved the caller\'s own card (approval_read ' +
        'rule); it returns only yes or no, and a higher position only narrows who may approve',
    },
    why: position,
  },
  {
    table: 'agents', columns: ['status'],
    readBy: {
      br_post_agent_ask: 'only names agent_tasks.status and work_items.status, never this column',
      br_release_agent_ask: 'only names decision_cards.status and agent_tasks.status, never this ' +
        'column',
      br_stop_mine: 'only names agent_tasks.status; agents is a word in its comment and the table br_owns_agent ' +
        'reads owner_id from; never reads agents.status',
      br_post_agent_message: 'only calls br_refresh_agent_status for each asked Agent that got a reply task and ' +
        'reads agent_tasks.status of the asking task; never reads this column',
      br_count_agent_mentions: 'only names agent_tasks.status (k.status), not this column',
      br_create_change_draft: 'only names staff_change_drafts.status (d.status = open); from agents it reads kind and ' +
        'owner_id, not this column',
      br_make_computer_use_grant: 'only names approvals.status (p.status = approved), never agents.status; ' + ownAgentOnly,
      br_make_mcp_grant: 'only names approvals.status (p.status = approved), never agents.status; ' + ownAgentOnly,
      br_dispatch_party: 'only names dispatch_cards.status (needs_confirm, stopped) and agents a.id and ' +
        'a.owner_id; never reads agents.status',
      br_dispatch_reclaimable: 'only names dispatch_cards.status (c.status IN pending, in_progress, ' +
        'transfer_pending) and agents a.kind, a.position_tier, a.owner_id; never reads agents.status',
      br_notify: 'through plain helper br_dispatch_party_of, the same words as br_dispatch_party; never reads ' +
        'agents.status',
      br_notify_system: 'through plain helper br_dispatch_party_of, the same words as br_dispatch_party; never ' +
        'reads agents.status',
      br_dispatch_auto_accepted_people: 'through plain helper br_dispatch_party_of, and dispatch_cards.status; ' +
        'never reads agents.status',
      br_refresh_agent_status: 'writes status (busy, waiting or idle) from the agent\'s open agent_tasks rows for the ' +
        'current company and any signed-in caller (not only the owner); it reads agent_tasks.status, not this column, so ' +
        'a value the owner set is overwritten at the next refresh, and no access check reads agents.status',
      br_remove_member_rows: 'only names invitation.status (cancels the leaving person\'s pending invitations), not ' +
        'this column',
      br_takeover_begin: 'only names agent_tasks.status, approvals.status and the like; from agents it reads kind ' +
        '(only company Agents are taken over), not this column',
      br_tier_change_agent: 'only names core_tier_changes.status (c.status), not this column',
    },
    why: update + '; CHECK keeps status one of idle, busy, waiting, stopped',
  },
  {
    table: 'agents', columns: ['title'],
    readBy: {
      br_post_agent_message: 'writes a fixed title in the reply handoff JSON; never reads agents.title',
    },
    why: update,
  },
  {
    table: 'agents', columns: ['updated_at'],
    readBy: {
      br_post_agent_ask: 'through plain helper br_agent_ask_item, work_items.updated_at only, never ' +
        'this column',
      br_stop_mine: 'only writes agent_tasks.updated_at and agent_message_targets.updated_at; never reads ' +
        'agents.updated_at',
      br_org_unit_agent_gone: 'trigger agents_org_unit_gone (AFTER DELETE OR UPDATE OF kind): only names ' +
        'authz_sync.updated_at (SET updated_at = now()); it never reads agents.updated_at',
      br_takeover_begin: 'only writes agent_tasks.updated_at = now() on the tasks it stops; never reads ' +
        'agents.updated_at',
    },
    why: update + '; no definer decides anything on it',
  },
  {
    table: 'agents', columns: ['scope'],
    readBy: {
      br_make_computer_use_grant: 'only names approvals.scope (p.scope = conversation_app), never agents.scope; ' +
        ownAgentOnly,
      br_make_mcp_grant: 'only names approvals.scope (p.scope = conversation_tool), never agents.scope; ' + ownAgentOnly,
    },
    why: update + '; no definer decides anything on it',
  },
  {
    table: 'agents', columns: ['avatar', 'capability', 'fallback_models', 'model', 'reasoning_effort',
      'system_prompt'], readBy: {},
    why: update + '; no definer mentions these columns (cross-check above)',
  },
] satisfies AppWritable[];
