-- Keep the channel-visible status separate from work details that require Agent access.
CREATE TABLE agent_summary_details (
  tenant_id text NOT NULL,
  message_id text NOT NULL,
  agent_id text NOT NULL,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  PRIMARY KEY (tenant_id, message_id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages(tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id)
);

-- Existing internal messages have no separately stored status. Preserve their rich view for eligible
-- readers, and fall back to a fixed neutral status for everyone else.
INSERT INTO agent_summary_details (tenant_id, message_id, agent_id, body)
  SELECT tenant_id, id, via_agent_id, body FROM messages WHERE kind = 'agent_summary' AND via_agent_id IS NOT NULL;
UPDATE messages SET body = '幕僚工作狀態已更新。', via_agent_id = NULL
  WHERE kind = 'agent_summary' AND (via_agent_id IS NOT NULL OR edited_at IS NOT NULL);

ALTER TABLE agent_summary_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_summary_details FORCE ROW LEVEL SECURITY;
REVOKE ALL ON agent_summary_details FROM PUBLIC;
GRANT SELECT, INSERT ON agent_summary_details TO brain_ripple_app;

CREATE POLICY agent_summary_detail_read ON agent_summary_details FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (
    SELECT FROM messages m WHERE m.tenant_id = agent_summary_details.tenant_id AND m.id = message_id
  ));
CREATE POLICY agent_summary_detail_post ON agent_summary_details FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND EXISTS (
    SELECT FROM messages m WHERE m.tenant_id = agent_summary_details.tenant_id AND m.id = message_id
      AND m.kind = 'agent_summary' AND m.author_id = br_user()
  ));

ALTER POLICY message_edit ON messages
  USING (tenant_id = br_tenant() AND kind = 'user' AND author_id = br_user() AND br_can_read_channel(tenant_id, channel_id))
  WITH CHECK (tenant_id = br_tenant() AND kind = 'user' AND author_id = br_user());

-- Older edits may have recorded the pre-migration rich body.
ALTER POLICY edit_read ON message_edits
  USING (tenant_id = br_tenant() AND EXISTS (
    SELECT FROM messages m WHERE m.tenant_id = message_edits.tenant_id AND m.id = message_edits.message_id AND m.kind = 'user'
  ));
ALTER POLICY knowledge_read ON message_edits
  USING (tenant_id = br_tenant() AND EXISTS (
    SELECT FROM messages m WHERE m.tenant_id = message_edits.tenant_id AND m.id = message_edits.message_id AND m.kind = 'user'
  ));

-- Lock and stop the same set of open tasks. The API separately stops the pending cards in this transaction
-- and receives the identifiers of rows that actually changed.
CREATE OR REPLACE FUNCTION br_stop_tenant() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'tenant admin required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'running', 'awaiting_approval') ORDER BY t.id FOR UPDATE
    )
    UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL
      FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;

-- The API already locks the affected tasks. Tenant scope also clears stale pending cards on terminal tasks.
-- A task owner can stop its pending card without gaining read access to the card's contents.
CREATE FUNCTION br_stop_approvals(p_task_ids text[], p_tenant_scope boolean)
RETURNS TABLE (approval_id text, origin_user_id text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    UPDATE approvals p SET status = 'stopped', decided_by = br_user(), decided_at = now()
      WHERE p.tenant_id = br_tenant() AND p.status = 'pending' AND EXISTS (
        SELECT FROM agent_tasks t WHERE t.tenant_id = p.tenant_id AND t.id = p.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
          AND ((p_tenant_scope AND br_is_admin()) OR
            (NOT p_tenant_scope AND p.task_id = ANY(p_task_ids)
              AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))))
      )
      RETURNING p.id, p.origin_user_id
  $$;
REVOKE ALL ON FUNCTION br_stop_approvals(text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stop_approvals(text[], boolean) TO brain_ripple_app;
