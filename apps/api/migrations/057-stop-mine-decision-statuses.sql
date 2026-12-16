CREATE OR REPLACE FUNCTION br_stop_mine() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL THEN RAISE EXCEPTION 'session required' USING ERRCODE = '42501'; END IF;
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'core tier required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold')
        AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))
        ORDER BY t.id FOR UPDATE
    )
    UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
      FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;
