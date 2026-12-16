
ALTER POLICY handoff_read ON handoffs USING (tenant_id = br_tenant() AND origin_user_id = br_user());
ALTER POLICY task_read ON agent_tasks USING (tenant_id = br_tenant() AND origin_user_id = br_user());
ALTER POLICY task_update ON agent_tasks
  USING (tenant_id = br_tenant() AND origin_user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());
ALTER POLICY task_event_read ON task_events USING (tenant_id = br_tenant()
  AND EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = task_events.tenant_id AND t.id = task_events.task_id
    AND t.origin_user_id = br_user()));

-- Emergency stop, scope mine: open tasks I asked for and open tasks of agents I own. Same shape as
-- br_stop_tenant; the API audits each row and notifies the asker.
CREATE FUNCTION br_stop_mine() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL THEN RAISE EXCEPTION 'session required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'running', 'awaiting_approval')
        AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))
        ORDER BY t.id FOR UPDATE
    )
    UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL
      FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;
REVOKE ALL ON FUNCTION br_stop_mine() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stop_mine() TO brain_ripple_app;

CREATE FUNCTION br_approval_data_level(p_tenant text, p_task text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT t.data_level FROM agent_tasks t WHERE p_tenant = br_tenant() AND br_user() IS NOT NULL
          AND t.tenant_id = p_tenant AND t.id = p_task AND EXISTS (SELECT FROM approvals p
            WHERE p.tenant_id = t.tenant_id AND p.task_id = t.id AND (p.origin_user_id = br_user()
              OR COALESCE(NULLIF(current_setting('app.approvable_agents', true), ''), '[]')::jsonb ? p.agent_id)) $$;
REVOKE ALL ON FUNCTION br_approval_data_level(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_approval_data_level(text, text) TO brain_ripple_app;
