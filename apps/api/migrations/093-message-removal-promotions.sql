
CREATE FUNCTION br_remove_message_promotions(p_message text, p_channel text) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_label constant text := '來源已被管理員移除';
    v_count integer; v_total integer := 0;
  BEGIN
    UPDATE work_items w SET description = v_label, updated_at = now()
      FROM message_promotions p
      WHERE w.tenant_id = br_tenant() AND p.tenant_id = w.tenant_id AND p.channel_id = p_channel
        AND p_message = ANY (p.message_ids) AND p.result_object_id = w.id AND w.description <> v_label;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_total := v_total + v_count;
    UPDATE decisions d SET context = v_label, updated_at = now()
      FROM message_promotions p
      WHERE d.tenant_id = br_tenant() AND p.tenant_id = d.tenant_id AND p.channel_id = p_channel
        AND p_message = ANY (p.message_ids) AND p.result_object_id = d.id AND d.context <> v_label;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_total + v_count;
  END $$;
REVOKE ALL ON FUNCTION br_remove_message_promotions(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION br_remove_message(p_request text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_message text; v_channel text; v_label constant text := '已由管理員移除';
    v_author text; v_topic text; v_created timestamptz; v_seq bigint; v_first boolean; v_renamed text;
    v_topic_messages integer := 0;
    v_task record; v_tasks jsonb := '[]'::jsonb; v_summaries integer := 0; v_count integer; v_unlinked jsonb;
    v_memories integer := 0; v_promoted integer;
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
    v_promoted := br_remove_message_promotions(v_message, v_channel);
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
      'memories', v_memories, 'promoted_objects', v_promoted);
  END $$;

-- The work items and decisions made from the message are locked with its tasks, before any audit record: a claim, a
-- release or a status change locks the object and then writes audit, so a removal by the only core member, which wrote
-- audit first and updated the object afterwards, could deadlock with it (the claim answered 503). 051's body with the
-- two locks added in front; definer, search_path and grants unchanged. NO KEY UPDATE is what the removal's UPDATE takes:
-- it stops a claim, and not a transaction that holds a task and adds a row that refers to the object.
CREATE OR REPLACE FUNCTION br_lock_message_tasks(p_message text) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_count integer;
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() THEN
      RAISE EXCEPTION 'core members only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM w.id FROM work_items w JOIN message_promotions p ON p.tenant_id = w.tenant_id AND p.result_object_id = w.id
      WHERE w.tenant_id = br_tenant() AND p.channel_id IS NOT NULL AND p_message = ANY (p.message_ids)
      ORDER BY w.id FOR NO KEY UPDATE OF w;
    PERFORM d.id FROM decisions d JOIN message_promotions p ON p.tenant_id = d.tenant_id AND p.result_object_id = d.id
      WHERE d.tenant_id = br_tenant() AND p.channel_id IS NOT NULL AND p_message = ANY (p.message_ids)
      ORDER BY d.id FOR NO KEY UPDATE OF d;
    SELECT count(*) INTO v_count FROM (SELECT t.id FROM handoffs h
        JOIN agent_tasks t ON t.tenant_id = h.tenant_id AND t.handoff_id = h.id
      WHERE h.tenant_id = br_tenant() AND h.body->'entry'->>'kind' = 'channel'
        AND h.body->'entry'->>'message_id' = p_message
      ORDER BY t.id FOR UPDATE OF t) locked;
    RETURN v_count;
  END $$;
