import type { AppWritable } from '../app-writable-check.ts';

// policy unit_update (FOR UPDATE, USING and WITH CHECK tenant_id = br_tenant() AND br_unit_manager(tenant_id, id)): only core,
// the unit's lead or a project's overseer change a unit, and it stays in its company; kind, created_by, data_level and the
// ids have no UPDATE grant of their own beyond what is listed. Trigger org_units_guard: only core or a project's overseer
// archives or restores, a kind never changes, the data level never goes down.
const manager = 'policy unit_update (USING and WITH CHECK tenant_id = br_tenant() AND br_unit_manager(tenant_id, id)): only ' +
  'core, the unit\'s lead or a project\'s overseer change it, and it stays in its company; trigger org_units_guard';

const channelWhy = 'policy unit_channel_change (USING and WITH CHECK a unit channel and the caller manages its unit) and the ' +
  'ordinary channel_owner_update; trigger channels_unit_guard refuses a rename or archive of a unit channel that does not ' +
  'come from its unit (org_units_cascade sets both)';
const unitOpen = {
  br_org_unit_member_guard: 'trigger org_unit_members_guard: refuses a new member of an archived unit; it reads the stored ' +
    'row, and only core or the project overseer archives or restores (trigger org_units_guard)',
  br_shares_unit: 'an archived unit shares nothing; the same archive rule applies, so a lead cannot restore it',
  br_unit_open: 'policy helper: a unit takes new members only while it is not archived; archive and restore are for core ' +
    'and the project overseer (trigger org_units_guard)',
};

export default [
  {
    table: 'channels', columns: ['archived'],
    readBy: {
      br_kb_setup_preview_people: 'part of one hash of who a waiting folder would open to, so archiving or restoring the ' +
        'channel only makes a core member preview again; who reads is decided elsewhere',
      br_kb_can_share_to: 'no share into an archived channel (it only narrows: the tier, member and level rules ' +
        'still apply, so restoring a channel gives its members back only what they had before)',
      br_kb_channel_takes: 'no document moves into the folder of an archived channel (it only narrows: br_kb_can_add, ' +
        'the channel\'s level and the space\'s ceiling still apply, so restoring a channel only lifts this one refusal)',
      br_kb_resolve_share: 'resolves a "#name" share entry only to a channel that is NOT c.archived; the caller of the ' +
        'share is core (kb sync), and an owner archiving a channel only removes it from matching',
      br_kb_share_to_company: 'only locks the channel row (FOR SHARE); the archived it reads is ' +
        'kb_docs.archived of the copy. Whether the channel is archived is decided by br_kb_can_share_to, listed here',
      br_post_agent_held: 'writes the fixed sentence only while the channel is not archived; it only narrows: the task, ' +
        'its pending confirm card and the guest check still decide',
      br_post_agent_message: 'refuses a message in an archived channel before anything is counted; it only narrows: a ' +
        'restored channel is held to the same guest, switch, Agent and limit checks',
      br_post_agent_reply: 'refuses a reply in an archived channel before anything is counted; it only narrows: in a ' +
        'restored channel the question, the guest, Agent and limit checks still decide',
      br_post_agent_ask: 'refuses a fixed question in an archived channel before anything is counted; it only narrows: ' +
        'br_post_agent_message and the work item checks still decide in a restored channel',
      br_release_agent_ask: 'puts no approved question in an archived channel; it only narrows: the owner, the levels and ' +
        'br_post_agent_message still decide',
      br_release_agent_held: 'puts no approved text in an archived channel; it only narrows: the owner, the held ' +
        'message and the checks of the claim still decide',
      br_change_draft_channel_ok: 'no change is prepared for an archived channel; restoring one only lets its own owner ' +
        'prepare something they could already do themselves',
      br_change_draft_facts: 'part of one hash of what a prepared change rests on, so archiving or restoring the channel ' +
        'only ends the draft; it never lets one through',
    },
    why: channelWhy,
  },
  {
    table: 'channels', columns: ['name'],
    readBy: {
      br_post_agent_ask: 'only the word name in a comment (the answer never holds one), never this ' +
        'column',
      br_admin_channel_rows_above_tier: 'shows the name to the workspace admin only when they read the channel ' +
        '(br_can_read_channel), else null; a label in a list, nothing is decided by it',
      br_admin_resolve_channel_row: 'returns the name as notice_name, which the API puts only in the notice to ' +
        'the channel\'s other owners, who read it, and never returns to the admin; nothing is decided by it',
      br_kb_resolve_share: 'matches a "#name" share entry by lower(c.name), only when exactly one channel has it; the ' +
        'caller of the share is core (kb sync). Unit channels share their unit name: a department name is unique in the ' +
        'company, a project name is not (then the entry matches nothing)',
      br_takeover_begin: 'locks the channel by tenant and id. The name referenced by br_task_status_text is the ' +
        'requester\'s name from the user table, used in the stopped sub-task\'s status line.',
      br_takeover_notice: 'uses c.name in the takeover notice sent to the original asker. The channel is joined by ' +
        'tenant and id from the task handoff; a rename changes the display text, while the task and recipient are ' +
        'selected independently of the name',
      br_kb_share_to_company: 'does not read channels.name; the word is in a comment and an error message about the ' +
        'copy\'s file name',
      br_tier_lowered_channels: 'returns c.name of the channels a person leaves when their tier is lowered, for ' +
        'the notice to them and the owners; the name decides nothing',
    },
    why: channelWhy,
  },
  {
    table: 'org_units', columns: ['archived'],
    readBy: unitOpen,
    why: manager + '; trigger org_units_guard: only core or the project overseer archives or restores; archiving stops ' +
      'new members (br_org_unit_member_guard) and archives the channel through org_units_cascade',
  },
  {
    table: 'org_units', columns: ['description', 'due_on', 'name', 'updated_at'], readBy: {},
    why: manager + '; CHECK (kind = \'project\' OR due_on IS NULL) keeps a due date to projects; trigger org_units_cascade ' +
      'carries a new name to the unit channel; no definer trusts these columns (cross-check above)',
  },
] satisfies AppWritable[];
