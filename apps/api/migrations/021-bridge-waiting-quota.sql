ALTER TABLE agent_tasks ADD COLUMN retry_at timestamptz;
GRANT UPDATE (retry_at) ON agent_tasks TO brain_ripple_app;
ALTER TABLE agent_tasks DROP CONSTRAINT agent_tasks_status_check;
ALTER TABLE agent_tasks ADD CONSTRAINT agent_tasks_status_check CHECK (
  status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'blocked_policy',
    'succeeded', 'failed', 'cancelled', 'stopped'));
ALTER TABLE task_events DROP CONSTRAINT task_events_type_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_type_check
  CHECK (type IN ('text', 'step', 'usage', 'action_request', 'handoff_request', 'engine_changed'));
CREATE INDEX agent_tasks_quota ON agent_tasks (tenant_id, origin_user_id, retry_at)
  WHERE status = 'waiting_quota';

CREATE OR REPLACE FUNCTION br_stop_mine() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL THEN RAISE EXCEPTION 'session required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval')
        AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))
        ORDER BY t.id FOR UPDATE
    )
    UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
      FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;
CREATE OR REPLACE FUNCTION br_stop_tenant() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'tenant admin required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval') ORDER BY t.id FOR UPDATE
    )
    UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
      FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;

CREATE OR REPLACE FUNCTION br_refresh_agent_status(p_agent text) RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE agents a SET status = CASE WHEN EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = a.tenant_id
          AND t.agent_id = a.id AND t.status IN ('queued', 'running', 'awaiting_approval')) THEN 'busy'
          WHEN EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = a.tenant_id
          AND t.agent_id = a.id AND t.status IN ('waiting_bridge', 'waiting_quota')) THEN 'waiting' ELSE 'idle' END
        WHERE a.tenant_id = br_tenant() AND a.id = p_agent AND br_user() IS NOT NULL
        RETURNING a.status $$;

