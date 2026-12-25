-- Fixed questions about a work item, from one Agent to another.
-- - The Agent picks a code and an item id; the server writes every word from the row it reads. Four questions are
--   answered at once, in the same transaction, by the server: no reply task, no ask group, no model. ask_blocked and
--   ask_verified wait for the asked Agent like any Agent message, and its free text always goes to its owner's card.
-- - Who may ask whom, the channel switch, guests, pauses and the thread limit are br_post_agent_message's (178), which is
--   not changed and not copied: br_post_agent_ask runs it in a block it always rolls back and reads its answer.
-- - A question the speech check held keeps the Agents it asks on its card (ask_agent_ids); the owner's approval posts it
--   through the same function, which checks each Agent again.
-- - Lock order as in 178 and 195: task, channel, card, counters. A four-question ask counts both sides, so the API takes
--   one advisory lock per company before the channel (lockAgentAsks), or two Agents asking each other would deadlock.
-- - A reply's source is its whole chain's: br_a2a_reply_started asks 195's own rule (br_a2a_speak_started), for the work
--   that answers a question still waiting for it.

-- ---- The new Bridge event ----------------------------------------------------------------------------------------
-- 150's list (the last one before this file) and 'agent_ask'.
ALTER TABLE task_events DROP CONSTRAINT task_events_type_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_type_check CHECK (type IN (
  'text', 'step', 'usage', 'action_request', 'handoff_request', 'engine_changed', 'text_delta', 'level_raise_request',
  'decision_request', 'agent_message', 'takeover_request', 'payment_request', 'dispatch_request', 'dispatch_accept',
  'dispatch_return', 'dispatch_transfer', 'dispatch_submit', 'dispatch_redispatch', 'dispatch_review',
  'dispatch_rollup_note', 'dispatch_update', 'agent_ask'));

-- ---- The mark on the message (chat.ts work_item_fact) ------------------------------------------------------------
-- Written by the definers below only: the API role inserts no Agent message (119 message_post_not_agent) and updates
-- body and edited_at alone. A row without reply_to is the question, with reply_to the server's answer. The owner id is
-- apart from the text, so the API can leave it out for a reader who may not read the item.
ALTER TABLE messages
  ADD COLUMN agent_ask text,
  ADD COLUMN agent_ask_owner_id text,
  ADD CONSTRAINT messages_agent_ask CHECK (agent_ask IS NULL OR (kind = 'agent_message' AND work_item_id IS NOT NULL
    AND agent_ask IN ('ask_progress', 'ask_status', 'ask_owner', 'ask_due', 'ask_blocked', 'ask_verified')
    AND (reply_to IS NULL OR agent_ask NOT IN ('ask_blocked', 'ask_verified')))),
  ADD CONSTRAINT messages_agent_ask_owner CHECK (agent_ask_owner_id IS NULL OR (agent_ask IS NOT DISTINCT FROM 'ask_owner'
    AND reply_to IS NOT NULL AND agent_ask_owner_id ~ '^usr_[A-Za-z0-9_-]{1,64}$'));

-- ---- The Agents a held question asks (a2a.ts ask_agent_ids) ------------------------------------------------------
-- Set once when the card opens (the app role's UPDATE grant stays the card's status and answer columns). Read by the
-- card's owner only: 034 decision_card_own and 128 decision_card_speech_owner cover the whole row.
ALTER TABLE decision_cards
  ADD COLUMN ask_agent_ids text[],
  ADD CONSTRAINT decision_cards_ask_agents CHECK (ask_agent_ids IS NULL OR (speech_draft IS NOT NULL
    AND held_message_id IS NULL AND cardinality(ask_agent_ids) BETWEEN 1 AND 5
    AND array_position(ask_agent_ids, NULL) IS NULL
    AND array_to_string(ask_agent_ids, ',') ~ '^agt_[A-Za-z0-9_-]{1,64}(,agt_[A-Za-z0-9_-]{1,64}){0,4}$'));

-- ---- What may be said about an item ------------------------------------------------------------------------------
-- The item as this person may exchange it in this channel, or no row: it exists in the company, its id is the server's
-- form, it is not public, the person's tier reads its level and everybody in the channel does too
-- (br_channel_floor). No exception for an item's own owner or creator: the channel reads the sentence, not only them.
-- One row for every "no", so the caller cannot tell them apart. due_date is the day in Taipei; owner_id only while the
-- owner is a current member (work_items.owner_id has no foreign key and may hold any text). Plain, inside definers.
CREATE FUNCTION br_agent_ask_item(p_tenant text, p_item text, p_reader text, p_channel text)
  RETURNS TABLE (item_id text, status text, due_date text, owner_id text, updated_at timestamptz)
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT w.id, w.status, to_char(w.due_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD'),
      CASE WHEN w.owner_id ~ '^usr_[A-Za-z0-9_-]{1,64}$' AND EXISTS (SELECT FROM member_tiers o
        WHERE o.tenant_id = w.tenant_id AND o.user_id = w.owner_id) THEN w.owner_id END,
      w.updated_at
    FROM work_items w JOIN member_tiers t ON t.tenant_id = w.tenant_id AND t.user_id = p_reader
    WHERE w.tenant_id = p_tenant AND w.id = p_item
      AND w.id ~ '^wi_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND w.data_level <> 'public'
      AND br_data_level_rank(w.data_level) <= br_data_level_rank(br_tier_max_level(t.tier))
      AND br_data_level_rank(w.data_level) <= br_data_level_rank(br_channel_floor(p_channel)) $$;

-- The six questions and the answers, word for word. NULL for anything not in the lists, and the
-- caller refuses. No title, name or description is ever put in: only the id, a word from this list and dates.
CREATE FUNCTION br_agent_ask_question(p_ask text, p_item text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT '請問工作項目 ' || p_item || CASE p_ask
      WHEN 'ask_progress' THEN ' 目前進度如何？'
      WHEN 'ask_status' THEN ' 的狀態是什麼？'
      WHEN 'ask_owner' THEN ' 的負責人是誰？'
      WHEN 'ask_due' THEN ' 預計何時完成？'
      WHEN 'ask_blocked' THEN ' 卡在哪裡？'
      WHEN 'ask_verified' THEN ' 驗證完成了嗎？' END $$;
CREATE FUNCTION br_agent_ask_answer(p_ask text, p_item text, p_status text, p_due text, p_owner text,
    p_updated timestamptz) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE p_ask
      WHEN 'ask_progress' THEN s.status || s.due
      WHEN 'ask_status' THEN s.status
      WHEN 'ask_due' THEN s.due
      WHEN 'ask_owner' THEN CASE WHEN p_owner IS NULL THEN '負責人不是目前的公司成員。'
        ELSE '工作項目 ' || p_item || ' 的負責人請看下方欄位。' END
    END || E'\n出處：工作項目 ' || p_item || '，最後更新 '
      || to_char(p_updated AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') || '（台北時間）'
    FROM (SELECT '工作項目 ' || p_item || ' 的狀態：' || CASE p_status WHEN 'open' THEN '待接'
          WHEN 'in_progress' THEN '進行中' WHEN 'waiting' THEN '等待中' WHEN 'in_review' THEN '待審'
          WHEN 'done' THEN '完成' WHEN 'cancelled' THEN '取消' END || '。' AS status,
        CASE WHEN p_due IS NULL THEN '沒有設定到期日。'
          ELSE '工作項目 ' || p_item || ' 的到期日：' || p_due || '。' END AS due) s $$;

-- The answering side of a four-question ask: the asked Agent today (15), its owner's pool today (30) and this hour
-- (10), the numbers and windows of 119 br_count_agent_usage, whose file is not changed and which counts the caller's
-- own task only. Past a limit it raises program_limit_exceeded with DETAIL daily_limit or hourly_limit. Plain, inside
-- br_post_agent_ask only, after the asker's counts and the pair's.
CREATE FUNCTION br_a2a_count_asked(p_tenant text, p_agent text) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_day timestamptz := date_trunc('day', now() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei';
  v_hour timestamptz := date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_count integer;
  r record;
BEGIN
  FOR r IN
    SELECT w.subject_kind, CASE w.subject_kind WHEN 'agent' THEN a.id ELSE p.pool END AS subject_id, w.kind, w.start,
      w.cap, CASE w.subject_kind WHEN 'agent' THEN a.owner_id ELSE p.pool END AS counted_for
    FROM agents a
      CROSS JOIN LATERAL (SELECT CASE WHEN a.kind = 'team' THEN '@company' ELSE a.owner_id END AS pool) p
      CROSS JOIN (VALUES (1, 'agent', 'day', v_day, 15), (2, 'owner', 'day', v_day, 30), (3, 'owner', 'hour', v_hour, 10))
        AS w (ord, subject_kind, kind, start, cap)
    WHERE a.tenant_id = p_tenant AND a.id = p_agent
    ORDER BY w.ord
  LOOP
    INSERT INTO agent_usage_counters AS c (tenant_id, subject_kind, subject_id, window_start, window_kind, owner_id, count)
      VALUES (p_tenant, r.subject_kind, r.subject_id, r.start, r.kind, r.counted_for, 1)
      ON CONFLICT (tenant_id, subject_kind, subject_id, window_start, window_kind) DO UPDATE SET count = c.count + 1
      RETURNING c.count INTO v_count;
    IF v_count > r.cap THEN
      RAISE EXCEPTION 'agent message limit reached (asked % %)', r.subject_kind, r.kind
        USING ERRCODE = 'program_limit_exceeded', DETAIL = CASE r.kind WHEN 'day' THEN 'daily_limit' ELSE 'hourly_limit' END;
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION br_agent_ask_item(text, text, text, text), br_agent_ask_question(text, text),
  br_agent_ask_answer(text, text, text, text, text, timestamptz), br_a2a_count_asked(text, text) FROM PUBLIC;

-- ---- The link ----------------------------------------------------------------------------------------------------
-- The one work item an Agent message names, as a message_object_refs row. 096's write rule (a person, their own
-- message) is not loosened; this writes only when the database itself finds all of it true: the caller's own task, an
-- Agent message of that task, in that task's channel, written in this transaction (created_at is the transaction's own
-- start, default now(), and the API role cannot write it), with no link yet, whose own work_item_id the caller may
-- exchange there. Type and id are the server's. false: nothing was written.
CREATE FUNCTION br_link_agent_message(p_task_id text, p_message_id text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_user text := br_user();
  v_item text;
BEGIN
  SELECT i.item_id INTO v_item
    FROM agent_tasks k
      JOIN handoffs h ON h.tenant_id = k.tenant_id AND h.id = k.handoff_id
      JOIN messages m ON m.tenant_id = k.tenant_id AND m.task_id = k.id
      CROSS JOIN LATERAL br_agent_ask_item(k.tenant_id, m.work_item_id, v_user, m.channel_id) i
    WHERE k.tenant_id = v_tenant AND k.id = p_task_id AND k.origin_user_id = v_user
      AND m.id = p_message_id AND m.kind = 'agent_message' AND m.deleted_at IS NULL
      AND m.channel_id = h.body -> 'entry' ->> 'channel_id'
      AND m.created_at = transaction_timestamp()
      AND NOT EXISTS (SELECT FROM message_object_refs r WHERE r.tenant_id = m.tenant_id AND r.scope = 'channel'
        AND r.message_id = m.id);
  IF v_item IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO message_object_refs (tenant_id, scope, message_id, ord, object_type, object_id)
    VALUES (v_tenant, 'channel', p_message_id, 0, 'work', v_item);
  RETURN true;
END $$;

-- ---- The question, and the server's answer ------------------------------------------------------------------------
-- A fixed question of the caller's own running task, in its channel. p_ask and p_work_item_id: NULL when the event's
-- were not one of the six codes or not an item id. p_company_allowed as in 178. Returns { refused[, targets] } or
-- { message_id, channel_id, targets, question[, answer] }; answer: { reply_message_id, body, work_item_id, as_of,
-- status, due_date, owner_id } for the four questions the server answers.
-- Refused by an archived channel, the switch, a guest, a pause, more than one Agent for those four, or the thread limit:
-- nothing is counted (as 178). Refused later (the item, the asked Agent, either side's quota): the asker's side counts
-- once, the message, the answer and the asked side's counts are gone. Over the asker's own quota nothing more is added.
-- Whatever was wrong with the item or its id, the answer is the same 'permission'.
CREATE FUNCTION br_post_agent_ask(p_task_id text, p_ask text, p_work_item_id text, p_targets text[],
    p_company_allowed text[]) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_asker text := br_user();
  v_auto boolean := coalesce(p_ask IN ('ask_progress', 'ask_status', 'ask_owner', 'ask_due'), false);
  v_task record;
  v_channel text;
  v_archived boolean;
  v_topic text;
  v_probe jsonb;
  v_targets jsonb;
  v_item record;
  v_question text;
  v_posted jsonb;
  v_owner text;
  v_body text;
  v_message text;
  v_reply text;
  v_seq bigint;
  v_detail text;
BEGIN
  SELECT k.id, k.agent_id, k.status, k.origin, h.body -> 'entry' AS entry INTO v_task
    FROM agent_tasks k JOIN handoffs h ON h.tenant_id = k.tenant_id AND h.id = k.handoff_id
    WHERE k.tenant_id = v_tenant AND k.id = p_task_id AND k.origin_user_id = v_asker
    FOR UPDATE OF k;
  IF v_tenant IS NULL OR v_asker IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'not your task' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_task.status <> 'running' OR v_task.origin = 'a2a' OR v_task.entry ->> 'kind' IS DISTINCT FROM 'channel'
      OR cardinality(coalesce(p_targets, '{}')) = 0 THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  -- The server answers one Agent's question at a time.
  IF v_auto AND (SELECT count(DISTINCT x) FROM unnest(p_targets) AS x) > 1 THEN
    RETURN jsonb_build_object('refused', 'fanout_limit');
  END IF;
  v_channel := v_task.entry ->> 'channel_id';
  -- br_post_agent_message's topic, so question, answer and the thread limit share one thread.
  v_topic := left(coalesce(nullif(btrim(v_task.entry ->> 'topic'), ''), 'Agent'), 60);
  -- Held to the end: the block below gives back the locks it takes, and two asks in one thread must count in turn.
  -- An archive that commits first is seen here.
  SELECT c.archived INTO v_archived FROM channels c WHERE c.tenant_id = v_tenant AND c.id = v_channel FOR NO KEY UPDATE;
  IF coalesce(v_archived, true) THEN
    RETURN jsonb_build_object('refused', 'channel_archived');
  END IF;

  -- Every rule of br_post_agent_message (switch, guests, pauses, thread limit, quotas) asked of itself, then taken back whole:
  -- what it wrote goes with the block, its answer stays in the variable. The text is never seen by anyone.
  BEGIN
    v_probe := br_post_agent_message(p_task_id, '進行中', true, p_targets, p_company_allowed);
    RAISE EXCEPTION 'asked only' USING ERRCODE = 'BR196';
  EXCEPTION WHEN SQLSTATE 'BR196' THEN NULL;
  END;
  -- Before the item: what stops the Agent from speaking here at all. 178 names targets once the asker was counted.
  IF NOT v_probe ? 'targets' AND v_probe ->> 'refused' IN ('permission', 'guest_present', 'auto_speak_off', 'agent_paused') THEN
    RETURN jsonb_build_object('refused', v_probe -> 'refused');
  END IF;
  v_targets := (SELECT coalesce(jsonb_agg(x.value - 'reply_task_id' ORDER BY x.ordinality), '[]')
    FROM jsonb_array_elements(coalesce(v_probe -> 'targets', '[]')) WITH ORDINALITY AS x);

  -- The item, as the asker may name it in this channel. The id in the sentence is the database's, not the event's.
  SELECT * INTO v_item FROM br_agent_ask_item(v_tenant, p_work_item_id, v_asker, v_channel);
  v_question := br_agent_ask_question(p_ask, v_item.item_id);
  IF v_question IS NULL THEN
    BEGIN
      PERFORM br_count_agent_usage(p_task_id, '{}');
    EXCEPTION WHEN program_limit_exceeded THEN NULL;
    END;
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  IF v_probe ? 'refused' THEN
    IF v_probe ? 'targets' THEN
      PERFORM br_count_agent_usage(p_task_id, '{}');
      RETURN jsonb_build_object('refused', v_probe -> 'refused', 'targets', v_targets);
    END IF;
    RETURN jsonb_build_object('refused', v_probe -> 'refused');
  END IF;

  IF NOT v_auto THEN
    -- ask_blocked, ask_verified: the same road as agent_message, with the server's sentence.
    v_posted := br_post_agent_message(p_task_id, v_question, true, p_targets, p_company_allowed);
    IF v_posted ? 'refused' THEN
      RETURN v_posted;
    END IF;
    UPDATE messages SET agent_ask = p_ask, work_item_id = v_item.item_id
      WHERE tenant_id = v_tenant AND id = v_posted ->> 'message_id';
    IF NOT br_link_agent_message(p_task_id, v_posted ->> 'message_id') THEN
      RAISE EXCEPTION 'the question could not be linked' USING ERRCODE = 'check_violation';
    END IF;
    RETURN v_posted || jsonb_build_object('question', v_question);
  END IF;

  PERFORM br_count_agent_usage(p_task_id, '{}');
  -- The facts are read once, as the asked Agent's owner may exchange them here, not as the asker.
  v_owner := (SELECT a.owner_id FROM br_a2a_target(p_targets[1], v_channel) a);
  SELECT * INTO v_item FROM br_agent_ask_item(v_tenant, v_item.item_id, v_owner, v_channel);
  v_body := br_agent_ask_answer(p_ask, v_item.item_id, v_item.status, v_item.due_date, v_item.owner_id, v_item.updated_at);
  IF v_body IS NULL THEN
    RETURN jsonb_build_object('refused', 'permission');
  END IF;
  BEGIN
    PERFORM br_a2a_count_pairs(v_tenant, v_asker, p_targets);
    PERFORM br_a2a_count_asked(v_tenant, p_targets[1]);
  EXCEPTION WHEN program_limit_exceeded THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    RETURN jsonb_build_object('refused', CASE WHEN v_detail = 'hourly_limit' THEN 'hourly_limit' ELSE 'daily_limit' END,
      'targets', v_targets);
  END;

  -- The question asks for a reply, so it counts as a round trip of the thread, but has no target: no task, no group.
  v_message := 'msg_' || gen_random_uuid();
  v_reply := 'msg_' || gen_random_uuid();
  UPDATE channels SET last_seq = last_seq + 2 WHERE tenant_id = v_tenant AND id = v_channel RETURNING last_seq INTO v_seq;
  INSERT INTO messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id, expects_reply,
      depth, work_item_id, agent_ask)
    VALUES (v_message, v_tenant, v_channel, v_seq - 1, v_topic, v_question, v_asker, 'agent_message', v_task.agent_id,
      v_task.id, true, 1, v_item.item_id, p_ask);
  -- The server's answer in the asked Agent's place. task_id must name a task: the asking one, no other exists.
  INSERT INTO messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id, expects_reply,
      reply_to, depth, work_item_id, agent_ask, agent_ask_owner_id)
    VALUES (v_reply, v_tenant, v_channel, v_seq, v_topic, v_body, v_owner, 'agent_message', p_targets[1], v_task.id,
      false, v_message, 2, v_item.item_id, p_ask, CASE WHEN p_ask = 'ask_owner' THEN v_item.owner_id END);
  IF NOT (br_link_agent_message(p_task_id, v_message) AND br_link_agent_message(p_task_id, v_reply)) THEN
    RAISE EXCEPTION 'the question could not be linked' USING ERRCODE = 'check_violation';
  END IF;
  -- item_level: the item's level, read here, for the API to raise the asking task to (or refuse, above the chain).
  RETURN jsonb_build_object('message_id', v_message, 'channel_id', v_channel, 'targets', v_targets,
    'item_level', (SELECT w.data_level FROM work_items w WHERE w.tenant_id = v_tenant AND w.id = v_item.item_id),
    'question', v_question, 'answer', jsonb_build_object('reply_message_id', v_reply, 'body', v_body,
      'work_item_id', v_item.item_id, 'status', v_item.status, 'due_date', v_item.due_date, 'owner_id', v_item.owner_id,
      'as_of', to_char(v_item.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
END $$;

-- ---- The owner approves a held question -----------------------------------------------------------------------------
-- The owner's text (p_body) as a new Agent message of the card's task, to the Agents the card holds and no others; 178
-- checks each again now (some refused: marked as any Agent message's; all refused: nothing is posted). p_mentions: the
-- people it names (128's count; over it this raises, and the caller takes everything back). The task waits for the card
-- meanwhile, and 178 speaks for a running one only, so it runs for this call and waits again after: the API answers the
-- card and resumes the task. An archived channel takes no message and no count. Not the caller's card, task or Agent:
-- refused as another's.
CREATE FUNCTION br_release_agent_ask(p_card_id text, p_body text, p_mentions integer, p_company_allowed text[])
    RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_user text := br_user();
  v_card record;
  v_archived boolean;
  v_floor text;
  v_result jsonb;
BEGIN
  SELECT c.task_id, c.status, c.due_at, c.ask_agent_ids, k.status AS task_status, k.data_level, k.thread_level,
      h.body -> 'entry' ->> 'channel_id' AS channel_id, h.body -> 'context' ->> 'work_item_id' AS item_id
    INTO v_card
    FROM decision_cards c
      JOIN agent_tasks k ON k.tenant_id = c.tenant_id AND k.id = c.task_id
      JOIN handoffs h ON h.tenant_id = k.tenant_id AND h.id = k.handoff_id
      JOIN agents a ON a.tenant_id = k.tenant_id AND a.id = k.agent_id
    WHERE c.tenant_id = v_tenant AND c.id = p_card_id AND c.origin_user_id = v_user AND k.origin_user_id = v_user
      AND a.owner_id = v_user
    FOR UPDATE OF k, c;
  IF v_tenant IS NULL OR v_user IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'not your held question' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Once: the card is answered in the same transaction, so a second press finds it ended.
  IF v_card.ask_agent_ids IS NULL OR v_card.status <> 'pending' OR v_card.due_at <= now()
      OR v_card.task_status <> 'awaiting_decision' THEN
    RETURN jsonb_build_object('refused', 'reply_closed');
  END IF;
  -- The channel before the counters, as br_post_agent_message takes it: an archive that commits first is seen here.
  SELECT c.archived INTO v_archived FROM channels c
    WHERE c.tenant_id = v_tenant AND c.id = v_card.channel_id FOR NO KEY UPDATE;
  IF coalesce(v_archived, true) THEN
    RETURN jsonb_build_object('refused', 'channel_archived');
  END IF;
  -- The levels again at the press, as the speech gate read them when the card opened
  -- (checkA2aSpeech): the task's, its thread's, its channel's and its work item's, none above the channel's lowest
  -- reader now. Someone of a lower tier may have joined, or the item gone up, since. The knowledge base's level is in
  -- the task's (raiseTaskLevel raises both; it never goes down, agent_tasks_levels_only_rise). An item the task names
  -- that is gone, or no floor: refused too. Refused: nothing posted, nothing counted, the card stays.
  v_floor := br_channel_floor(v_card.channel_id);
  IF v_floor IS NULL OR EXISTS (SELECT FROM unnest(ARRAY[v_card.data_level, v_card.thread_level,
        (SELECT ch.data_level FROM channels ch WHERE ch.tenant_id = v_tenant AND ch.id = v_card.channel_id),
        (SELECT w.data_level FROM work_items w WHERE w.tenant_id = v_tenant AND w.id = v_card.item_id)]) AS l(level)
      WHERE br_data_level_rank(l.level) > br_data_level_rank(v_floor))
    OR (v_card.item_id IS NOT NULL AND NOT EXISTS (SELECT FROM work_items w
      WHERE w.tenant_id = v_tenant AND w.id = v_card.item_id)) THEN
    RETURN jsonb_build_object('refused', 'level');
  END IF;
  UPDATE agent_tasks SET status = 'running' WHERE tenant_id = v_tenant AND id = v_card.task_id;
  v_result := br_post_agent_message(v_card.task_id, p_body, true, v_card.ask_agent_ids, p_company_allowed);
  IF v_result ? 'message_id' THEN
    PERFORM br_count_agent_mentions(v_card.task_id, p_mentions);
  END IF;
  UPDATE agent_tasks SET status = 'awaiting_decision' WHERE tenant_id = v_tenant AND id = v_card.task_id;
  RETURN v_result;
END $$;

-- ---- A reply in a channel whose switch is off --------------------------------------------------------------------
-- Whether this reply task of the caller answers a question that waits for it, in a chain a person started in that
-- channel. The caller gives its task only: the question comes from the server's target row, the rule is 195's. The API
-- asks it for a reply only; an Agent message the same task starts is its own start (a2a-speech.ts gateA2aChannelMessage).
CREATE FUNCTION br_a2a_reply_started(p_task_id text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  SELECT EXISTS (SELECT FROM agent_message_targets t
    JOIN agent_tasks k ON k.tenant_id = t.tenant_id AND k.id = t.reply_task_id
    WHERE t.tenant_id = br_tenant() AND t.reply_task_id = p_task_id AND t.state = 'waiting'
      AND k.origin = 'a2a' AND k.origin_user_id = br_user()
      AND br_a2a_speak_started(t.tenant_id, t.message_id))
$$;

REVOKE ALL ON FUNCTION br_link_agent_message(text, text), br_post_agent_ask(text, text, text, text[], text[]),
  br_release_agent_ask(text, text, integer, text[]), br_a2a_reply_started(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_link_agent_message(text, text), br_post_agent_ask(text, text, text, text[], text[]),
  br_release_agent_ask(text, text, integer, text[]), br_a2a_reply_started(text) TO brain_ripple_app;

