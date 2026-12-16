
ALTER TABLE messages
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by text CHECK (deleted_by IN ('author', 'admin')),
  DROP CONSTRAINT messages_body_check,
  ADD CONSTRAINT messages_body_length CHECK (length(body) <= 10000),
  -- A live message has text (1 to 10000 characters); a tombstone has none.
  ADD CONSTRAINT messages_tombstone CHECK ((deleted_at IS NULL) = (deleted_by IS NULL)
    AND (CASE WHEN deleted_at IS NULL THEN length(body) >= 1 ELSE body = '' END));

-- A tombstone never comes back: not by an edit, not by another removal.
CREATE FUNCTION br_message_tombstone_final() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF OLD.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'a removed message cannot change' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER messages_tombstone_final BEFORE UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION br_message_tombstone_final();

-- The knowledge role never reads a tombstone (its text is already gone; this keeps it out of matching altogether).
DROP POLICY knowledge_read ON messages;
CREATE POLICY knowledge_read ON messages FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND deleted_at IS NULL AND EXISTS (SELECT FROM channels c
    WHERE c.tenant_id = messages.tenant_id AND c.id = channel_id AND c.visibility = 'public'));

CREATE TABLE message_removals (
  id text NOT NULL CHECK (id ~ '^mrm_[a-f0-9]{32}$'),
  tenant_id text NOT NULL,
  message_id text NOT NULL,
  channel_id text NOT NULL,
  author_id text NOT NULL,
  requested_by text NOT NULL,
  -- A code, never free text: what the second core member and the audit see.
  reason text NOT NULL CHECK (reason IN ('credential', 'personal_data', 'confidential', 'other')),
  status text NOT NULL CHECK (status IN ('pending', 'removed', 'rejected', 'withdrawn', 'expired')),
  sole_core boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  decided_by text,
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages (tenant_id, id),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  -- Removed by a second core member, or by the requester only as the workspace's single core member.
  CHECK (status <> 'removed' OR sole_core OR decided_by <> requested_by)
);
-- One open request per message.
CREATE UNIQUE INDEX message_removals_pending ON message_removals (tenant_id, message_id) WHERE status = 'pending';
CREATE INDEX message_removals_tenant ON message_removals (tenant_id, status, created_at);

ALTER TABLE message_removals ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_removals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON message_removals FROM PUBLIC;
GRANT SELECT, INSERT ON message_removals TO brain_ripple_app;
GRANT UPDATE (status, decided_by, decided_at) ON message_removals TO brain_ripple_app;
-- Core members only, in their own workspace. Nobody else sees that a request exists.
CREATE POLICY message_removal_read ON message_removals FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin());
CREATE POLICY message_removal_request ON message_removals FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_is_admin() AND requested_by = br_user() AND status = 'pending'
    -- sole_core only while the caller really is the workspace's single core member.
    AND (NOT sole_core OR (SELECT count(*) FROM br_core_tier_tenure()) = 1));
CREATE POLICY message_removal_decide ON message_removals FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin() AND status = 'pending')
  WITH CHECK (tenant_id = br_tenant() AND br_is_admin() AND (decided_by = br_user() OR status = 'expired'));

-- The message a core member names, even in a private channel they are not in: its channel and author only, never
-- the text. Nothing for anyone outside the core tier.
CREATE FUNCTION br_message_removal_target(p_message text)
  RETURNS TABLE (channel_id text, author_id text, removed boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT m.channel_id, m.author_id, m.deleted_at IS NOT NULL FROM messages m
        WHERE m.tenant_id = br_tenant() AND m.id = p_message AND br_user() IS NOT NULL AND br_is_admin() $$;

CREATE FUNCTION br_remove_message(p_request text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_message text; v_channel text; v_label constant text := '已由管理員移除';
    v_task record; v_tasks jsonb := '[]'::jsonb;
  BEGIN
    SELECT r.message_id, r.channel_id INTO v_message, v_channel FROM message_removals r
      WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.status = 'removed'
        AND r.decided_by = br_user() AND r.decided_at = transaction_timestamp() AND br_is_admin();
    IF v_message IS NULL THEN
      RAISE EXCEPTION 'no removal decided in this transaction' USING ERRCODE = 'insufficient_privilege';
    END IF;
    UPDATE messages SET body = '', deleted_at = clock_timestamp(), deleted_by = 'admin'
      WHERE tenant_id = br_tenant() AND id = v_message AND deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'message already removed' USING ERRCODE = 'check_violation';
    END IF;
    DELETE FROM message_edits WHERE tenant_id = br_tenant() AND message_id = v_message;
    DELETE FROM message_mentions WHERE tenant_id = br_tenant() AND message_id = v_message;
    DELETE FROM agent_summary_details WHERE tenant_id = br_tenant() AND message_id = v_message;
    FOR v_task IN
      SELECT t.id, t.origin_user_id, t.status, h.id AS handoff_id, h.body->'task'->>'title' AS title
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
      END IF;
      v_tasks := v_tasks || jsonb_build_object('id', v_task.id, 'origin_user_id', v_task.origin_user_id,
        'status', v_task.status);
    END LOOP;
    RETURN jsonb_build_object('channel_id', v_channel, 'tasks', v_tasks);
  END $$;

REVOKE ALL ON FUNCTION br_message_removal_target(text), br_remove_message(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_message_removal_target(text), br_remove_message(text) TO brain_ripple_app;
