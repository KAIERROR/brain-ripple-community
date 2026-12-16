DROP FUNCTION br_stop_approvals(text[], boolean);
CREATE FUNCTION br_stop_approvals(p_task_ids text[], p_tenant_scope boolean)
RETURNS TABLE (approval_id text, origin_user_id text, from_status text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH ended AS (
      SELECT p.id, p.status FROM approvals p
      WHERE p.tenant_id = br_tenant() AND p.status IN ('pending', 'kept') AND EXISTS (
        SELECT FROM agent_tasks t WHERE t.tenant_id = p.tenant_id AND t.id = p.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
          AND ((p_tenant_scope AND br_is_admin()) OR
            (NOT p_tenant_scope AND p.task_id = ANY(p_task_ids)
              AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))))
      )
      ORDER BY p.id
      FOR UPDATE OF p
    )
    UPDATE approvals p SET status = 'stopped', decided_by = br_user(), decided_at = now()
      FROM ended WHERE p.tenant_id = br_tenant() AND p.id = ended.id
      RETURNING p.id, p.origin_user_id, ended.status
  $$;
REVOKE ALL ON FUNCTION br_stop_approvals(text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stop_approvals(text[], boolean) TO brain_ripple_app;

-- Drafts already left behind by an ended task: they end now too. No audit record (this runs as a migration); count
-- them before deploying with: select count(*) from approvals p join agent_tasks t on t.tenant_id = p.tenant_id and
-- t.id = p.task_id where p.status = 'kept' and t.status in ('blocked_policy','succeeded','failed','cancelled','stopped').
UPDATE approvals p SET status = 'stopped', decided_at = now()
  FROM agent_tasks t
  WHERE t.tenant_id = p.tenant_id AND t.id = p.task_id AND p.status = 'kept'
    AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped');
