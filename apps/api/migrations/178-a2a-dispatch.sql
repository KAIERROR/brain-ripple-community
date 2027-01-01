
-- The W-1 answer for one asked Agent: NULL (may answer), 'not_usable' or 'not_accepting'. Plain, not a definer: it runs
-- inside the two definers below only (REVOKE ALL FROM PUBLIC, no grant). A company Agent gives NULL here; its use
-- level is the caller's question.
CREATE FUNCTION br_a2a_w1(p_tenant text, p_asker text, p_speaker text, p_agent text, p_channel text) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_agent record;
  v_level text;
BEGIN
  SELECT a.kind, a.owner_id, a.accept_agent_questions INTO v_agent
    FROM agents a WHERE a.tenant_id = p_tenant AND a.id = p_agent;
  IF NOT FOUND OR v_agent.owner_id IS NULL OR p_agent = p_speaker THEN
    RETURN 'not_usable';
  END IF;
  IF v_agent.kind = 'staff' AND v_agent.owner_id <> p_asker THEN
    RETURN 'not_usable';
  END IF;
  SELECT c.data_level INTO v_level FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel;
  IF NOT FOUND THEN
    RETURN 'not_usable';
  END IF;
  -- (c) both active members of the company: a "member" row and a tier (removal deletes both; there is no suspended
  -- state). The owner is read from the Agent row just now, so "still the owner" is this same read.
  IF (SELECT count(*) FROM "member" m JOIN member_tiers t ON t.tenant_id = m."organizationId" AND t.user_id = m."userId"
      WHERE m."organizationId" = p_tenant AND m."userId" IN (p_asker, v_agent.owner_id))
      <> (CASE WHEN p_asker = v_agent.owner_id THEN 1 ELSE 2 END) THEN
    RETURN 'not_usable';
  END IF;
  -- Each reads the channel's level (a member added later is not held to it).
  IF EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id IN (p_asker, v_agent.owner_id)
      AND br_data_level_rank(br_tier_max_level(t.tier)) < br_data_level_rank(v_level)) THEN
    RETURN 'not_usable';
  END IF;
  -- (b) both members of the channel.
  IF (SELECT count(*) FROM channel_members cm WHERE cm.tenant_id = p_tenant AND cm.channel_id = p_channel
      AND cm.user_id IN (p_asker, v_agent.owner_id)) <> (CASE WHEN p_asker = v_agent.owner_id THEN 1 ELSE 2 END) THEN
    RETURN 'not_usable';
  END IF;
  -- (a) only now, so not_accepting tells nothing to someone outside the channel or the company.
  IF v_agent.kind = 'personal' AND v_agent.owner_id <> p_asker AND NOT v_agent.accept_agent_questions THEN
    RETURN 'not_accepting';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION br_a2a_w1(text, text, text, text, text) FROM PUBLIC;

-- SF-3: the highest level a reply task may hold: the lowest of the asker's tier ceiling, the owner's, the channel floor
-- (every member's tier, the channel's level, internal for a public channel: br_channel_floor) and the asking task's
-- level. A channel the caller cannot read gives public. Plain, inside the definers only.
CREATE FUNCTION br_a2a_ceiling(p_tenant text, p_asker text, p_owner text, p_channel text, p_level text) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT (ARRAY['public', 'internal', 'confidential', 'secret'])[least(
      coalesce((SELECT br_data_level_rank(br_tier_max_level(t.tier)) FROM member_tiers t
        WHERE t.tenant_id = p_tenant AND t.user_id = p_asker), 1),
      coalesce((SELECT br_data_level_rank(br_tier_max_level(t.tier)) FROM member_tiers t
        WHERE t.tenant_id = p_tenant AND t.user_id = p_owner), 1),
      coalesce(br_data_level_rank(br_channel_floor(p_channel)), 1),
      coalesce(br_data_level_rank(p_level), 1))] $$;
REVOKE ALL ON FUNCTION br_a2a_ceiling(text, text, text, text, text) FROM PUBLIC;

-- W-4, the pair half of br_count_agent_usage (migration 119; its file is not changed): the asker and each other owner
-- among the asked Agents that may answer, every company Agent in one '@company' pool (also one the asker made), today
-- (10) and this hour (5), one count per owner, under the counter rows'
-- locks in a fixed order (owner, then window); past a limit it raises program_limit_exceeded with DETAIL daily_limit or
-- hourly_limit. Plain, inside br_post_agent_message only, after W-1.
CREATE FUNCTION br_a2a_count_pairs(p_tenant text, p_asker text, p_agents text[]) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_day timestamptz := date_trunc('day', now() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei';
  v_hour timestamptz := date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_count integer;
  r record;
BEGIN
  FOR r IN
    SELECT o.owner_id, w.kind, w.start, w.cap
    FROM (SELECT DISTINCT CASE WHEN a.kind = 'team' THEN '@company' ELSE a.owner_id END AS owner_id
        FROM agents a WHERE a.tenant_id = p_tenant
        AND a.id = ANY (coalesce(p_agents, '{}')) AND (a.kind = 'team' OR a.owner_id <> p_asker)) o
      CROSS JOIN (VALUES ('day', v_day, 10), ('hour', v_hour, 5)) AS w (kind, start, cap)
    ORDER BY o.owner_id, w.kind
  LOOP
    INSERT INTO agent_usage_counters AS c (tenant_id, subject_kind, subject_id, window_start, window_kind, owner_id, count)
      VALUES (p_tenant, 'asker_pair', p_asker || '>' || r.owner_id, r.start, r.kind, p_asker, 1)
      ON CONFLICT (tenant_id, subject_kind, subject_id, window_start, window_kind) DO UPDATE SET count = c.count + 1
      RETURNING c.count INTO v_count;
    IF v_count > r.cap THEN
      RAISE EXCEPTION 'agent message limit reached (asker_pair %)', r.kind
        USING ERRCODE = 'program_limit_exceeded', DETAIL = CASE r.kind WHEN 'day' THEN 'daily_limit' ELSE 'hourly_limit' END;
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION br_a2a_count_pairs(text, text, text[]) FROM PUBLIC;

CREATE FUNCTION br_post_agent_message(p_task_id text, p_body text, p_expects_reply boolean, p_targets text[],
    p_company_allowed text[]) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_asker text := br_user();
  v_task record;
  v_entry jsonb;
  v_channel text;
  v_archived boolean;
  v_topic text;
  v_speaker record;
  v_target record;
  v_found record;
  v_reason text;
  v_ceiling text;
  v_passing text[] := '{}';
  v_results jsonb := '[]';
  v_first_refusal text;
  v_detail text;
  v_message text;
  v_seq bigint;
  v_handoff text;
  v_reply text;
  v_request text;
  v_body jsonb;
  v_now text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  r jsonb;
BEGIN
  SELECT k.id, k.agent_id, k.status, k.origin, k.data_level, h.body AS handoff, h.parent_task_id INTO v_task
    FROM agent_tasks k JOIN handoffs h ON h.tenant_id = k.tenant_id AND h.id = k.handoff_id
    WHERE k.tenant_id = v_tenant AND k.id = p_task_id AND k.origin_user_id = v_asker
    FOR UPDATE OF k;
  IF v_tenant IS NULL OR v_asker IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'not your task' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_entry := v_task.handoff -> 'entry';
  IF v_task.status <> 'running' OR v_task.origin = 'a2a' OR v_entry IS NULL OR v_entry ->> 'kind' <> 'channel'
      OR btrim(coalesce(p_body, '')) = '' THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  v_channel := v_entry ->> 'channel_id';
  v_topic := left(coalesce(nullif(btrim(v_entry ->> 'topic'), ''), 'Agent'), 60);
  IF br_channel_has_guest(v_channel) THEN
    RETURN jsonb_build_object('refused', 'guest_present');
  END IF;
  IF NOT coalesce((SELECT c.agent_auto_speak FROM channels c WHERE c.tenant_id = v_tenant AND c.id = v_channel), false)
      AND NOT (v_task.origin = 'person' AND v_task.parent_task_id IS NULL
        AND v_task.handoff -> 'chain' -> 0 ->> 'kind' = 'user' AND v_task.handoff -> 'chain' -> 0 ->> 'id' = v_asker
        AND EXISTS (SELECT FROM messages m WHERE m.tenant_id = v_tenant AND m.channel_id = v_channel
          AND m.id = v_entry ->> 'message_id' AND m.kind = 'user' AND m.author_id = v_asker
          AND m.deleted_at IS NULL)) THEN
    RETURN jsonb_build_object('refused', 'auto_speak_off');
  END IF;
  SELECT * INTO v_speaker FROM br_a2a_target(v_task.agent_id, v_channel);
  IF NOT FOUND THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  IF v_speaker.paused THEN
    RETURN jsonb_build_object('refused', 'agent_paused');
  END IF;
  -- maxFanOut (the contract's limit; 119's trigger is the second guard).
  IF (SELECT count(DISTINCT x) FROM unnest(coalesce(p_targets, '{}')) AS x) > 5 THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  -- Every message takes the channel's row before the counters: an archive committed first is seen here, a later one
  -- waits, and an archived channel gets no message and no count.
  SELECT c.archived INTO v_archived FROM channels c WHERE c.tenant_id = v_tenant AND c.id = v_channel FOR NO KEY UPDATE;
  IF coalesce(v_archived, true) THEN
    RETURN jsonb_build_object('refused', 'channel_archived');
  END IF;
  IF cardinality(coalesce(p_targets, '{}')) > 0 THEN
    IF (SELECT count(*) FROM messages m WHERE m.tenant_id = v_tenant AND m.channel_id = v_channel AND m.topic = v_topic
        AND m.kind = 'agent_message'
        AND (m.expects_reply OR EXISTS (SELECT FROM agent_message_targets t WHERE t.tenant_id = m.tenant_id
          AND t.message_id = m.id AND t.reply_task_id IS NOT NULL))
        AND m.seq > coalesce((SELECT max(p.seq) FROM messages p WHERE p.tenant_id = m.tenant_id
          AND p.channel_id = m.channel_id AND p.topic = m.topic AND p.kind = 'user'), 0)) >= 3 THEN
      RETURN jsonb_build_object('refused', 'thread_limit');
    END IF;
  END IF;
  BEGIN
    PERFORM br_count_agent_usage(p_task_id, '{}');
  EXCEPTION WHEN program_limit_exceeded THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    RETURN jsonb_build_object('refused', CASE WHEN v_detail = 'hourly_limit' THEN 'hourly_limit' ELSE 'daily_limit' END);
  END;

  FOR v_target IN
    SELECT x.id, min(x.ord) AS ord FROM unnest(coalesce(p_targets, '{}')) WITH ORDINALITY AS x (id, ord)
    GROUP BY x.id ORDER BY min(x.ord)
  LOOP
    v_reason := br_a2a_w1(v_tenant, v_asker, v_task.agent_id, v_target.id, v_channel);
    SELECT a.kind, a.owner_id, a.paused INTO v_found FROM br_a2a_target(v_target.id, v_channel) a;
    IF v_reason IS NULL AND v_found.kind IS NULL THEN
      v_reason := 'not_usable';
    END IF;
    -- A company Agent: the asker's own use level (assign or more), asked by the API.
    IF v_reason IS NULL AND v_found.kind = 'team' AND NOT v_target.id = ANY (coalesce(p_company_allowed, '{}')) THEN
      v_reason := 'not_usable';
    END IF;
    IF v_reason IS NULL AND v_found.paused THEN
      v_reason := 'agent_paused';
    END IF;
    v_ceiling := CASE WHEN v_reason IS NULL THEN
      br_a2a_ceiling(v_tenant, v_asker, v_found.owner_id, v_channel, v_task.data_level) END;
    IF v_reason IS NULL THEN
      v_passing := v_passing || v_target.id;
    ELSIF v_first_refusal IS NULL THEN
      v_first_refusal := v_reason;
    END IF;
    v_results := v_results || jsonb_build_object('agent_id', v_target.id,
      'owner_id', CASE WHEN v_reason = 'not_usable' THEN NULL ELSE v_found.owner_id END,
      'decision', CASE WHEN v_reason IS NULL THEN 'allowed' ELSE 'refused' END, 'reason', v_reason,
      'ceiling', v_ceiling);
  END LOOP;
  -- Every asked Agent refused: nothing is posted.
  IF cardinality(coalesce(p_targets, '{}')) > 0 AND cardinality(v_passing) = 0 THEN
    RETURN jsonb_build_object('refused', v_first_refusal, 'targets', v_results);
  END IF;

  -- W-4, the pairs, for the Agents that may answer only, under their row locks; past a limit nothing of this message
  -- stays (the asking side's counts above do).
  BEGIN
    PERFORM br_a2a_count_pairs(v_tenant, v_asker, v_passing);
  EXCEPTION WHEN program_limit_exceeded THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    RETURN jsonb_build_object('refused', CASE WHEN v_detail = 'hourly_limit' THEN 'hourly_limit' ELSE 'daily_limit' END,
      'targets', v_results);
  END;

  v_message := 'msg_' || gen_random_uuid();
  UPDATE channels SET last_seq = last_seq + 1 WHERE tenant_id = v_tenant AND id = v_channel RETURNING last_seq INTO v_seq;
  INSERT INTO messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id, expects_reply,
      depth)
    VALUES (v_message, v_tenant, v_channel, v_seq, v_topic, left(btrim(p_body), 10000), v_asker, 'agent_message',
      v_task.agent_id, v_task.id, coalesce(p_expects_reply, true) AND cardinality(v_passing) > 0, 1);

  -- In Agent id order: br_refresh_agent_status locks each asked Agent's row, so two messages that ask the same
  -- Agents in another order wait for each other instead of deadlocking. The answer below keeps the order asked.
  FOR r IN SELECT value FROM jsonb_array_elements(v_results) ORDER BY value ->> 'agent_id' COLLATE "C" LOOP
    IF r ->> 'decision' = 'allowed' THEN
      v_handoff := 'hnd_' || gen_random_uuid();
      v_reply := 'tsk_' || gen_random_uuid();
      v_request := 'req_' || gen_random_uuid();
      v_body := jsonb_build_object('version', 1, 'id', v_handoff, 'tenant_id', v_tenant,
        'origin_user_id', r ->> 'owner_id',
        'chain', jsonb_build_array(jsonb_build_object('kind', 'user', 'id', r ->> 'owner_id'),
          jsonb_build_object('kind', 'agent', 'id', r ->> 'agent_id')),
        'hop', 1, 'to_agent_id', r ->> 'agent_id', 'action_level', 'A0', 'data_level', r ->> 'ceiling',
        'task', jsonb_build_object('title', '回答其他 Agent 的提問', 'instructions', left(btrim(p_body), 8000),
          'expected_output', ''),
        'context', jsonb_build_object('message_ids', '[]'::jsonb, 'source_ids', '[]'::jsonb),
        'entry', jsonb_build_object('kind', 'channel', 'channel_id', v_channel, 'topic', v_topic, 'message_id', v_message),
        'parent_task_id', NULL, 'request_id', v_request, 'created_at', v_now);
      INSERT INTO handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body)
        VALUES (v_handoff, v_tenant, r ->> 'owner_id', r ->> 'agent_id', 1, NULL, v_body);
      INSERT INTO agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
          request_id, origin, work_origin, a2a_asker_id, a2a_message_id, a2a_data_ceiling)
        VALUES (v_reply, v_tenant, v_handoff, r ->> 'agent_id', r ->> 'owner_id', 'queued', 'bridge', r ->> 'ceiling',
          v_request, 'a2a', 'a2a', v_asker, v_message, r ->> 'ceiling');
      INSERT INTO agent_message_targets (tenant_id, message_id, agent_id, owner_id, reply_task_id, state)
        VALUES (v_tenant, v_message, r ->> 'agent_id', r ->> 'owner_id', v_reply, 'waiting');
      PERFORM br_refresh_agent_status(r ->> 'agent_id');
    ELSIF r ->> 'reason' <> 'not_usable' THEN
      INSERT INTO agent_message_targets (tenant_id, message_id, agent_id, owner_id, state, refused_reason)
        VALUES (v_tenant, v_message, r ->> 'agent_id', r ->> 'owner_id', 'refused', r ->> 'reason');
    END IF;
  END LOOP;
  RETURN jsonb_build_object('message_id', v_message, 'channel_id', v_channel, 'targets', (
    SELECT coalesce(jsonb_agg(x.value || coalesce((SELECT jsonb_build_object('reply_task_id', t.reply_task_id)
        FROM agent_message_targets t WHERE t.tenant_id = v_tenant AND t.message_id = v_message
          AND t.agent_id = x.value ->> 'agent_id' AND t.reply_task_id IS NOT NULL), '{}') ORDER BY x.ordinality), '[]')
    FROM jsonb_array_elements(v_results) WITH ORDINALITY AS x));
END $$;

CREATE FUNCTION br_a2a_recheck(p_task_id text) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_owner text := br_user();
  v_task record;
  v_reason text;
BEGIN
  SELECT k.agent_id, k.a2a_asker_id, k.a2a_data_ceiling, m.channel_id, m.agent_id AS speaker, a.owner_id,
      m.deleted_at IS NOT NULL AS removed
    INTO v_task
    FROM agent_tasks k
      JOIN messages m ON m.tenant_id = k.tenant_id AND m.id = k.a2a_message_id
      JOIN agents a ON a.tenant_id = k.tenant_id AND a.id = k.agent_id
    WHERE k.tenant_id = v_tenant AND k.id = p_task_id AND k.origin = 'a2a' AND k.origin_user_id = v_owner;
  IF v_tenant IS NULL OR v_owner IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'not your task' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_task.owner_id IS DISTINCT FROM v_owner THEN
    RETURN 'not_usable';
  END IF;
  IF v_task.removed THEN
    RETURN 'removed';
  END IF;
  IF br_channel_has_guest(v_task.channel_id) THEN
    RETURN 'guest_present';
  END IF;
  v_reason := br_a2a_w1(v_tenant, v_task.a2a_asker_id, v_task.speaker, v_task.agent_id, v_task.channel_id);
  IF v_reason IS NOT NULL THEN
    RETURN v_reason;
  END IF;
  IF (SELECT a.paused FROM br_a2a_target(v_task.agent_id, v_task.channel_id) a) THEN
    RETURN 'agent_paused';
  END IF;
  IF br_data_level_rank(br_a2a_ceiling(v_tenant, v_task.a2a_asker_id, v_owner, v_task.channel_id, 'secret'))
      < br_data_level_rank(v_task.a2a_data_ceiling) THEN
    RETURN 'level';
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION br_a2a_refuse(p_task_id text, p_reason text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  UPDATE agent_message_targets g SET state = 'refused', refused_reason = p_reason, updated_at = now()
    FROM agent_tasks k
    WHERE k.tenant_id = br_tenant() AND k.id = p_task_id AND k.origin = 'a2a' AND k.origin_user_id = br_user()
      AND k.status = 'failed' AND k.error_kind = 'permission'
      AND g.tenant_id = k.tenant_id AND g.reply_task_id = k.id AND g.state = 'waiting';
  RETURN FOUND;
END $$;

CREATE FUNCTION br_a2a_question_removed(p_message text) RETURNS TABLE (task_id text, origin_user_id text, agent_id text, was text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() THEN
      RAISE EXCEPTION 'core members only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id, t.status FROM agent_tasks t JOIN messages m ON m.tenant_id = t.tenant_id AND m.id = t.a2a_message_id
        WHERE t.tenant_id = br_tenant() AND t.a2a_message_id = p_message AND t.origin = 'a2a' AND m.deleted_at IS NOT NULL
        AND t.status = ANY (br_open_task_statuses())
        ORDER BY t.id FOR UPDATE OF t
    ), ended AS (
      UPDATE agent_tasks t SET status = 'cancelled', error_kind = 'rejected', error_message = '這個提問已被移除，不用回答。',
          updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
        FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
        RETURNING t.tenant_id, t.id, t.origin_user_id, t.agent_id, o.status AS was
    ), unanswered AS (
      UPDATE agent_message_targets g SET state = 'refused', refused_reason = 'removed', updated_at = now()
        FROM ended e WHERE g.tenant_id = e.tenant_id AND g.reply_task_id = e.id AND g.state = 'waiting'
    )
    SELECT e.id, e.origin_user_id, e.agent_id, e.was FROM ended e ORDER BY e.id;
  END $$;

REVOKE ALL ON FUNCTION br_post_agent_message(text, text, boolean, text[], text[]), br_a2a_recheck(text),
  br_a2a_refuse(text, text), br_a2a_question_removed(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_post_agent_message(text, text, boolean, text[], text[]), br_a2a_recheck(text),
  br_a2a_refuse(text, text), br_a2a_question_removed(text) TO brain_ripple_app;

-- Acceptance 16: the emergency stop also ends the questions whose reply task it stops: the asked Agent's row becomes
-- refused (stopped) in the same statement, so the asking side does not wait for an answer that will not come. The two
-- functions are otherwise as 057 (br_stop_mine) and 164 (br_stop_tenant, with br_open_task_statuses()) left them.
CREATE OR REPLACE FUNCTION br_stop_mine() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL THEN RAISE EXCEPTION 'session required' USING ERRCODE = '42501'; END IF;
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'core tier required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold')
        AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))
        ORDER BY t.id FOR UPDATE
    ), stopped AS (
      UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
          updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
        FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
        RETURNING t.tenant_id, t.id, t.origin_user_id, t.agent_id
    ), unanswered AS (
      UPDATE agent_message_targets g SET state = 'refused', refused_reason = 'stopped', updated_at = now()
        FROM stopped s WHERE g.tenant_id = s.tenant_id AND g.reply_task_id = s.id AND g.state = 'waiting'
    )
    SELECT s.id, s.origin_user_id, s.agent_id FROM stopped s;
  END $$;

CREATE OR REPLACE FUNCTION br_stop_tenant() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'tenant admin required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status = ANY (br_open_task_statuses())
        ORDER BY t.id FOR UPDATE
    ), stopped AS (
      UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
          updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
        FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
        RETURNING t.tenant_id, t.id, t.origin_user_id, t.agent_id
    ), unanswered AS (
      UPDATE agent_message_targets g SET state = 'refused', refused_reason = 'stopped', updated_at = now()
        FROM stopped s WHERE g.tenant_id = s.tenant_id AND g.reply_task_id = s.id AND g.state = 'waiting'
    )
    SELECT s.id, s.origin_user_id, s.agent_id FROM stopped s;
  END $$;

ALTER TABLE messages
  ADD COLUMN agent_lock text,
  ADD CONSTRAINT messages_agent_lock CHECK (agent_lock IS NULL OR (kind = 'agent_message'
    AND agent_lock IN ('account', 'money', 'permission', 'commitment', 'people_and_legal', 'unclassified')
    AND expects_reply IS FALSE AND reply_to IS NULL));

CREATE FUNCTION br_post_agent_held(p_task_id text, p_lock text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_asker text := br_user();
  v_task record;
  v_entry jsonb;
  v_channel text;
  v_label text;
  v_message text;
  v_seq bigint;
BEGIN
  v_label := CASE p_lock WHEN 'account' THEN '帳號或驗證碼' WHEN 'money' THEN '金額' WHEN 'permission' THEN '權限'
    WHEN 'commitment' THEN '承諾' WHEN 'people_and_legal' THEN '人事法務' WHEN 'unclassified' THEN '需要確認的內容' END;
  IF v_label IS NULL THEN
    RAISE EXCEPTION 'unknown lock' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT k.id, k.agent_id, k.status, k.origin, h.body AS handoff INTO v_task
    FROM agent_tasks k JOIN handoffs h ON h.tenant_id = k.tenant_id AND h.id = k.handoff_id
    WHERE k.tenant_id = v_tenant AND k.id = p_task_id AND k.origin_user_id = v_asker
    FOR UPDATE OF k;
  IF v_tenant IS NULL OR v_asker IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'not your task' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_entry := v_task.handoff -> 'entry';
  IF v_task.status <> 'awaiting_decision' OR v_task.origin = 'a2a' OR v_entry IS NULL
      OR v_entry ->> 'kind' <> 'channel' OR NOT EXISTS (SELECT FROM decision_cards c WHERE c.tenant_id = v_tenant
        AND c.task_id = p_task_id AND c.status = 'pending' AND c.speech_draft IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  v_channel := v_entry ->> 'channel_id';
  IF br_channel_has_guest(v_channel) THEN
    RETURN NULL;
  END IF;
  v_message := 'msg_' || gen_random_uuid();
  UPDATE channels SET last_seq = last_seq + 1 WHERE tenant_id = v_tenant AND id = v_channel AND NOT archived
    RETURNING last_seq INTO v_seq;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  INSERT INTO messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id, expects_reply,
      depth, agent_lock)
    VALUES (v_message, v_tenant, v_channel, v_seq, left(coalesce(nullif(btrim(v_entry ->> 'topic'), ''), 'Agent'), 60),
      '這題涉及' || v_label || '，我不能自動回。已請負責人確認', v_asker, 'agent_message', v_task.agent_id, v_task.id,
      false, 1, p_lock);
  RETURN v_message;
END $$;

REVOKE ALL ON FUNCTION br_post_agent_held(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_post_agent_held(text, text) TO brain_ripple_app;

ALTER POLICY channel_file_attach ON channel_files
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND br_channel_role(tenant_id, channel_id) IS NOT NULL
    AND EXISTS (SELECT FROM messages m WHERE m.tenant_id = channel_files.tenant_id AND m.id = channel_files.message_id
      AND m.channel_id = channel_files.channel_id AND m.author_id = br_user() AND m.deleted_at IS NULL
      AND m.kind = 'user'));

