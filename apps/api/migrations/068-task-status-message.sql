ALTER TABLE agent_tasks ADD COLUMN status_message_id text;
CREATE UNIQUE INDEX agent_tasks_status_message ON agent_tasks (tenant_id, status_message_id)
  WHERE status_message_id IS NOT NULL;

-- The sentence for a task and a status word: 「<asker> 交辦的工作<word>。」, or 「<asker> 的幕僚分派的工作<word>。」 for
-- what the 幕僚 handed out (orchestration.ts summaryActor). NULL for an unknown word or task. Not callable by the app;
-- the two functions below run it with their owner's rights.
CREATE FUNCTION br_task_status_text(p_task_id text, p_word text) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce(u.name, '')
      || CASE WHEN h.body->'entry'->>'kind' IS DISTINCT FROM 'channel' OR (h.hop = 2 AND h.parent_task_id IS NULL)
           THEN ' 的幕僚分派的工作' ELSE ' 交辦的工作' END
      || CASE p_word WHEN 'waiting' THEN '等待中' WHEN 'running' THEN '進行中' WHEN 'succeeded' THEN '完成'
           WHEN 'succeeded_below' THEN '完成，結果見下方' WHEN 'failed' THEN '失敗' WHEN 'cancelled' THEN '已取消'
           WHEN 'stopped' THEN '已停止' WHEN 'blocked_policy' THEN '因資料政策未執行' WHEN 'ended' THEN '已結束' END
      || '。'
    FROM agent_tasks t JOIN handoffs h ON h.tenant_id = t.tenant_id AND h.id = t.handoff_id
      LEFT JOIN "user" u ON u.id = t.origin_user_id
    WHERE t.tenant_id = br_tenant() AND t.id = p_task_id
  $$;
REVOKE ALL ON FUNCTION br_task_status_text(text, text) FROM PUBLIC;

-- Records the task's status message, once: the asker's own agent_summary, not removed, without a detail, posted in
-- the task's channel (statusChannelOf: the channel @, else the context channel; never an Agent DM) no earlier than the
-- task, reading exactly the task's waiting sentence, and not any other task's status message. True when recorded.
CREATE FUNCTION br_set_task_status_message_id(p_task_id text, p_message_id text) RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH recorded AS (
      UPDATE agent_tasks t SET status_message_id = m.id
        FROM handoffs h, messages m
        WHERE t.tenant_id = br_tenant() AND t.id = p_task_id AND t.origin_user_id = br_user() AND t.status_message_id IS NULL
          AND h.tenant_id = t.tenant_id AND h.id = t.handoff_id AND coalesce(h.body->'entry'->>'kind', '') <> 'agent_dm'
          AND m.tenant_id = t.tenant_id AND m.id = p_message_id AND m.author_id = t.origin_user_id
          AND m.kind = 'agent_summary' AND m.deleted_at IS NULL AND m.created_at >= t.created_at
          AND m.channel_id = coalesce(CASE WHEN h.body->'entry'->>'kind' = 'channel' THEN h.body->'entry'->>'channel_id' END,
            h.body->'context'->>'channel_id')
          AND m.body = br_task_status_text(t.id, 'waiting')
          AND NOT EXISTS (SELECT FROM agent_summary_details d WHERE d.tenant_id = m.tenant_id AND d.message_id = m.id)
          AND NOT EXISTS (SELECT FROM agent_tasks o WHERE o.tenant_id = m.tenant_id AND o.status_message_id = m.id)
        RETURNING t.id
    )
    SELECT EXISTS (SELECT FROM recorded)
  $$;
REVOKE ALL ON FUNCTION br_set_task_status_message_id(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_set_task_status_message_id(text, text) TO brain_ripple_app;

-- message_edit (009) lets the app change only kind 'user' messages, so a summary cannot be rewritten through it. This
-- changes exactly one message: the asker's own task's recorded status message, while it is not removed, to the
-- sentence for `p_word` (any other word is refused). No edited_at: it is the status line changing, not an edit (no
-- 「已編輯」). Returns the message, for the message.edited notice.
CREATE FUNCTION br_set_task_status_message(p_task_id text, p_word text)
RETURNS TABLE (message_id text, channel_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF p_word IS NULL OR p_word <> ALL (ARRAY['waiting', 'running', 'succeeded', 'succeeded_below', 'failed', 'cancelled',
        'stopped', 'blocked_policy', 'ended']) THEN
      RAISE EXCEPTION 'unknown status word' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY UPDATE messages m SET body = br_task_status_text(t.id, p_word)
      FROM agent_tasks t
      WHERE t.tenant_id = br_tenant() AND t.id = p_task_id AND t.origin_user_id = br_user()
        AND m.tenant_id = t.tenant_id AND m.id = t.status_message_id AND m.author_id = t.origin_user_id
        AND m.kind = 'agent_summary' AND m.deleted_at IS NULL AND m.body IS DISTINCT FROM br_task_status_text(t.id, p_word)
      RETURNING m.id, m.channel_id;
  END $$;
REVOKE ALL ON FUNCTION br_set_task_status_message(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_set_task_status_message(text, text) TO brain_ripple_app;
