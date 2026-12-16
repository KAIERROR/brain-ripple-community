
ALTER TABLE agent_tasks ADD COLUMN output_removed_at timestamptz;

-- A removed output stays removed: nothing writes the summary, result or error text back.
CREATE FUNCTION br_task_output_removed_final() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF OLD.output_removed_at IS NOT NULL THEN
      NEW.output_removed_at := OLD.output_removed_at;
      NEW.summary := OLD.summary;
      NEW.result := OLD.result;
      NEW.error_message := OLD.error_message;
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_tasks_output_removed_final BEFORE UPDATE ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION br_task_output_removed_final();

ALTER TABLE attachments
  ADD COLUMN removed_at timestamptz,
  DROP CONSTRAINT attachments_size_check,
  -- A live file has 1 byte to 10 MiB; a removed one has none, the label for a name, and belongs to a task.
  ADD CONSTRAINT attachments_size_check CHECK (CASE WHEN removed_at IS NULL THEN size BETWEEN 1 AND 10485760
    ELSE size = 0 AND name = '已由管理員移除' AND task_id IS NOT NULL END);

CREATE FUNCTION br_attachment_removed_final() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF OLD.removed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a removed attachment cannot change' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER attachments_removed_final BEFORE UPDATE ON attachments
  FOR EACH ROW EXECUTE FUNCTION br_attachment_removed_final();

-- Replaces the output of a finished task and its copies. Core members only (br_is_admin), in their own workspace;
-- they cannot read the task, so nothing of it comes back except ids, the asker and counts.
-- Returns { outcome: removed | not_found | not_finished | already_removed, origin_user_id, request_id,
--   removed_at, staff_messages, summaries, events, cards, memories, channel_messages: [{ message_id, channel_id }],
--   handed_off: [{ id, open_and_sent }] }. open_and_sent: a runner had the instructions and the task has not ended.
CREATE FUNCTION br_remove_task_output(p_task text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_label constant text := '已由管理員移除';
    -- The request summary (orchestration.ts summarizeRequest) quotes 400 characters of each line with JavaScript's
    -- whitespace runs made one space; the same characters here.
    v_space constant text := '[\t\n\u000b\f\r    -     　﻿]+';
    -- Failures summarizeRequest writes with a fixed reason instead of the task's own error text.
    v_reasons constant text[] := ARRAY['loop', 'fanout_limit', 'hop_limit', 'permission', 'data_policy', 'rejected', 'timeout'];
    -- What dm.ts writes in an Agent DM with fixed words (nothing from the Agent).
    v_notices constant text[] := ARRAY['已收到一項 Agent 私訊工作。',
      'Codex 不能在執行中接收補充指示：已停止這次執行，帶著新的指示重新開始。'];
    v_level_notice constant text := '^這件工作想把動作上限從 A[0-3] 放寬到 A[0-3]，請在卡片上決定。$';
    v_finished constant text[] := ARRAY['succeeded', 'failed', 'cancelled', 'stopped', 'blocked_policy'];
    v_tool constant text := '^(?!.*[0-9]{4})[a-z][A-Za-z0-9_.:-]{0,63}$';
    v_a3 constant text := '（A3）：';
    v_decide constant text := '這件工作需要你做個決定：';
    t record; v_quoted text; v_staff integer := 0; v_summaries integer := 0; v_events integer := 0; v_count integer;
    v_cards integer := 0; v_memories integer := 0; v_child record; v_card record; v_handed jsonb := '[]'::jsonb; v_more jsonb;
    v_messages jsonb; v_at timestamptz := clock_timestamp();
  BEGIN
    IF NOT coalesce(br_is_admin(), false) THEN
      RAISE EXCEPTION 'core members only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM FROM agent_tasks k WHERE k.tenant_id = br_tenant() AND (k.id = p_task OR k.handoff_id IN (
      SELECT h.id FROM handoffs h WHERE h.tenant_id = br_tenant() AND h.parent_task_id = p_task)) ORDER BY k.id FOR UPDATE;
    SELECT id, origin_user_id, agent_id, request_id, status, summary, result, error_kind, error_message,
        output_removed_at, created_at
      INTO t FROM agent_tasks WHERE tenant_id = br_tenant() AND id = p_task FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
    IF t.output_removed_at IS NOT NULL THEN RETURN jsonb_build_object('outcome', 'already_removed'); END IF;
    IF NOT (t.status = ANY (v_finished)) THEN
      RETURN jsonb_build_object('outcome', 'not_finished');
    END IF;

    -- The Agent DM rows of this task hold what the Agent wrote: the answer (cut at 8000 with a notice, or after
    -- 「@Agent 回答：」 when another Agent answered), or the failure text. They are not looked for by their text, which has
    -- more than one form: every row goes except the fixed notices. A notice not named here is replaced too, never kept.
    UPDATE staff_messages s SET body = v_label
      WHERE s.tenant_id = br_tenant() AND s.task_id = p_task AND s.role = 'staff' AND s.agent_id IS NOT NULL
        AND s.approval_id IS NULL -- an approval's notices are done with its card, below
        AND s.body <> ALL (v_notices) AND s.body !~ v_level_notice
        -- runnerNotice (quota, engine switch) writes the same text to the 幕僚 conversation.
        AND NOT EXISTS (SELECT FROM staff_messages n WHERE n.tenant_id = s.tenant_id AND n.task_id = s.task_id
          AND n.role = 'staff' AND n.agent_id IS NULL AND n.body = s.body);
    GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
    -- 「… 完成了「title」。\n\nsummary」: the summary goes.
    IF coalesce(length(t.summary), 0) > 0 THEN
      UPDATE staff_messages SET body = replace(body, t.summary, v_label)
        WHERE tenant_id = br_tenant() AND task_id = p_task AND role = 'staff' AND strpos(body, t.summary) > 0;
      GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
    END IF;
    -- The request's summary of all its tasks (no task id; found by the request). Its line for this task quotes the
    -- summary, or the error text when no fixed reason was given. If the quote is not found as written, the whole
    -- summary is replaced rather than risk keeping it.
    v_quoted := CASE
      WHEN t.status = 'succeeded' THEN t.summary
      WHEN t.error_kind IS NULL OR NOT (t.error_kind = ANY (v_reasons)) THEN t.error_message END;
    v_quoted := left(regexp_replace(coalesce(v_quoted, ''), v_space, ' ', 'g'), 400);
    IF length(v_quoted) > 0 AND t.request_id IS NOT NULL THEN
      UPDATE staff_messages SET body = CASE WHEN strpos(body, v_quoted) > 0 THEN replace(body, v_quoted, v_label)
          ELSE '這次交辦的工作都結束了。其中一項工作的成果' || v_label || '，請到各項工作查看。' END
        WHERE tenant_id = br_tenant() AND request_id = t.request_id AND is_summary AND role = 'staff';
      GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
    END IF;

    IF coalesce(length(t.summary), 0) > 0 THEN
      WITH changed AS (
        UPDATE agent_summary_details d SET body = replace(d.body, t.summary, v_label)
          WHERE d.tenant_id = br_tenant() AND strpos(d.body, t.summary) > 0 AND (d.task_id = p_task
            OR (d.task_id IS NULL AND d.agent_id = t.agent_id AND EXISTS (SELECT FROM messages m
              WHERE m.tenant_id = d.tenant_id AND m.id = d.message_id AND m.author_id = t.origin_user_id
                AND m.kind = 'agent_summary' AND m.created_at >= t.created_at)))
          RETURNING d.message_id
      )
      SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('message_id', m.id, 'channel_id', m.channel_id)), '[]'::jsonb) INTO v_summaries, v_messages
        FROM changed c JOIN messages m ON m.tenant_id = br_tenant() AND m.id = c.message_id;
    ELSE
      v_messages := '[]'::jsonb;
    END IF;

    FOR v_child IN
      SELECT k.id, h.id AS handoff_id, h.body->'task'->>'title' AS title,
          k.first_claimed_at IS NOT NULL AND NOT (k.status = ANY (v_finished)) AS open_and_sent
        FROM handoffs h JOIN agent_tasks k ON k.tenant_id = h.tenant_id AND k.handoff_id = h.id
        WHERE h.tenant_id = br_tenant() AND h.parent_task_id = p_task ORDER BY k.id FOR UPDATE OF h, k
    LOOP
      UPDATE handoffs SET body = jsonb_set(jsonb_set(body, '{task,title}', to_jsonb(v_label)),
          '{task,instructions}', to_jsonb(v_label))
        WHERE tenant_id = br_tenant() AND id = v_child.handoff_id;
      -- The notices say 「title」 and the channel summaries ：title; the same words elsewhere in them are not the title.
      UPDATE staff_messages SET body = replace(body, '「' || v_child.title || '」', '「' || v_label || '」')
        WHERE tenant_id = br_tenant() AND task_id = v_child.id AND role = 'staff'
          AND strpos(body, '「' || v_child.title || '」') > 0;
      GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
      WITH changed AS (
        UPDATE agent_summary_details SET body = replace(body, '：' || v_child.title, '：' || v_label)
          WHERE tenant_id = br_tenant() AND task_id = v_child.id AND strpos(body, '：' || v_child.title) > 0
          RETURNING message_id
      )
      SELECT coalesce(jsonb_agg(jsonb_build_object('message_id', m.id, 'channel_id', m.channel_id)), '[]'::jsonb) INTO v_more
        FROM changed c JOIN messages m ON m.tenant_id = br_tenant() AND m.id = c.message_id;
      v_messages := v_messages || v_more;
      v_summaries := v_summaries + jsonb_array_length(v_more);
      v_handed := v_handed || jsonb_build_object('id', v_child.id, 'open_and_sent', v_child.open_and_sent);
    END LOOP;

    -- Approval cards and their notices (「… 動作（A3）：action\ndetail」). match_hmac is a fingerprint of the same text.
    UPDATE staff_messages s SET body = left(s.body, strpos(s.body, v_a3) + length(v_a3) - 1)
        || CASE WHEN p.action ~ v_tool THEN p.action || E'\n' ELSE '' END || v_label
      FROM approvals p WHERE p.tenant_id = br_tenant() AND p.task_id = p_task
        AND s.tenant_id = p.tenant_id AND s.approval_id = p.id AND s.role = 'staff' AND strpos(s.body, v_a3) > 0;
    GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
    UPDATE approvals SET action = CASE WHEN action ~ v_tool THEN action ELSE v_label END, detail = v_label, match_hmac = NULL,
        -- A Computer Use step (migration 134): app.name comes from macOS, the act is one of a fixed list.
        -- A vault fill also names the vault item (often a login name); without a fill, jsonb_set changes nothing.
        computer_use = jsonb_set(computer_use || jsonb_build_object('target', v_label,
          'text_preview', CASE WHEN computer_use->>'text_preview' IS NULL THEN NULL ELSE v_label END),
          '{fill,item_name}', to_jsonb(v_label))
      WHERE tenant_id = br_tenant() AND task_id = p_task;
    GET DIAGNOSTICS v_count = ROW_COUNT; v_cards := v_cards + v_count;
    UPDATE level_raises SET reason = v_label WHERE tenant_id = br_tenant() AND task_id = p_task;
    GET DIAGNOSTICS v_count = ROW_COUNT; v_cards := v_cards + v_count;

    UPDATE takeovers SET note = v_label WHERE tenant_id = br_tenant() AND task_id = p_task AND note <> '';
    GET DIAGNOSTICS v_count = ROW_COUNT; v_cards := v_cards + v_count;

    -- Decision cards: the question, the options (their ids too: the Agent names them), the recommendation and the risk.
    UPDATE staff_messages SET body = v_decide || v_label
      WHERE tenant_id = br_tenant() AND task_id = p_task AND role = 'staff' AND starts_with(body, v_decide);
    GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
    FOR v_card IN
      SELECT DISTINCT '決定：' || (o.value->>'label') AS said, length(o.value->>'label') AS size
        FROM decision_cards d CROSS JOIN jsonb_array_elements(d.options) o
        WHERE d.tenant_id = br_tenant() AND d.task_id = p_task AND d.answer IS NOT NULL
        ORDER BY size DESC
    LOOP
      UPDATE staff_messages SET body = '決定：' || v_label || substr(body, length(v_card.said) + 1)
        WHERE tenant_id = br_tenant() AND task_id = p_task AND role = 'user'
          AND (body = v_card.said OR starts_with(body, v_card.said || E'\n'));
      GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
    END LOOP;
    UPDATE decision_cards d SET question = v_label, risk = CASE WHEN d.risk = '' THEN '' ELSE v_label END,
        options = (SELECT jsonb_agg(jsonb_build_object('id', 'option_' || o.n, 'label', v_label, 'detail', '') ORDER BY o.n)
          FROM jsonb_array_elements(d.options) WITH ORDINALITY o(value, n)),
        recommended = (SELECT jsonb_build_object('option_id', 'option_' || o.n, 'reason', v_label)
          FROM jsonb_array_elements(d.options) WITH ORDINALITY o(value, n) WHERE o.value->>'id' = d.recommended->>'option_id'),
        answer = CASE WHEN d.answer IS NOT NULL THEN jsonb_set(d.answer, '{option_id}', to_jsonb(coalesce((
          SELECT 'option_' || o.n FROM jsonb_array_elements(d.options) WITH ORDINALITY o(value, n)
            WHERE o.value->>'id' = d.answer->>'option_id'), 'option_0'))) END
      WHERE d.tenant_id = br_tenant() AND d.task_id = p_task;
    GET DIAGNOSTICS v_count = ROW_COUNT; v_cards := v_cards + v_count;

    -- Notes the Agent saved from this task (migration 089).
    DELETE FROM agent_memories WHERE tenant_id = br_tenant() AND source_task_id = p_task;
    GET DIAGNOSTICS v_memories = ROW_COUNT;

    -- The streamed answer, the runner's text events and its progress lines (a label may quote the work).
    DELETE FROM task_events WHERE tenant_id = br_tenant() AND task_id = p_task AND type IN ('text', 'text_delta', 'step');
    GET DIAGNOSTICS v_events = ROW_COUNT;
    -- The rows stay: a Bridge that reports again is known by its events (orchestration-routes.ts claimed). Named are
    -- the two kinds that keep what they say (a token count, the engine's name); every other kind, also one added
    -- later, holds the Agent's words.
    UPDATE task_events SET payload = jsonb_build_object('type', type, 'bridge_id', payload->'bridge_id')
      WHERE tenant_id = br_tenant() AND task_id = p_task
        AND type NOT IN ('usage', 'engine_changed');
    GET DIAGNOSTICS v_count = ROW_COUNT; v_events := v_events + v_count;

    UPDATE agent_tasks SET summary = CASE WHEN summary IS NULL THEN NULL ELSE v_label END,
        result = CASE WHEN result IS NULL THEN NULL ELSE v_label END,
        error_message = CASE WHEN error_message IS NULL THEN NULL ELSE v_label END,
        progress = NULL, output_removed_at = v_at
      WHERE tenant_id = br_tenant() AND id = p_task;
    RETURN jsonb_build_object('outcome', 'removed', 'origin_user_id', t.origin_user_id, 'request_id', t.request_id,
      'removed_at', v_at, 'staff_messages', v_staff, 'summaries', v_summaries, 'events', v_events,
      'cards', v_cards, 'memories', v_memories, 'channel_messages', v_messages, 'handed_off', v_handed);
  END $$;

-- Replaces a sent task attachment with a tombstone. Core members only, in their own workspace. The task is locked
-- before the file (the order a claim and a Bridge result use).
-- Returns { outcome: removed | not_found | already_removed, task_id, owner_id, origin_user_id, status, sent, removed_at }.
CREATE FUNCTION br_remove_task_attachment(p_attachment text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_task text; t record; a record; v_at timestamptz := clock_timestamp();
  BEGIN
    IF NOT coalesce(br_is_admin(), false) THEN
      RAISE EXCEPTION 'core members only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT task_id INTO v_task FROM attachments WHERE tenant_id = br_tenant() AND id = p_attachment;
    IF v_task IS NULL THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
    SELECT id, origin_user_id, status, first_claimed_at IS NOT NULL AS sent INTO t
      FROM agent_tasks WHERE tenant_id = br_tenant() AND id = v_task FOR UPDATE;
    SELECT id, owner_id, removed_at INTO a FROM attachments
      WHERE tenant_id = br_tenant() AND id = p_attachment AND task_id = v_task FOR UPDATE;
    IF NOT FOUND OR t.id IS NULL THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
    IF a.removed_at IS NOT NULL THEN RETURN jsonb_build_object('outcome', 'already_removed'); END IF;
    UPDATE attachments SET content = ''::bytea, size = 0, name = '已由管理員移除', removed_at = v_at
      WHERE tenant_id = br_tenant() AND id = p_attachment;
    RETURN jsonb_build_object('outcome', 'removed', 'task_id', v_task, 'owner_id', a.owner_id,
      'origin_user_id', t.origin_user_id, 'status', t.status, 'sent', t.sent, 'removed_at', v_at);
  END $$;

REVOKE ALL ON FUNCTION br_remove_task_output(text), br_remove_task_attachment(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_remove_task_output(text), br_remove_task_attachment(text) TO brain_ripple_app;
