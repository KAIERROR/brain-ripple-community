-- The task statuses a tenant-wide emergency stop ends, in one place: br_stop_tenant stops exactly the tasks that
-- br_count_open_tasks counts.
CREATE FUNCTION br_open_task_statuses() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT ARRAY['queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold'] $$;
REVOKE ALL ON FUNCTION br_open_task_statuses() FROM PUBLIC;

-- As in 034, with the statuses from above.
CREATE OR REPLACE FUNCTION br_stop_tenant() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'tenant admin required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status = ANY (br_open_task_statuses())
        ORDER BY t.id FOR UPDATE
    )
    UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
      FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;

-- Row security hides other people's tasks from the core tier too, so this answers with one number: no ids, people,
-- agents or statuses.
CREATE FUNCTION br_count_open_tasks() RETURNS int
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'core tier required' USING ERRCODE = '42501'; END IF;
    RETURN (SELECT count(*) FROM agent_tasks t WHERE t.tenant_id = br_tenant() AND t.status = ANY (br_open_task_statuses()));
  END $$;
REVOKE ALL ON FUNCTION br_count_open_tasks() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_count_open_tasks() TO brain_ripple_app;
