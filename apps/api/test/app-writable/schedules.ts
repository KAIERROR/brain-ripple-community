import type { AppWritable } from '../app-writable-check.ts';

const schedule = 'policy schedule_access (FOR ALL, USING and WITH CHECK tenant_id = br_tenant() AND (br_user() IS NULL ' +
  'OR owner_id = br_user() OR (company AND br_is_admin()))): only the owner, or a core member for a company schedule, ' +
  'changes a row, and it stays in its company; each firing re-checks the owner\'s access to the agent (schedules.ts dispatch)';
// The webhook lookup: the token hash is the secret and the lookup runs before any tenant is known (schedules.ts
// matchWebhook). Changing these columns only changes which of the caller's own schedules a token fires.
const webhook = 'br_schedule_by_webhook finds the schedule a webhook call fires (id, token hash, enabled, not completed, ' +
  'trigger kind webhook) before any tenant is known; only the owner (or a core member for a company schedule) can change ' +
  'these columns of a row, so the most they do is make their own schedule fire or stop firing, which they can already do ' +
  'through the API (schedules.ts:329, :408); the firing runs as the owner and re-checks access (dispatch)';
// 「停止」 (POST /stop): a core member pauses schedules that may be someone else's, through these two definers only.
const stop = 'br_stop_schedules (EXECUTE for the app role) refuses anyone but a signed-in core member, then picks this ' +
  'company\'s enabled, not completed schedules (all of them, or the caller\'s own and their agents\') and locks them';
const stopApply = 'br_stop_schedules_apply (no EXECUTE for the app role; called only by br_stop_schedules) turns the ' +
  'picked schedules of this company off with disabled_reason emergency_stop; it clears the person for its own body ' +
  'only, so 111 treats it as the system, and only the owner turns the schedule back on (111 and the API)';
// What a round of event triggers reads for one schedule.
const events = 'br_audit_schedule_events (EXECUTE for the app role) refuses a signed-in person and reads one schedule of ' +
  'this company (br_tenant()) by its id. It gives numbers, object ids and the state a record changed to, no text, and ' +
  'writes nothing; the firing runs as the owner and re-checks access (dispatch)';
const run = 'policy schedule_run_access (FOR ALL, USING and WITH CHECK tenant_id = br_tenant() AND EXISTS a schedules ' +
  'row of the same company with this schedule_id, itself filtered by schedule_access): only who may change the schedule ' +
  'changes its runs; no definer mentions these columns (cross-check above). task_id is set only at insert, where ' +
  'policy schedule_run_insert_task (RESTRICTIVE FOR INSERT) keeps it to a task a schedule started for the run\'s executor';

export default [
  {
    table: 'schedules', columns: ['completed_at'],
    readBy: {
      br_schedule_by_webhook: webhook + '. completed_at IS NULL is required: setting it stops the webhook',
      br_stop_schedules: stop + '. A completed schedule is left alone',
      br_stop_schedules_apply: stopApply + '. completed_at IS NULL is required again, so a completed schedule keeps its reason',
      br_audit_schedule_events: events + '. A completed schedule gets no row',
    },
    why: schedule,
  },
  {
    table: 'schedules', columns: ['enabled'],
    readBy: {
      br_schedule_by_webhook: webhook + '. enabled is required: the owner turns it on and off through the API too',
      br_stop_schedules: stop + '. Only enabled ones are picked; setting enabled only changes which are paused, not who',
      br_stop_schedules_apply: stopApply + '. Writes enabled false; only an enabled row of the picked ids changes',
      br_audit_schedule_events: events + '. A schedule that is off gets no row',
    },
    why: schedule,
  },
  {
    table: 'schedules', columns: ['trigger'],
    readBy: {
      br_schedule_by_webhook: webhook + '. trigger->>kind must be webhook: the owner sets the trigger through the API',
      br_audit_schedule_events: events + '. The trigger picks one of three kinds of event and, at most, one object id',
    },
    why: schedule,
  },
  {
    table: 'schedules', columns: ['webhook_token_hash'],
    readBy: {
      br_schedule_by_webhook: webhook + '. Writing a hash of a token they chose equals minting a token (schedules.ts:408); ' +
        'CHECK keeps it 64 hex characters and the unique index schedules_webhook keeps another schedule\'s hash out',
    },
    why: schedule,
  },
  {
    table: 'schedules', columns: ['disabled_reason'],
    readBy: { br_stop_schedules_apply: stopApply + '. Only writes it (emergency_stop), never reads it' },
    why: schedule + '. (111): anyone but the owner may only set by_person while turning it off',
  },
  {
    table: 'schedules', columns: ['updated_at'],
    readBy: { br_stop_schedules_apply: stopApply + '. Only writes now(), never reads it' },
    why: schedule,
  },
  {
    table: 'schedules', columns: ['event_cursor'],
    readBy: { br_audit_schedule_events: events + '. The number the reading starts after, 1,000 events at a time' },
    why: schedule + '. (111): trigger schedule_update_guard lets only the owner (or the system) change it',
  },
  {
    table: 'schedules', columns: ['action_level', 'completion', 'condition_checked_at', 'condition_met',
      'consecutive_failures', 'data_level', 'instructions', 'run_count', 'title'], readBy: {},
    why: schedule + '; no definer mentions these columns (cross-check above). the identity columns (id, ' +
      'tenant_id, owner_id, agent_id, company, created_at) are no longer updatable, and policy schedule_insert_owner ' +
      '(RESTRICTIVE FOR INSERT) lets a signed-in person insert only a schedule they own, so a firing runs as the ' +
      'person who created the schedule. (111): trigger schedule_update_guard lets only the owner (or the ' +
      'system) change these columns; anyone else with schedule_access may only turn the schedule off (enabled false, ' +
      'disabled_reason by_person). Policy schedule_insert_company keeps company equal to the Agent being a team Agent, ' +
      'and schedule_run_insert_executor keeps a signed-in run\'s executor the schedule\'s owner',
  },
  {
    table: 'schedule_runs', columns: ['digested', 'finished_at', 'folded', 'last_folded_slot', 'needs_person_notified',
      'notified', 'status'], readBy: {},
    why: run + '; the API writes status, finished_at, folded, last_folded_slot, digested, notified, needs_person_notified ' +
      '(schedules.ts). last_folded_slot only decides whether an hourly firing is counted on its run',
  },
] satisfies AppWritable[];
