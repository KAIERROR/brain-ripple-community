
ALTER TABLE agent_summary_details ADD COLUMN task_id text;
ALTER TABLE agent_summary_details ADD CONSTRAINT agent_summary_details_task
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id);
CREATE INDEX agent_summary_details_task ON agent_summary_details (tenant_id, task_id) WHERE task_id IS NOT NULL;
-- A summary names only a task of the person posting it (channelSummary posts as the asker).
ALTER POLICY agent_summary_detail_post ON agent_summary_details
  WITH CHECK (tenant_id = br_tenant() AND EXISTS (
    SELECT FROM messages m WHERE m.tenant_id = agent_summary_details.tenant_id AND m.id = message_id
      AND m.kind = 'agent_summary' AND m.author_id = br_user()
  ) AND (task_id IS NULL OR EXISTS (
    SELECT FROM agent_tasks t WHERE t.tenant_id = agent_summary_details.tenant_id AND t.id = task_id
      AND t.origin_user_id = br_user()
  )));

ALTER TABLE agent_tasks ADD COLUMN first_claimed_at timestamptz;
CREATE FUNCTION br_task_first_claim() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'UPDATE' AND OLD.first_claimed_at IS NOT NULL THEN
      NEW.first_claimed_at := OLD.first_claimed_at;
    ELSIF NEW.first_claimed_at IS NULL AND (NEW.claimed_by_bridge IS NOT NULL
        OR NEW.status IN ('running', 'awaiting_approval', 'waiting_quota', 'awaiting_decision', 'on_hold')) THEN
      NEW.first_claimed_at := clock_timestamp();
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_tasks_first_claim BEFORE INSERT OR UPDATE ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION br_task_first_claim();
-- Existing tasks: held now, or with any runner event (only a runner writes task events), counts as claimed.
UPDATE agent_tasks t SET first_claimed_at = coalesce(t.updated_at, t.created_at)
  WHERE t.first_claimed_at IS NULL AND (t.claimed_by_bridge IS NOT NULL
    OR t.status IN ('running', 'awaiting_approval', 'waiting_quota', 'awaiting_decision', 'on_hold')
    OR EXISTS (SELECT FROM task_events e WHERE e.tenant_id = t.tenant_id AND e.task_id = t.id));

GRANT UPDATE (sole_core) ON message_removals TO brain_ripple_app;
DROP POLICY message_removal_decide ON message_removals;
CREATE POLICY message_removal_decide ON message_removals FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin() AND status = 'pending')
  WITH CHECK (tenant_id = br_tenant() AND br_is_admin() AND (decided_by = br_user() OR status = 'expired')
    AND (NOT sole_core OR (SELECT count(*) FROM br_core_tier_tenure()) = 1));

-- ---- The removal itself -----------------------------------------------------------------------------------------
-- As in 047, plus: summaries of the tasks the message started lose the title; each task reports whether it was
-- ever claimed; and older summaries without a task that may quote it are listed (ids only, nothing changed).
-- Returns { channel_id, tasks: [{ id, origin_user_id, status, sent }], summaries: n, unlinked_summary_ids: [...] }.
CREATE OR REPLACE FUNCTION br_remove_message(p_request text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_message text; v_channel text; v_label constant text := '已由管理員移除';
    v_author text; v_topic text; v_created timestamptz;
    v_task record; v_tasks jsonb := '[]'::jsonb; v_summaries integer := 0; v_count integer; v_unlinked jsonb;
  BEGIN
    SELECT r.message_id, r.channel_id INTO v_message, v_channel FROM message_removals r
      WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.status = 'removed'
        AND r.decided_by = br_user() AND r.decided_at = transaction_timestamp() AND br_is_admin();
    IF v_message IS NULL THEN
      RAISE EXCEPTION 'no removal decided in this transaction' USING ERRCODE = 'insufficient_privilege';
    END IF;
    UPDATE messages SET body = '', deleted_at = clock_timestamp(), deleted_by = 'admin'
      WHERE tenant_id = br_tenant() AND id = v_message AND deleted_at IS NULL
      RETURNING author_id, topic, created_at INTO v_author, v_topic, v_created;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'message already removed' USING ERRCODE = 'check_violation';
    END IF;
    DELETE FROM message_edits WHERE tenant_id = br_tenant() AND message_id = v_message;
    DELETE FROM message_mentions WHERE tenant_id = br_tenant() AND message_id = v_message;
    DELETE FROM agent_summary_details WHERE tenant_id = br_tenant() AND message_id = v_message;
    FOR v_task IN
      SELECT t.id, t.origin_user_id, t.status, t.first_claimed_at IS NOT NULL AS sent, h.id AS handoff_id,
          h.body->'task'->>'title' AS title
        FROM handoffs h JOIN agent_tasks t ON t.tenant_id = h.tenant_id AND t.handoff_id = h.id
        WHERE h.tenant_id = br_tenant() AND h.body->'entry'->>'kind' = 'channel'
          AND h.body->'entry'->>'message_id' = v_message
        ORDER BY t.created_at, t.id
        FOR UPDATE OF h, t
    LOOP
      UPDATE handoffs SET body = jsonb_set(jsonb_set(body, '{task,title}', to_jsonb(v_label)),
          '{task,instructions}', to_jsonb(v_label))
        WHERE tenant_id = br_tenant() AND id = v_task.handoff_id;
      IF coalesce(length(v_task.title), 0) > 0 THEN
        UPDATE staff_messages SET body = replace(body, v_task.title, v_label)
          WHERE tenant_id = br_tenant() AND task_id = v_task.id AND role = 'staff' AND strpos(body, v_task.title) > 0;
        UPDATE agent_summary_details SET body = replace(body, v_task.title, v_label)
          WHERE tenant_id = br_tenant() AND task_id = v_task.id AND strpos(body, v_task.title) > 0;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        v_summaries := v_summaries + v_count;
      END IF;
      v_tasks := v_tasks || jsonb_build_object('id', v_task.id, 'origin_user_id', v_task.origin_user_id,
        'status', v_task.status, 'sent', v_task.sent);
    END LOOP;
    SELECT coalesce(jsonb_agg(m.id ORDER BY m.seq), '[]'::jsonb) INTO v_unlinked
      FROM messages m JOIN agent_summary_details d ON d.tenant_id = m.tenant_id AND d.message_id = m.id
      WHERE m.tenant_id = br_tenant() AND m.channel_id = v_channel AND m.topic = v_topic AND m.author_id = v_author
        AND m.kind = 'agent_summary' AND m.deleted_at IS NULL AND m.created_at >= v_created AND d.task_id IS NULL;
    RETURN jsonb_build_object('channel_id', v_channel, 'tasks', v_tasks, 'summaries', v_summaries,
      'unlinked_summary_ids', v_unlinked);
  END $$;
REVOKE ALL ON FUNCTION br_remove_message(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_remove_message(text) TO brain_ripple_app;
