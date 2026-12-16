REVOKE UPDATE ON schedules FROM brain_ripple_app;
GRANT UPDATE (title, instructions, trigger, completion, action_level, data_level, enabled, disabled_reason,
  completed_at, run_count, consecutive_failures, webhook_token_hash, event_cursor, condition_met,
  condition_checked_at, updated_at) ON schedules TO brain_ripple_app;

REVOKE UPDATE ON schedule_runs FROM brain_ripple_app;
GRANT UPDATE (status, finished_at, folded, digested, notified, needs_person_notified) ON schedule_runs
  TO brain_ripple_app;

CREATE POLICY schedule_insert_owner ON schedules AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR owner_id = br_user()));

CREATE POLICY schedule_run_insert_task ON schedule_runs AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR task_id IS NULL OR EXISTS (SELECT FROM agent_tasks t
    WHERE t.tenant_id = schedule_runs.tenant_id AND t.id = schedule_runs.task_id
      AND t.origin = 'schedule' AND t.origin_user_id = schedule_runs.executor_id)));
