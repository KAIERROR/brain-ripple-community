import type { AppWritable } from '../app-writable-check.ts';

const graph = 'policy work_graph_update (107: USING and WITH CHECK tenant_id = br_tenant() AND the row is readable by ' +
  'the signed-in person: tier ceiling or 本人, AND br_read_rank() >= 3: core and inner only, app.ts PATCH answers outer ' +
  'and guest 403, every change audited); column grant (107) only these columns, so data_level, owner_id, ' +
  'waiting_on_user_id and work_item_id cannot be moved to widen who reads';

const stamped = '(093): only writes it (updated_at = now()) on the copies whose text it replaces; never reads it';

export default [
  {
    table: 'work_items', columns: ['status'],
    readBy: {
      br_link_agent_message: 'through plain helper br_agent_ask_item, only returned, not used: the ' +
        'link holds the item\'s id and nothing of its status',
      br_post_agent_ask: 'the answer says it in a fixed word (br_agent_ask_answer); a reader changing ' +
        'it through the status route is the fact being told, and an unknown one is refused',
      br_release_agent_ask: 'only names decision_cards.status and agent_tasks.status; from work_items ' +
        'it reads data_level (no UPDATE grant), never work_items.status',
      br_space_all_done: 'reads whether every work item of a space is done or cancelled, for a schedule condition as its ' +
        'owner (schedules.ts conditionHolds). A reader changing an item\'s status through the status route is the ' +
        'condition the schedule waits for; an item the owner cannot read counts as not done whatever its status',
      br_dispatch_party: 'only names dispatch_cards.status (c.status <> needs_confirm); from work_items it ' +
        'reads data_level (br_dispatch_tier_reads), which the app cannot write, never work_items.status',
      br_dispatch_archive: 'only names dispatch_cards.status (c.status = done); from work_items it reads ' +
        'space_id for the result and the rollup, never work_items.status',
      br_dispatch_reclaimable: 'only names dispatch_cards.status (pending, in_progress, transfer_pending); from ' +
        'work_items it reads data_level (itself and through br_dispatch_tier_reads), never work_items.status',
      br_notify: 'through br_dispatch_party_of, the same words as br_dispatch_party: dispatch_cards.status, ' +
        'never work_items.status',
      br_notify_system: 'through br_dispatch_party_of, the same words as br_dispatch_party: ' +
        'dispatch_cards.status, never work_items.status',
      br_dispatch_overdue: 'only names dispatch_cards.status (the open statuses); from work_items it reads ' +
        'data_level (br_dispatch_tier_reads), which the app cannot write, never work_items.status',
      br_dispatch_auto_accepted_people: 'only names dispatch_cards.status (done); from work_items only data_level ' +
        '(br_dispatch_party_of), never work_items.status',
      br_remove_task_output: 'only names agent_tasks.status and staff_plans.status; of work_items it only reads and replaces ' +
        'the title of a card that the removed task sent out (br_clear_task_copies, 169)',
    },
    why: graph,
  },
  {
    table: 'work_items', columns: ['updated_at'],
    readBy: {
      br_remove_message_promotions: stamped,
      br_remove_task_output: 'only names dispatch_rollups.updated_at (through br_find_task_copies, 169), not this column',
      br_link_agent_message: 'through plain helper br_agent_ask_item, only returned, not used: the ' +
        'link holds the item\'s id only',
      br_post_agent_ask: 'the answer gives it as the time of the facts (最後更新, as_of); nothing is ' +
        'decided on it',
    },
    why: graph,
  },
  { table: 'decisions', columns: ['updated_at'], readBy: { br_remove_message_promotions: stamped }, why: graph },
  {
    table: 'waits', columns: ['status'],
    readBy: {
      br_post_agent_message: 'only has the word waits in a comment (a later archive waits for the lock) and reads ' +
        'agent_tasks.status; never the table waits',
    },
    why: graph,
  },
  { table: 'decisions', columns: ['decided_at', 'status', 'superseded_by'], readBy: {}, why: graph },
  { table: 'goals', columns: ['status', 'updated_at'], readBy: {}, why: graph },
  {
    table: 'run_records', columns: ['status', 'updated_at'], readBy: {},
    why: graph + '; run records are inserted by the orchestrator (orchestration.ts finish), not updated',
  },
  { table: 'spaces', columns: ['status', 'updated_at'], readBy: {}, why: graph },
  { table: 'waits', columns: ['updated_at'], readBy: {}, why: graph },
  {
    table: 'work_items', columns: ['claim_source', 'claimed_agent_id', 'claimed_at', 'claimed_by_user_id'],
    readBy: {},
    why: graph + '; the claim columns are also guarded by trigger br_work_item_claim_guard (083, not a definer): claim ' +
      'only from unclaimed, stamped with br_user() and the server clock, release only by the claimer or the owner',
  },
  {
    table: 'd1_review', columns: ['agent_id', 'batch_id', 'created_at', 'decided_at', 'decided_by', 'group_key', 'id', 'kind',
      'level', 'old_level', 'remedy', 'rule', 'status', 'subject', 'subject_id', 'tenant_id', 'tier'], readBy: {},
    why: 'policy d1_review_core: USING and WITH CHECK tenant_id = br_tenant() AND (br_user() IS NULL OR br_is_admin()), so ' +
      'only a core member or the system job changes the review list; no definer mentions these columns (cross-check ' +
      'above); the API writes status, decided_at, decided_by, remedy, batch_id (agents.ts:804)',
  },
  {
    table: 'skills', columns: ['body', 'description', 'name', 'updated_at', 'version'], readBy: {},
    why: 'policy skill_owner: USING and WITH CHECK tenant_id = br_tenant() AND br_user() IS NOT NULL AND owner_id = ' +
      'br_user(), so only the owner edits a skill; column grant (024); no definer mentions these columns (cross-check above)',
  },
] satisfies AppWritable[];
