

ALTER TABLE agent_message_targets DROP CONSTRAINT agent_message_targets_state_check,
  ADD CONSTRAINT agent_message_targets_state_check
    CHECK (state IN ('waiting', 'replied', 'refused', 'late', 'timeout', 'held'));
-- A held message may now be a reply (178 allowed first messages only). Released: the owner approved it, so the lock is
-- gone and who, when and whether the text was edited stay (ids and a flag only; the draft is never stored here).
ALTER TABLE messages DROP CONSTRAINT messages_agent_lock,
  ADD COLUMN agent_released_by text,
  ADD COLUMN agent_released_at timestamptz,
  ADD COLUMN agent_release_edited boolean,
  ADD CONSTRAINT messages_agent_lock CHECK (agent_lock IS NULL OR (kind = 'agent_message'
    AND agent_lock IN ('account', 'money', 'permission', 'commitment', 'people_and_legal', 'unclassified')
    AND expects_reply IS FALSE)),
  ADD CONSTRAINT messages_agent_released CHECK ((agent_released_by IS NULL) = (agent_released_at IS NULL)
    AND (agent_released_by IS NULL) = (agent_release_edited IS NULL)
    AND (agent_released_by IS NULL OR (kind = 'agent_message' AND agent_lock IS NULL AND reply_to IS NOT NULL)));

-- The server's fixed sentence for a lock category (the same words as 178 br_post_agent_held), or NULL. Plain.
CREATE FUNCTION br_agent_held_sentence(p_lock text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT '這題涉及' || CASE p_lock WHEN 'account' THEN '帳號或驗證碼' WHEN 'money' THEN '金額'
    WHEN 'permission' THEN '權限' WHEN 'commitment' THEN '承諾' WHEN 'people_and_legal' THEN '人事法務'
    WHEN 'unclassified' THEN '需要確認的內容' END || '，我不能自動回。已請負責人確認' $$;
REVOKE ALL ON FUNCTION br_agent_held_sentence(text) FROM PUBLIC;

ALTER TABLE agent_ask_groups ADD COLUMN stopped_at timestamptz;
-- The sweep reads the open groups every few seconds.
CREATE INDEX agent_ask_groups_open ON agent_ask_groups (tenant_id, deadline_at) WHERE merged_task_id IS NULL;

-- ---- The ask group of a message ----
-- Each reply task br_post_agent_message (178) dispatches for a message that asks for a reply joins that message's
-- group, made with the first. Only definers insert targets (the API role has SELECT only), so this runs as them.
CREATE FUNCTION br_agent_ask_group_track() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_message record;
  v_group text;
BEGIN
  SELECT m.expects_reply, m.task_id, m.ask_group_id INTO v_message
    FROM messages m WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.message_id;
  IF v_message.expects_reply IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF v_message.ask_group_id IS NULL THEN
    v_group := 'agg_' || gen_random_uuid();
    INSERT INTO agent_ask_groups (id, tenant_id, message_id, asker_task_id, expected, deadline_at)
      VALUES (v_group, NEW.tenant_id, NEW.message_id, v_message.task_id, 1, now() + interval '10 minutes');
    UPDATE messages SET ask_group_id = v_group WHERE tenant_id = NEW.tenant_id AND id = NEW.message_id;
  ELSE
    UPDATE agent_ask_groups SET expected = expected + 1
      WHERE tenant_id = NEW.tenant_id AND id = v_message.ask_group_id AND merged_task_id IS NULL;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION br_agent_ask_group_track() FROM PUBLIC;
CREATE TRIGGER agent_message_targets_group AFTER INSERT ON agent_message_targets
  FOR EACH ROW WHEN (NEW.reply_task_id IS NOT NULL) EXECUTE FUNCTION br_agent_ask_group_track();

-- ---- The merged run ----
-- Closes one group: the Agents still waiting are timeout, and the asker's Agent gets one task (the asker's, origin a2a,
-- A0, at the asking task's level) whose prompt the API compiles from the replies (compilePrompt). It keeps the mark of
-- what only some people may read (limited_touched) of the run that asked and of the runs that answered. Returns the new
-- task id, or NULL when the group was merged already, was stopped, or its question was removed (br_a2a_question_removed
-- ended its wait: nothing of it is worked on again). Plain, inside the definers below only.
CREATE FUNCTION br_a2a_merge(p_tenant text, p_group text) RETURNS text
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_group record;
  v_ask record;
  v_handoff text := 'hnd_' || gen_random_uuid();
  v_task text := 'tsk_' || gen_random_uuid();
  v_request text := 'req_' || gen_random_uuid();
  v_now text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  SELECT g.id, g.message_id, g.merged_task_id, g.stopped_at INTO v_group FROM agent_ask_groups g
    WHERE g.tenant_id = p_tenant AND g.id = p_group FOR UPDATE;
  IF NOT FOUND OR v_group.merged_task_id IS NOT NULL OR v_group.stopped_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  SELECT m.id, m.channel_id, m.topic, m.author_id, m.agent_id, k.data_level, k.limited_touched INTO v_ask
    FROM messages m JOIN agent_tasks k ON k.tenant_id = m.tenant_id AND k.id = m.task_id
    WHERE m.tenant_id = p_tenant AND m.id = v_group.message_id AND m.deleted_at IS NULL;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  UPDATE agent_message_targets SET state = 'timeout', updated_at = now()
    WHERE tenant_id = p_tenant AND message_id = v_group.message_id AND state = 'waiting';
  INSERT INTO handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body)
    VALUES (v_handoff, p_tenant, v_ask.author_id, v_ask.agent_id, 1, NULL, jsonb_build_object('version', 1,
      'id', v_handoff, 'tenant_id', p_tenant, 'origin_user_id', v_ask.author_id,
      'chain', jsonb_build_array(jsonb_build_object('kind', 'user', 'id', v_ask.author_id),
        jsonb_build_object('kind', 'agent', 'id', v_ask.agent_id)),
      'hop', 1, 'to_agent_id', v_ask.agent_id, 'action_level', 'A0', 'data_level', v_ask.data_level,
      'task', jsonb_build_object('title', '整理其他 Agent 的回覆', 'instructions', '整理其他 Agent 的回覆。',
        'expected_output', ''),
      'context', jsonb_build_object('message_ids', '[]'::jsonb, 'source_ids', '[]'::jsonb),
      'entry', jsonb_build_object('kind', 'channel', 'channel_id', v_ask.channel_id, 'topic', v_ask.topic,
        'message_id', v_ask.id),
      'parent_task_id', NULL, 'request_id', v_request, 'created_at', v_now));
  INSERT INTO agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id,
      origin, work_origin, a2a_asker_id, a2a_message_id, a2a_data_ceiling, limited_touched)
    VALUES (v_task, p_tenant, v_handoff, v_ask.agent_id, v_ask.author_id, 'queued', 'bridge', v_ask.data_level,
      v_request, 'a2a', 'a2a', v_ask.author_id, v_ask.id, v_ask.data_level, v_ask.limited_touched OR EXISTS (
        SELECT FROM agent_message_targets t JOIN agent_tasks k ON k.tenant_id = t.tenant_id AND k.id = t.reply_task_id
        WHERE t.tenant_id = p_tenant AND t.message_id = v_ask.id AND t.state = 'replied'
          AND k.limited_touched));
  UPDATE agent_ask_groups SET merged_task_id = v_task WHERE tenant_id = p_tenant AND id = p_group;
  RETURN v_task;
END $$;
REVOKE ALL ON FUNCTION br_a2a_merge(text, text) FROM PUBLIC;

-- The group whose merged run this task is, or NULL (a reply task, or any other task). Plain, inside the definers only.
CREATE FUNCTION br_a2a_merged_group(p_tenant text, p_task text) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT g.id FROM agent_ask_groups g WHERE g.tenant_id = p_tenant AND g.merged_task_id = p_task $$;
REVOKE ALL ON FUNCTION br_a2a_merged_group(text, text) FROM PUBLIC;

-- Closes the group of a message once no asked Agent is waiting any more; the merged run's id, or NULL. Plain, inside the
-- definers only.
CREATE FUNCTION br_a2a_settle(p_tenant text, p_message text) RETURNS text
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_group text;
BEGIN
  SELECT g.id INTO v_group FROM agent_ask_groups g
    WHERE g.tenant_id = p_tenant AND g.message_id = p_message AND g.merged_task_id IS NULL
      AND g.stopped_at IS NULL FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT FROM agent_message_targets t
      WHERE t.tenant_id = p_tenant AND t.message_id = p_message AND t.state = 'waiting') THEN
    RETURN NULL;
  END IF;
  RETURN br_a2a_merge(p_tenant, v_group);
END $$;
REVOKE ALL ON FUNCTION br_a2a_settle(text, text) FROM PUBLIC;

-- The claim of a merged run, as the asker (the caller): its question is not removed, the asker is still a member of the
-- company and of the channel, reading its level, no guest in the channel, and the run's ceiling not above what holds now.
-- NULL: may run; else the reason. Whether the asker may still use the Agent is the API's usual question (taskAccess).
CREATE FUNCTION br_a2a_merge_recheck(p_task_id text) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_user text := br_user();
  v_task record;
BEGIN
  SELECT k.a2a_data_ceiling, m.channel_id, m.deleted_at IS NOT NULL AS removed, c.data_level AS channel_level INTO v_task
    FROM agent_tasks k
      JOIN messages m ON m.tenant_id = k.tenant_id AND m.id = k.a2a_message_id
      JOIN channels c ON c.tenant_id = m.tenant_id AND c.id = m.channel_id
    WHERE k.tenant_id = v_tenant AND k.id = p_task_id AND k.origin = 'a2a' AND k.origin_user_id = v_user
      AND br_a2a_merged_group(v_tenant, k.id) IS NOT NULL;
  IF v_tenant IS NULL OR v_user IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'not your task' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_task.removed THEN
    RETURN 'removed';
  END IF;
  IF br_channel_has_guest(v_task.channel_id) THEN
    RETURN 'guest_present';
  END IF;
  IF NOT EXISTS (SELECT FROM "member" m JOIN member_tiers t ON t.tenant_id = m."organizationId" AND t.user_id = m."userId"
      JOIN channel_members cm ON cm.tenant_id = t.tenant_id AND cm.user_id = t.user_id AND cm.channel_id = v_task.channel_id
      WHERE m."organizationId" = v_tenant AND m."userId" = v_user
        AND br_data_level_rank(br_tier_max_level(t.tier)) >= br_data_level_rank(v_task.channel_level)) THEN
    RETURN 'not_usable';
  END IF;
  IF br_data_level_rank(br_a2a_ceiling(v_tenant, v_user, v_user, v_task.channel_id, 'secret'))
      < br_data_level_rank(v_task.a2a_data_ceiling) THEN
    RETURN 'level';
  END IF;
  RETURN NULL;
END $$;

-- The one reply of the caller's running task: a reply task answers its question, a merged run answers one reply to its
-- question (p_reply_to). With p_lock the server's fixed sentence is posted in place of the text, locked, and the asked
-- Agent counts as held; only its owner's release posts words. Locks, in this order: the task, its channel, the answered
-- message, the group, its targets. An archived channel takes no reply and no count. Returns {refused} or the ids of what
-- was posted and of the merged run it started. Ids only.
CREATE FUNCTION br_post_agent_reply(p_task_id text, p_body text, p_expects_reply boolean, p_reply_to text, p_lock text)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_user text := br_user();
  v_task record;
  v_group text;
  v_archived boolean;
  v_parent record;
  v_reason text;
  v_detail text;
  v_message text := 'msg_' || gen_random_uuid();
  v_seq bigint;
  v_state text;
  v_merged text;
  v_asker text;
  v_asker_agent text;
  v_late boolean := false;
  v_error text;
  v_body text := CASE WHEN p_lock IS NULL THEN left(btrim(p_body), 10000) ELSE br_agent_held_sentence(p_lock) END;
BEGIN
  IF p_lock IS NOT NULL AND v_body IS NULL THEN
    RAISE EXCEPTION 'unknown lock' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT k.id, k.agent_id, k.status, k.a2a_message_id INTO v_task FROM agent_tasks k
    WHERE k.tenant_id = v_tenant AND k.id = p_task_id AND k.origin = 'a2a' AND k.origin_user_id = v_user
    FOR UPDATE;
  IF v_tenant IS NULL OR v_user IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'not your task' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_task.status <> 'running' OR coalesce(v_body, '') = '' THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  v_group := br_a2a_merged_group(v_tenant, v_task.id);
  -- Which message this answers: the server's; the Bridge only picks a reply to its question in a merged run.
  IF v_group IS NULL AND p_reply_to IS NOT NULL AND p_reply_to <> v_task.a2a_message_id THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  -- The channel of the question, where the replies to it are too. An archive that commits first is seen here.
  SELECT c.archived INTO v_archived FROM channels c JOIN messages m ON m.tenant_id = c.tenant_id AND m.channel_id = c.id
    WHERE c.tenant_id = v_tenant AND m.id = v_task.a2a_message_id FOR NO KEY UPDATE OF c;
  IF v_archived THEN
    RETURN jsonb_build_object('refused', 'channel_archived');
  END IF;
  SELECT m.id, m.channel_id, m.topic, m.depth, m.expects_reply, m.deleted_at, m.kind, m.reply_to INTO v_parent
    FROM messages m WHERE m.tenant_id = v_tenant
      AND m.id = CASE WHEN v_group IS NULL THEN v_task.a2a_message_id ELSE p_reply_to END
    FOR UPDATE;
  IF NOT FOUND OR v_parent.kind <> 'agent_message'
      OR (v_group IS NOT NULL AND v_parent.reply_to IS DISTINCT FROM v_task.a2a_message_id) THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  -- The same questions as at the claim (the owner of a reply task; the asker of a merged run).
  v_reason := CASE WHEN v_group IS NULL THEN br_a2a_recheck(v_task.id) ELSE br_a2a_merge_recheck(v_task.id) END;
  IF v_reason = 'removed' THEN
    v_reason := 'reply_closed';
  END IF;
  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('refused', v_reason);
  END IF;
  IF (SELECT a.paused FROM br_a2a_target(v_task.agent_id, v_parent.channel_id) a) THEN
    RETURN jsonb_build_object('refused', 'agent_paused');
  END IF;
  -- The 4th level first: a 3rd-level message is closed as well, but its answer is refused for the depth.
  IF v_parent.depth >= 3 THEN
    RETURN jsonb_build_object('refused', 'reply_depth');
  END IF;
  IF v_parent.expects_reply IS NOT TRUE OR v_parent.deleted_at IS NOT NULL OR EXISTS (SELECT FROM messages r
      WHERE r.tenant_id = v_tenant AND r.reply_to = v_parent.id AND r.agent_id = v_task.agent_id) THEN
    RETURN jsonb_build_object('refused', 'reply_closed');
  END IF;
  IF p_lock IS NULL THEN
    BEGIN
      PERFORM br_count_agent_usage(v_task.id, '{}');
    EXCEPTION WHEN program_limit_exceeded THEN
      GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
      RETURN jsonb_build_object('refused', CASE WHEN v_detail = 'hourly_limit' THEN 'hourly_limit' ELSE 'daily_limit' END);
    END;
  END IF;
  UPDATE channels SET last_seq = last_seq + 1 WHERE tenant_id = v_tenant AND id = v_parent.channel_id
    RETURNING last_seq INTO v_seq;
  BEGIN
    INSERT INTO messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id, expects_reply,
        reply_to, depth, agent_lock)
      VALUES (v_message, v_tenant, v_parent.channel_id, v_seq, v_parent.topic, v_body, v_user,
        'agent_message', v_task.agent_id, v_task.id,
        p_lock IS NULL AND coalesce(p_expects_reply, false) AND v_parent.depth + 1 < 3,
        v_parent.id, v_parent.depth + 1, p_lock);
  EXCEPTION WHEN unique_violation OR check_violation THEN
    -- A second reply that raced this one (messages_agent_one_reply), or the guard of the message table.
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
    RETURN jsonb_build_object('refused', CASE WHEN v_error LIKE 'reply_depth%' THEN 'reply_depth' ELSE 'reply_closed' END);
  END;
  IF v_group IS NULL THEN
    -- The group before its target, as the sweep and the stop lock them.
    PERFORM FROM agent_ask_groups g WHERE g.tenant_id = v_tenant AND g.message_id = v_parent.id FOR UPDATE;
    SELECT t.state INTO v_state FROM agent_message_targets t
      WHERE t.tenant_id = v_tenant AND t.message_id = v_parent.id AND t.reply_task_id = v_task.id FOR UPDATE;
    v_late := v_state IS DISTINCT FROM 'waiting';
    UPDATE agent_message_targets
      SET state = CASE WHEN v_late THEN 'late' WHEN p_lock IS NOT NULL THEN 'held' ELSE 'replied' END, updated_at = now()
      WHERE tenant_id = v_tenant AND message_id = v_parent.id AND reply_task_id = v_task.id;
    IF NOT v_late THEN
      IF p_lock IS NULL THEN
        UPDATE agent_ask_groups g SET replied = g.replied + 1
          WHERE g.tenant_id = v_tenant AND g.message_id = v_parent.id AND g.merged_task_id IS NULL;
      END IF;
      v_merged := br_a2a_settle(v_tenant, v_parent.id);
      IF v_merged IS NOT NULL THEN
        SELECT m.author_id, m.agent_id INTO v_asker, v_asker_agent FROM messages m
          WHERE m.tenant_id = v_tenant AND m.id = v_parent.id;
        PERFORM br_refresh_agent_status(v_asker_agent);
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('message_id', v_message, 'channel_id', v_parent.channel_id, 'late', v_late,
    'merged_task_id', v_merged, 'asker_id', v_asker, 'asker_agent_id', v_asker_agent);
END $$;

-- Is this group to be closed now: past its deadline, or nobody it waits for can answer any more (a task that failed, was
-- cancelled or ended without an answer). A stopped group is never worked on; past its deadline its waits only end.
CREATE FUNCTION br_a2a_group_due(p_tenant text, p_group text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM agent_ask_groups g
    JOIN messages m ON m.tenant_id = g.tenant_id AND m.id = g.message_id
    WHERE g.tenant_id = p_tenant AND g.id = p_group AND g.merged_task_id IS NULL AND m.deleted_at IS NULL
      AND CASE WHEN g.stopped_at IS NOT NULL THEN g.deadline_at <= now() AND EXISTS (SELECT FROM agent_message_targets t
          WHERE t.tenant_id = g.tenant_id AND t.message_id = g.message_id AND t.state = 'waiting')
        ELSE g.deadline_at <= now() OR NOT EXISTS (SELECT FROM agent_message_targets t
          JOIN agent_tasks k ON k.tenant_id = t.tenant_id AND k.id = t.reply_task_id
          WHERE t.tenant_id = g.tenant_id AND t.message_id = g.message_id AND t.state = 'waiting'
            AND k.status = ANY (br_open_task_statuses()))
        END) $$;
REVOKE ALL ON FUNCTION br_a2a_group_due(text, text) FROM PUBLIC;

-- Companies with such a group. Ids only; for the sync role (like br_bridge_sweep_tenants).
CREATE FUNCTION br_a2a_group_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT g.tenant_id FROM agent_ask_groups g
    WHERE g.merged_task_id IS NULL AND br_a2a_group_due(g.tenant_id, g.id) $$;

-- In the current company (app.tenant_id), with nobody signed in (a system pass; 42501 otherwise): merges up to 200 such
-- groups, and ends the waits of a stopped one without a merged run. Each is locked question first, then group, and read
-- again under the locks; one that is in use is left for the next pass. Returns ids only: the merged task, its asker and
-- Agent.
CREATE FUNCTION br_a2a_expire_groups() RETURNS TABLE (merged_task_id text, asker_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  r record;
  v_stopped timestamptz;
  v_task text;
BEGIN
  IF v_tenant IS NULL OR br_user() IS NOT NULL THEN
    RAISE EXCEPTION 'system only' USING ERRCODE = '42501';
  END IF;
  FOR r IN SELECT g.id, g.message_id, m.author_id, m.agent_id FROM agent_ask_groups g
      JOIN messages m ON m.tenant_id = g.tenant_id AND m.id = g.message_id
      WHERE g.tenant_id = v_tenant AND g.merged_task_id IS NULL AND br_a2a_group_due(v_tenant, g.id)
      ORDER BY g.deadline_at, g.id LIMIT 200
  LOOP
    PERFORM FROM messages m WHERE m.tenant_id = v_tenant AND m.id = r.message_id FOR NO KEY UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    SELECT g.stopped_at INTO v_stopped FROM agent_ask_groups g
      WHERE g.tenant_id = v_tenant AND g.id = r.id FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND OR NOT br_a2a_group_due(v_tenant, r.id);
    IF v_stopped IS NOT NULL THEN
      UPDATE agent_message_targets t SET state = 'timeout', updated_at = now()
        WHERE t.tenant_id = v_tenant AND t.message_id = r.message_id AND t.state = 'waiting';
      CONTINUE;
    END IF;
    v_task := br_a2a_merge(v_tenant, r.id);
    IF v_task IS NOT NULL THEN
      merged_task_id := v_task;
      asker_id := r.author_id;
      agent_id := r.agent_id;
      RETURN NEXT;
    END IF;
  END LOOP;
END $$;

-- ---- The stops ----
-- As in 178, and every open question of the person (or of the company) is stopped: no merged run comes of it. The group is
-- locked before its targets, as a reply and the sweep do.
CREATE OR REPLACE FUNCTION br_stop_mine() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_ids text[];
  BEGIN
    IF br_user() IS NULL THEN RAISE EXCEPTION 'session required' USING ERRCODE = '42501'; END IF;
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'core tier required' USING ERRCODE = '42501'; END IF;
    WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold')
        AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))
        ORDER BY t.id FOR UPDATE
    ), stopped AS (
      UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
          updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
        FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
        RETURNING t.id
    )
    SELECT coalesce(array_agg(s.id), '{}') INTO v_ids FROM stopped s;
    -- The questions the caller asked, and those the caller's Agents asked for someone else.
    WITH mine AS MATERIALIZED (
      SELECT g.tenant_id, g.id FROM agent_ask_groups g JOIN messages m ON m.tenant_id = g.tenant_id AND m.id = g.message_id
        WHERE g.tenant_id = br_tenant() AND g.merged_task_id IS NULL AND g.stopped_at IS NULL
        AND (m.author_id = br_user() OR br_owns_agent(m.tenant_id, m.agent_id))
        ORDER BY g.id FOR UPDATE OF g
    )
    UPDATE agent_ask_groups g SET stopped_at = now() FROM mine o WHERE g.tenant_id = o.tenant_id AND g.id = o.id;
    UPDATE agent_message_targets g SET state = 'refused', refused_reason = 'stopped', updated_at = now()
      WHERE g.tenant_id = br_tenant() AND g.reply_task_id = ANY (v_ids) AND g.state = 'waiting';
    RETURN QUERY SELECT t.id, t.origin_user_id, t.agent_id FROM agent_tasks t
      WHERE t.tenant_id = br_tenant() AND t.id = ANY (v_ids);
  END $$;

CREATE OR REPLACE FUNCTION br_stop_tenant() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_ids text[];
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'tenant admin required' USING ERRCODE = '42501'; END IF;
    WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status = ANY (br_open_task_statuses())
        ORDER BY t.id FOR UPDATE
    ), stopped AS (
      UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
          updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
        FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
        RETURNING t.id
    )
    SELECT coalesce(array_agg(s.id), '{}') INTO v_ids FROM stopped s;
    WITH everyones AS MATERIALIZED (
      SELECT g.tenant_id, g.id FROM agent_ask_groups g
        WHERE g.tenant_id = br_tenant() AND g.merged_task_id IS NULL AND g.stopped_at IS NULL
        ORDER BY g.id FOR UPDATE
    )
    UPDATE agent_ask_groups g SET stopped_at = now() FROM everyones o WHERE g.tenant_id = o.tenant_id AND g.id = o.id;
    UPDATE agent_message_targets g SET state = 'refused', refused_reason = 'stopped', updated_at = now()
      WHERE g.tenant_id = br_tenant() AND g.reply_task_id = ANY (v_ids) AND g.state = 'waiting';
    RETURN QUERY SELECT t.id, t.origin_user_id, t.agent_id FROM agent_tasks t
      WHERE t.tenant_id = br_tenant() AND t.id = ANY (v_ids);
  END $$;

-- The asker cancels these tasks (POST /tasks/:id/cancel, which locked them first): the questions they asked are stopped
-- too. Only the caller's own tasks; for any other it does nothing.
CREATE FUNCTION br_a2a_asks_cancelled(p_tasks text[]) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    WITH asked AS MATERIALIZED (
      SELECT g.tenant_id, g.id FROM agent_ask_groups g JOIN agent_tasks k ON k.tenant_id = g.tenant_id AND k.id = g.asker_task_id
        WHERE g.tenant_id = br_tenant() AND g.asker_task_id = ANY (p_tasks) AND k.origin_user_id = br_user()
        AND g.merged_task_id IS NULL AND g.stopped_at IS NULL
        ORDER BY g.id FOR UPDATE OF g
    )
    UPDATE agent_ask_groups g SET stopped_at = now() FROM asked o WHERE g.tenant_id = o.tenant_id AND g.id = o.id;
  END $$;

-- As in 178, with the group locked before its targets.
CREATE OR REPLACE FUNCTION br_a2a_question_removed(p_message text) RETURNS TABLE (task_id text, origin_user_id text, agent_id text, was text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() THEN
      RAISE EXCEPTION 'core members only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (SELECT FROM messages m WHERE m.tenant_id = br_tenant() AND m.id = p_message AND m.deleted_at IS NOT NULL) THEN
      RETURN;
    END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id, t.status FROM agent_tasks t
        WHERE t.tenant_id = br_tenant() AND t.a2a_message_id = p_message AND t.origin = 'a2a'
        AND t.status = ANY (br_open_task_statuses())
        ORDER BY t.id FOR UPDATE
    ), ended AS (
      UPDATE agent_tasks t SET status = 'cancelled', error_kind = 'rejected', error_message = '這個提問已被移除，不用回答。',
          updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
        FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
        RETURNING t.id, t.origin_user_id, t.agent_id, o.status AS was
    )
    SELECT e.id, e.origin_user_id, e.agent_id, e.was FROM ended e ORDER BY e.id;
    PERFORM FROM agent_ask_groups g WHERE g.tenant_id = br_tenant() AND g.message_id = p_message FOR UPDATE;
    UPDATE agent_message_targets g SET state = 'refused', refused_reason = 'removed', updated_at = now()
      WHERE g.tenant_id = br_tenant() AND g.message_id = p_message AND g.state = 'waiting';
  END $$;

-- May an answer to this message be spoken: the channel lets its Agents start by themselves, or the chain began with a
-- person's own message there that still stands (as 178 br_post_agent_message asks for a question). Plain, inside the
-- definers only.
CREATE FUNCTION br_a2a_speak_started(p_tenant text, p_message text) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_root record;
BEGIN
  WITH RECURSIVE up AS (
    SELECT m.id, m.reply_to, m.task_id, m.author_id, m.channel_id, 1 AS hop FROM messages m
      WHERE m.tenant_id = p_tenant AND m.id = p_message
    UNION ALL
    SELECT p.id, p.reply_to, p.task_id, p.author_id, p.channel_id, up.hop + 1 FROM messages p
      JOIN up ON p.tenant_id = p_tenant AND p.id = up.reply_to WHERE up.hop < 4)
  SELECT up.task_id, up.author_id, up.channel_id, k.origin, h.parent_task_id, h.body AS handoff INTO v_root
    FROM up JOIN agent_tasks k ON k.tenant_id = p_tenant AND k.id = up.task_id
      JOIN handoffs h ON h.tenant_id = k.tenant_id AND h.id = k.handoff_id
    WHERE up.reply_to IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN coalesce((SELECT c.agent_auto_speak FROM channels c WHERE c.tenant_id = p_tenant AND c.id = v_root.channel_id),
      false)
    OR (v_root.origin = 'person' AND v_root.parent_task_id IS NULL
      AND v_root.handoff -> 'chain' -> 0 ->> 'kind' = 'user' AND v_root.handoff -> 'chain' -> 0 ->> 'id' = v_root.author_id
      AND EXISTS (SELECT FROM messages m WHERE m.tenant_id = p_tenant AND m.channel_id = v_root.channel_id
        AND m.id = v_root.handoff -> 'entry' ->> 'message_id' AND m.kind = 'user' AND m.author_id = v_root.author_id
        AND m.deleted_at IS NULL));
END $$;
REVOKE ALL ON FUNCTION br_a2a_speak_started(text, text) FROM PUBLIC;

-- The owner of the Agent (the caller) approves its held reply: checked again, then the text takes the place of the fixed
-- sentence in the same message. Counted as a reply when the question still waits for the merged run, late otherwise. A
-- refusal leaves everything as it was; an archived channel takes no text. Locks the channel before the message, as
-- br_post_agent_reply does. p_mentions: the people the text names, counted for the Agent as a posted reply's are
-- (br_count_agent_mentions, over a limit: program_limit_exceeded); a merged run's text the same way. That function takes
-- a running task only, so the task, which waits on the held reply's card, is set to running for it and back in the same
-- call; a task that does not wait there takes no text.
CREATE FUNCTION br_release_agent_held(p_message_id text, p_body text, p_edited boolean, p_mentions integer) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_user text := br_user();
  v_archived boolean;
  v_held record;
  v_merged_run boolean;
  v_reason text;
  v_state text;
  v_late boolean := false;
BEGIN
  SELECT c.archived INTO v_archived FROM channels c JOIN messages m ON m.tenant_id = c.tenant_id AND m.channel_id = c.id
    WHERE c.tenant_id = v_tenant AND m.id = p_message_id AND m.kind = 'agent_message' AND m.agent_owner_id = v_user
    FOR NO KEY UPDATE OF c;
  SELECT m.id, m.channel_id, m.task_id, m.agent_id, m.reply_to, m.agent_lock, m.deleted_at, k.origin_user_id
    INTO v_held
    FROM messages m JOIN agent_tasks k ON k.tenant_id = m.tenant_id AND k.id = m.task_id
    WHERE m.tenant_id = v_tenant AND m.id = p_message_id AND m.kind = 'agent_message' AND m.agent_owner_id = v_user
    FOR UPDATE OF m;
  IF v_tenant IS NULL OR v_user IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'not your held message' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_held.agent_lock IS NULL OR v_held.reply_to IS NULL OR v_held.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object('refused', 'reply_closed');
  END IF;
  IF btrim(coalesce(p_body, '')) = '' OR p_edited IS NULL OR v_held.origin_user_id IS DISTINCT FROM v_user THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  IF v_archived THEN
    RETURN jsonb_build_object('refused', 'channel_archived');
  END IF;
  -- Guests first, then who may ask whom and the levels, as at the claim (br_a2a_recheck, br_a2a_merge_recheck).
  v_merged_run := br_a2a_merged_group(v_tenant, v_held.task_id) IS NOT NULL;
  v_reason := CASE WHEN v_merged_run THEN br_a2a_merge_recheck(v_held.task_id) ELSE br_a2a_recheck(v_held.task_id) END;
  -- The question (removed), or the reply a merged run answers: what was removed takes no answer.
  IF v_reason = 'removed' OR EXISTS (SELECT FROM messages p WHERE p.tenant_id = v_tenant AND p.id = v_held.reply_to
      AND p.deleted_at IS NOT NULL) THEN
    v_reason := 'reply_closed';
  END IF;
  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('refused', v_reason);
  END IF;
  IF coalesce((SELECT a.paused FROM br_a2a_target(v_held.agent_id, v_held.channel_id) a), true) THEN
    RETURN jsonb_build_object('refused', 'agent_paused');
  END IF;
  IF NOT br_a2a_speak_started(v_tenant, v_held.reply_to) THEN
    RETURN jsonb_build_object('refused', 'auto_speak_off');
  END IF;
  UPDATE messages SET body = left(btrim(p_body), 10000), agent_lock = NULL, agent_released_by = v_user,
      agent_released_at = now(), agent_release_edited = p_edited
    WHERE tenant_id = v_tenant AND id = v_held.id;
  IF NOT v_merged_run THEN
    PERFORM FROM agent_ask_groups g WHERE g.tenant_id = v_tenant AND g.message_id = v_held.reply_to FOR UPDATE;
    SELECT t.state INTO v_state FROM agent_message_targets t
      WHERE t.tenant_id = v_tenant AND t.message_id = v_held.reply_to AND t.reply_task_id = v_held.task_id FOR UPDATE;
    v_late := v_state IS DISTINCT FROM 'held' OR NOT EXISTS (SELECT FROM agent_ask_groups g
      WHERE g.tenant_id = v_tenant AND g.message_id = v_held.reply_to AND g.merged_task_id IS NULL);
    IF v_state = 'held' THEN
      UPDATE agent_message_targets SET state = CASE WHEN v_late THEN 'late' ELSE 'replied' END, updated_at = now()
        WHERE tenant_id = v_tenant AND message_id = v_held.reply_to AND reply_task_id = v_held.task_id;
    END IF;
    IF NOT v_late THEN
      UPDATE agent_ask_groups g SET replied = g.replied + 1
        WHERE g.tenant_id = v_tenant AND g.message_id = v_held.reply_to AND g.merged_task_id IS NULL;
    END IF;
  END IF;
  UPDATE agent_tasks SET status = 'running'
    WHERE tenant_id = v_tenant AND id = v_held.task_id AND status = 'awaiting_decision';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not your held message' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM br_count_agent_mentions(v_held.task_id, p_mentions);
  UPDATE agent_tasks SET status = 'awaiting_decision' WHERE tenant_id = v_tenant AND id = v_held.task_id;
  RETURN jsonb_build_object('message_id', v_held.id, 'channel_id', v_held.channel_id, 'reply_to', v_held.reply_to,
    'task_id', v_held.task_id, 'late', v_late);
END $$;

-- How many Agents a message asked, how many answered or are held, and whether it is closed; for a member of the channel.
CREATE FUNCTION br_ask_summary(p_message_id text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('expected', g.expected, 'replied', g.replied,
      'held', (SELECT count(*) FROM agent_message_targets t
        WHERE t.tenant_id = g.tenant_id AND t.message_id = g.message_id AND t.state = 'held'),
      'deadline_at', g.deadline_at, 'closed', g.merged_task_id IS NOT NULL OR g.stopped_at IS NOT NULL)
    FROM messages m JOIN agent_ask_groups g ON g.tenant_id = m.tenant_id AND g.id = m.ask_group_id
    WHERE m.tenant_id = br_tenant() AND m.id = p_message_id AND m.deleted_at IS NULL
      AND EXISTS (SELECT FROM channel_members cm
        WHERE cm.tenant_id = m.tenant_id AND cm.channel_id = m.channel_id AND cm.user_id = br_user()) $$;

REVOKE ALL ON FUNCTION br_a2a_merge_recheck(text), br_post_agent_reply(text, text, boolean, text, text),
  br_a2a_group_tenants(), br_a2a_expire_groups(), br_a2a_asks_cancelled(text[]),
  br_release_agent_held(text, text, boolean, integer), br_ask_summary(text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_a2a_merge_recheck(text), br_post_agent_reply(text, text, boolean, text, text),
  br_a2a_expire_groups(), br_a2a_asks_cancelled(text[]), br_release_agent_held(text, text, boolean, integer),
  br_ask_summary(text) TO brain_ripple_app;
GRANT EXECUTE ON FUNCTION br_a2a_group_tenants() TO brain_ripple_sync;

-- The held reply a decision card is about. A card names one only for the task that wrote it, while it is still locked.
ALTER TABLE decision_cards ADD COLUMN held_message_id text
  CHECK (held_message_id IS NULL OR held_message_id ~ '^msg_[0-9a-f-]{36}$');
CREATE POLICY decision_card_held_reply ON decision_cards AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (decision_cards.tenant_id = br_tenant() AND (held_message_id IS NULL OR EXISTS (SELECT FROM messages m
    WHERE m.tenant_id = decision_cards.tenant_id AND m.id = decision_cards.held_message_id
      AND m.task_id = decision_cards.task_id AND m.agent_lock IS NOT NULL AND m.agent_released_at IS NULL)));
