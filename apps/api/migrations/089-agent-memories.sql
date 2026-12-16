
ALTER TABLE agent_tasks
  ADD COLUMN work_origin text NOT NULL DEFAULT 'unknown' CHECK (work_origin IN ('agent_dm', 'channel', 'work_item',
    'staff', 'schedule', 'webhook', 'handoff', 'a2a', 'unknown')),
  ADD COLUMN memory_saves smallint NOT NULL DEFAULT 0 CHECK (memory_saves BETWEEN 0 AND 5);
GRANT UPDATE (memory_saves) ON agent_tasks TO brain_ripple_app;

CREATE TABLE agent_memories (
  id text NOT NULL CHECK (id ~ '^mem_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  agent_id text NOT NULL,
  -- agents.owner_id when written; the server fills it, never the request.
  owner_id text NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500),
  pinned boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending')),
  written_by text NOT NULL CHECK (written_by IN ('owner', 'agent')),
  data_level text NOT NULL CHECK (data_level IN ('public', 'internal', 'confidential', 'secret')),
  -- No foreign keys: tasks and messages have their own retention; removal goes through the functions below.
  source_task_id text,
  source_channel_id text,
  source_work_item_id text,
  source_message_id text,
  -- Why it was saved as pending (memoryExternalCode): codes only, never content.
  external text[] NOT NULL DEFAULT '{}',
  grams text[] GENERATED ALWAYS AS (br_kb_bigrams(body)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX agent_memories_agent ON agent_memories (tenant_id, agent_id, status, created_at DESC);
CREATE INDEX agent_memories_grams ON agent_memories USING gin (grams);
CREATE INDEX agent_memories_message ON agent_memories (tenant_id, source_message_id) WHERE source_message_id IS NOT NULL;
CREATE INDEX agent_memories_task ON agent_memories (tenant_id, source_task_id) WHERE source_task_id IS NOT NULL;
CREATE INDEX agent_memories_owner ON agent_memories (tenant_id, owner_id);

ALTER TABLE agent_memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_memories FORCE ROW LEVEL SECURITY;
REVOKE ALL ON agent_memories FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON agent_memories TO brain_ripple_app;
GRANT UPDATE (body, pinned, status, updated_at) ON agent_memories TO brain_ripple_app;
-- Both the note's owner and the Agent's owner right now: when an Agent changes hands, its old notes are readable by
-- nobody (owner_id has no UPDATE grant, so the new owner does not inherit them either).
CREATE POLICY memory_owner ON agent_memories TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user() AND br_owns_agent(tenant_id, agent_id))
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND br_owns_agent(tenant_id, agent_id));

CREATE OR REPLACE FUNCTION br_remove_message(p_request text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_message text; v_channel text; v_label constant text := '已由管理員移除';
    v_author text; v_topic text; v_created timestamptz; v_seq bigint; v_first boolean; v_renamed text;
    v_topic_messages integer := 0;
    v_task record; v_tasks jsonb := '[]'::jsonb; v_summaries integer := 0; v_count integer; v_unlinked jsonb;
    v_memories integer := 0;
  BEGIN
    SELECT r.message_id, r.channel_id INTO v_message, v_channel FROM message_removals r
      WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.status = 'removed'
        AND r.decided_by = br_user() AND r.decided_at = transaction_timestamp() AND br_is_admin();
    IF v_message IS NULL THEN
      RAISE EXCEPTION 'no removal decided in this transaction' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT m.author_id, m.topic, m.created_at, m.seq INTO v_author, v_topic, v_created, v_seq FROM messages m
      WHERE m.tenant_id = br_tenant() AND m.id = v_message AND m.deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'message already removed' USING ERRCODE = 'check_violation';
    END IF;
    v_first := NOT EXISTS (SELECT FROM messages m WHERE m.tenant_id = br_tenant() AND m.channel_id = v_channel
      AND m.topic = v_topic AND m.seq < v_seq);
    IF v_first THEN
      v_renamed := v_label || ' · ' || left(encode(sha256(convert_to(v_message, 'UTF8')), 'hex'), 6);
      PERFORM set_config('br.topic_redaction', v_renamed, true);
      UPDATE messages SET topic = v_renamed
        WHERE tenant_id = br_tenant() AND channel_id = v_channel AND topic = v_topic;
      GET DIAGNOSTICS v_topic_messages = ROW_COUNT;
      PERFORM set_config('br.topic_redaction', '', true);
      -- Read positions are keyed by the topic: move them, keeping the later position if one is there already.
      INSERT INTO topic_read_positions (tenant_id, user_id, channel_id, topic, last_read_seq, last_read_message_id, updated_at)
        SELECT tenant_id, user_id, channel_id, v_renamed, last_read_seq, last_read_message_id, updated_at
          FROM topic_read_positions
          WHERE tenant_id = br_tenant() AND channel_id = v_channel AND topic = v_topic
        ON CONFLICT (tenant_id, user_id, channel_id, topic) DO UPDATE SET
          last_read_seq = greatest(topic_read_positions.last_read_seq, excluded.last_read_seq),
          last_read_message_id = CASE WHEN excluded.last_read_seq > topic_read_positions.last_read_seq
            THEN excluded.last_read_message_id ELSE topic_read_positions.last_read_message_id END,
          updated_at = greatest(topic_read_positions.updated_at, excluded.updated_at);
      DELETE FROM topic_read_positions WHERE tenant_id = br_tenant() AND channel_id = v_channel AND topic = v_topic;
      UPDATE handoffs SET body = jsonb_set(body, '{entry,topic}', to_jsonb(v_renamed))
        WHERE tenant_id = br_tenant() AND body->'entry'->>'kind' = 'channel'
          AND body->'entry'->>'channel_id' = v_channel AND body->'entry'->>'topic' = v_topic;
      UPDATE handoffs SET body = jsonb_set(body, '{context,topic}', to_jsonb(v_renamed))
        WHERE tenant_id = br_tenant() AND body->'context'->>'channel_id' = v_channel
          AND body->'context'->>'topic' = v_topic;
      v_topic := v_renamed;
    END IF;
    UPDATE messages SET body = '', deleted_at = clock_timestamp(), deleted_by = 'admin'
      WHERE tenant_id = br_tenant() AND id = v_message;
    DELETE FROM message_edits WHERE tenant_id = br_tenant() AND message_id = v_message;
    DELETE FROM message_mentions WHERE tenant_id = br_tenant() AND message_id = v_message;
    DELETE FROM agent_summary_details WHERE tenant_id = br_tenant() AND message_id = v_message;
    DELETE FROM agent_memories WHERE tenant_id = br_tenant() AND source_message_id = v_message;
    GET DIAGNOSTICS v_memories = ROW_COUNT;
    FOR v_task IN
      SELECT t.id, t.origin_user_id, t.status, t.first_claimed_at IS NOT NULL AS sent, h.id AS handoff_id,
          h.body->'task'->>'title' AS title
        FROM handoffs h JOIN agent_tasks t ON t.tenant_id = h.tenant_id AND t.handoff_id = h.id
        WHERE h.tenant_id = br_tenant() AND h.body->'entry'->>'kind' = 'channel'
          AND h.body->'entry'->>'message_id' = v_message
        ORDER BY t.id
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
      DELETE FROM kb_unanswered_questions WHERE tenant_id = br_tenant() AND task_id = v_task.id;
      DELETE FROM agent_memories WHERE tenant_id = br_tenant() AND source_task_id = v_task.id;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      v_memories := v_memories + v_count;
      v_tasks := v_tasks || jsonb_build_object('id', v_task.id, 'origin_user_id', v_task.origin_user_id,
        'status', v_task.status, 'sent', v_task.sent);
    END LOOP;
    SELECT coalesce(jsonb_agg(m.id ORDER BY m.seq), '[]'::jsonb) INTO v_unlinked
      FROM messages m JOIN agent_summary_details d ON d.tenant_id = m.tenant_id AND d.message_id = m.id
      WHERE m.tenant_id = br_tenant() AND m.channel_id = v_channel AND m.topic = v_topic AND m.author_id = v_author
        AND m.kind = 'agent_summary' AND m.deleted_at IS NULL AND m.created_at >= v_created AND d.task_id IS NULL;
    RETURN jsonb_build_object('channel_id', v_channel, 'tasks', v_tasks, 'summaries', v_summaries,
      'unlinked_summary_ids', v_unlinked, 'topic_renamed', v_first, 'topic_message_count', v_topic_messages,
      'memories', v_memories);
  END $$;

-- Removal and leaving both run this: keep 081's unit cleanup and add removal of the person's notes.
CREATE OR REPLACE FUNCTION br_remove_member_rows(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN QUERY DELETE FROM channel_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'channel'::text, m.channel_id;
    RETURN QUERY WITH gone AS (DELETE FROM org_unit_members m WHERE m.tenant_id = br_tenant() AND m.member_kind = 'user'
        AND m.member_id = p_user RETURNING m.unit_id, m.role)
      SELECT 'org_unit'::text, g.unit_id FROM gone g
      UNION ALL
      SELECT 'org_unit_vacant'::text, g.unit_id FROM gone g WHERE g.role = 'lead' AND NOT EXISTS (
        SELECT FROM org_unit_members r WHERE r.tenant_id = br_tenant() AND r.unit_id = g.unit_id AND r.role = 'lead'
          AND NOT (r.member_kind = 'user' AND r.member_id = p_user)
          AND br_unit_lead_of(r.tenant_id, r.unit_id, r.member_id));
    RETURN QUERY DELETE FROM group_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'group'::text, m.group_id;
    RETURN QUERY DELETE FROM agent_grants g WHERE g.tenant_id = br_tenant()
      AND g.subject = 'user' AND g.subject_id = p_user RETURNING 'agent'::text, g.agent_id;
    RETURN QUERY DELETE FROM agent_exclusions e WHERE e.tenant_id = br_tenant()
      AND e.subject = 'user' AND e.subject_id = p_user RETURNING 'agent'::text, e.agent_id;
    RETURN QUERY SELECT 'agent'::text, a.id FROM agents a
      WHERE a.tenant_id = br_tenant() AND a.kind = 'team' AND a.owner_id = p_user;
    RETURN QUERY DELETE FROM kb_doc_shares x USING kb_docs d, kb_spaces s
      WHERE x.tenant_id = br_tenant() AND d.tenant_id = x.tenant_id AND d.id = x.doc_id
        AND s.tenant_id = d.tenant_id AND s.id = d.space_id AND s.kind = 'personal' AND s.owner_id = p_user
      RETURNING 'kb_doc'::text, x.doc_id;
    RETURN QUERY DELETE FROM kb_doc_shares x WHERE x.tenant_id = br_tenant() AND x.subject = 'user'
      AND x.subject_id = p_user RETURNING 'kb_doc'::text, x.doc_id;
    UPDATE bridges b SET revoked_at = now() WHERE b.tenant_id = br_tenant() AND b.owner_id = p_user AND b.revoked_at IS NULL;
    DELETE FROM "session" WHERE "userId" = p_user;
    UPDATE "invitation" i SET status = 'canceled' FROM "user" u
      WHERE i."organizationId" = br_tenant() AND lower(i.email) = lower(u.email)
        AND u.id = p_user AND i.status = 'pending';
    DELETE FROM kb_unanswered_questions WHERE tenant_id = br_tenant() AND asker_id = p_user;
    DELETE FROM agent_folder_items WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM agent_folders WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM sidebar_prefs WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM agent_memories WHERE tenant_id = br_tenant() AND owner_id = p_user;
    INSERT INTO member_departures (tenant_id, user_id, left_at) VALUES (br_tenant(), p_user, now())
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET left_at = excluded.left_at;
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;
