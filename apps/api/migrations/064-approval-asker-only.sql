DROP POLICY approval_read ON approvals;
CREATE POLICY approval_read ON approvals FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND origin_user_id = br_user());

DROP POLICY approval_update ON approvals;
CREATE POLICY approval_update ON approvals FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND origin_user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());

CREATE OR REPLACE FUNCTION br_approval_data_level(p_tenant text, p_task text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT t.data_level FROM agent_tasks t WHERE p_tenant = br_tenant() AND br_user() IS NOT NULL
          AND t.tenant_id = p_tenant AND t.id = p_task AND EXISTS (SELECT FROM approvals p
            WHERE p.tenant_id = t.tenant_id AND p.task_id = t.id AND p.origin_user_id = br_user()) $$;
