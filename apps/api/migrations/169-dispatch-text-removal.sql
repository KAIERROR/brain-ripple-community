-- Removing a task's output (132) also clears what its Agent wrote into dispatch cards and 幕僚 plans. 132 left those tables
-- alone as if no Agent wrote to them. An Agent does: the title, the reason and the expected output of a card it sends out,
-- its notes on a card, the work it hands in (copied once more when that is accepted), the note on a parent work item, and
-- a plan's instructions. What a person wrote, and what another Agent wrote, stays.

-- ---- Where the words of one task are ----
-- Ids only: { cards: every card it wrote on, sent_out: the cards it sent out itself, rollups: parent work items whose note
-- it wrote, tasks: the work its cards and its plan opened }. That work has no parent task, so 132 does not see it.
-- The tenant is a parameter: a migration runs without a session.
CREATE FUNCTION br_find_task_copies(p_tenant text, p_task text) RETURNS jsonb
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
  WITH t AS (
    SELECT k.id, k.origin_user_id, k.agent_id, k.dispatch_card_id, k.created_at, k.output_removed_at,
        -- Both ends are set: the end of the task, else its removal; while the removal runs, that is now (it sets
        -- output_removed_at below). A finish that waited for the last events has an earlier time than they have.
        coalesce(k.finished_at, k.output_removed_at, now()) + interval '1 minute' AS ended
      FROM agent_tasks k WHERE k.tenant_id = p_tenant AND k.id = p_task
  ), sent AS (
    SELECT e.type, e.payload->>'card_id' AS card_id, e.payload->>'parent_work_item_id' AS parent_id
      FROM task_events e WHERE e.tenant_id = p_tenant AND e.task_id = p_task AND starts_with(e.type, 'dispatch_')
  ), lost AS (
    -- Some of the events may no longer say which card, even when others still do: deleted 30 days after they were
    -- written (008), which never happens to a task younger than that, or cleared by an earlier removal (132).
    SELECT t.created_at < now() - interval '30 days' OR t.output_removed_at IS NOT NULL AS ids FROM t
  ), cards AS (
    SELECT c.id, c.parent_task_id IS NOT DISTINCT FROM t.id AS sent_out
      FROM t JOIN dispatch_cards c ON c.tenant_id = p_tenant AND c.origin_user_id = t.origin_user_id
      WHERE c.parent_task_id = t.id OR c.id = t.dispatch_card_id OR c.id IN (SELECT sent.card_id FROM sent)
        -- And then, joined to what the events name: every card the Agent wrote on for the same asker while the task
        -- ran. Too much rather than too little, and never a card of another asker.
        OR ((SELECT lost.ids FROM lost) AND EXISTS (SELECT FROM dispatch_card_events e WHERE e.tenant_id = p_tenant
          AND e.card_id = c.id AND e.actor_kind = 'agent' AND e.actor_id = t.agent_id
          AND e.occurred_at BETWEEN t.created_at AND t.ended))
  ), rollups AS (
    SELECT r.parent_work_item_id AS id
      FROM t JOIN dispatch_rollups r ON r.tenant_id = p_tenant AND r.note_by_kind = 'agent' AND r.note_by_id = t.agent_id
      WHERE (r.parent_work_item_id IN (SELECT sent.parent_id FROM sent)
          OR ((SELECT lost.ids FROM lost) AND r.updated_at BETWEEN t.created_at AND t.ended))
        AND EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = p_tenant AND c.parent_work_item_id = r.parent_work_item_id
          AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = t.agent_id AND c.origin_user_id = t.origin_user_id)
  ), opened AS (
    SELECT k.id FROM cards JOIN agent_tasks k ON k.tenant_id = p_tenant AND k.dispatch_card_id = cards.id WHERE cards.sent_out
    UNION
    -- The owner can write items: only a task of the plan's own request counts, whatever id stands there.
    SELECT k.id FROM t JOIN staff_plans s ON s.tenant_id = p_tenant AND s.plan_task_id = t.id
        CROSS JOIN LATERAL jsonb_array_elements(s.items) i(value)
        JOIN agent_tasks k ON k.tenant_id = p_tenant AND k.id = i.value->>'task_id'
          AND k.request_id = s.request_id AND k.origin_user_id = t.origin_user_id AND k.id <> t.id
  )
  SELECT jsonb_build_object(
    'cards', coalesce((SELECT jsonb_agg(id ORDER BY id) FROM cards), '[]'::jsonb),
    'sent_out', coalesce((SELECT jsonb_agg(id ORDER BY id) FROM cards WHERE sent_out), '[]'::jsonb),
    'rollups', coalesce((SELECT jsonb_agg(id ORDER BY id) FROM rollups), '[]'::jsonb),
    'tasks', coalesce((SELECT jsonb_agg(id ORDER BY id) FROM opened), '[]'::jsonb))
  $$;
REVOKE ALL ON FUNCTION br_find_task_copies(text, text) FROM PUBLIC;

-- Locks all of them in the order everything else uses: tasks by id, cards by id, rollup notes, then the plan. Looked up
-- again after each wait, because a card's task may open, or a plan may be confirmed, while this waits. Only then is a
-- task locked after a card; two sides that wait for each other then end in 40P01, which the route tries once more.
CREATE FUNCTION br_lock_task_copies(p_tenant text, p_task text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_found jsonb; v_locked jsonb;
  BEGIN
    LOOP
      v_found := br_find_task_copies(p_tenant, p_task);
      EXIT WHEN v_found = v_locked;
      PERFORM FROM agent_tasks k WHERE k.tenant_id = p_tenant AND k.id IN (
          SELECT p_task
          UNION SELECT jsonb_array_elements_text(v_found->'tasks')
          UNION SELECT c.id FROM handoffs h JOIN agent_tasks c ON c.tenant_id = h.tenant_id AND c.handoff_id = h.id
            WHERE h.tenant_id = p_tenant AND h.parent_task_id = p_task)
        ORDER BY k.id FOR UPDATE;
      PERFORM FROM dispatch_cards c WHERE c.tenant_id = p_tenant
        AND c.id IN (SELECT jsonb_array_elements_text(v_found->'cards')) ORDER BY c.id FOR UPDATE;
      PERFORM FROM dispatch_rollups r WHERE r.tenant_id = p_tenant
        AND r.parent_work_item_id IN (SELECT jsonb_array_elements_text(v_found->'rollups'))
        ORDER BY r.parent_work_item_id FOR UPDATE;
      PERFORM FROM staff_plans s WHERE s.tenant_id = p_tenant AND s.plan_task_id = p_task ORDER BY s.id FOR UPDATE;
      v_locked := v_found;
    END LOOP;
    RETURN v_found;
  END $$;
REVOKE ALL ON FUNCTION br_lock_task_copies(text, text) FROM PUBLIC;

-- Replaces them with the label. p_found: what br_lock_task_copies returned. Only for a task whose output is removed.
-- Status, who decided, times, levels and versions stay as they are, also of a card that is still open: it is not cancelled.
-- Returns { staff_messages, cards, channel_messages, handed_off } as br_remove_task_output does.
CREATE FUNCTION br_clear_task_copies(p_tenant text, p_task text, p_found jsonb) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_label constant text := '已由管理員移除';
    v_finished constant text[] := ARRAY['succeeded', 'failed', 'cancelled', 'stopped', 'blocked_policy'];
    v_cards constant text[] := ARRAY(SELECT jsonb_array_elements_text(p_found->'cards'));
    v_sent_out constant text[] := ARRAY(SELECT jsonb_array_elements_text(p_found->'sent_out'));
    v_agent text; v_child record; v_card record; v_requests text[]; v_accepted text[]; v_head text; v_count integer;
    v_staff integer := 0; v_changed integer := 0; v_messages jsonb := '[]'::jsonb; v_more jsonb; v_handed jsonb := '[]'::jsonb;
  BEGIN
    SELECT k.agent_id INTO v_agent FROM agent_tasks k
      WHERE k.tenant_id = p_tenant AND k.id = p_task AND k.output_removed_at IS NOT NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'only the copies of a removed output are cleared' USING ERRCODE = '42501';
    END IF;

    -- The work that the cards and the plan opened. A card's task has the server's own instructions; a plan's task has the
    -- plan's. Their results are not touched: each is removed by itself.
    FOR v_child IN
      SELECT k.id, h.id AS handoff_id, h.body->'task'->>'title' AS title, k.dispatch_card_id IS NOT NULL AS of_card,
          k.first_claimed_at IS NOT NULL AND NOT (k.status = ANY (v_finished)) AS open_and_sent
        FROM agent_tasks k JOIN handoffs h ON h.tenant_id = k.tenant_id AND h.id = k.handoff_id
        WHERE k.tenant_id = p_tenant AND k.id IN (SELECT jsonb_array_elements_text(p_found->'tasks')) ORDER BY k.id
    LOOP
      UPDATE handoffs SET body = jsonb_set(jsonb_set(body, '{task,title}', to_jsonb(v_label)),
          CASE WHEN v_child.of_card THEN ARRAY['task', 'expected_output'] ELSE ARRAY['task', 'instructions'] END,
          to_jsonb(v_label), false)
        WHERE tenant_id = p_tenant AND id = v_child.handoff_id;
      UPDATE staff_messages SET body = replace(body, '「' || v_child.title || '」', '「' || v_label || '」')
        WHERE tenant_id = p_tenant AND task_id = v_child.id AND role = 'staff'
          AND v_child.title <> v_label AND strpos(body, '「' || v_child.title || '」') > 0;
      GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
      WITH changed AS (
        UPDATE agent_summary_details SET body = replace(body, '：' || v_child.title, '：' || v_label)
          WHERE tenant_id = p_tenant AND task_id = v_child.id
            AND v_child.title <> v_label AND strpos(body, '：' || v_child.title) > 0
          RETURNING message_id
      )
      SELECT coalesce(jsonb_agg(jsonb_build_object('message_id', m.id, 'channel_id', m.channel_id)), '[]'::jsonb) INTO v_more
        FROM changed c JOIN messages m ON m.tenant_id = p_tenant AND m.id = c.message_id;
      v_messages := v_messages || v_more;
      -- A question the knowledge base could not answer is kept as it was asked: here the Agent's words.
      DELETE FROM kb_unanswered_questions WHERE tenant_id = p_tenant AND task_id = v_child.id;
      v_handed := v_handed || jsonb_build_object('id', v_child.id, 'open_and_sent', v_child.open_and_sent);
    END LOOP;

    -- The cards it sent out. Its Agent wrote the title, the reason and the expected output; a card a person sent out has no
    -- parent task and is never in this list.
    FOR v_card IN
      SELECT c.id, c.origin_user_id, c.handler_ids, c.redo_count, c.work_item_id, w.title
        FROM dispatch_cards c JOIN work_items w ON w.tenant_id = c.tenant_id AND w.id = c.work_item_id
        WHERE c.tenant_id = p_tenant AND c.id = ANY (v_sent_out) ORDER BY c.id
    LOOP
      -- 「派工卡「title」…」 notices carry no task, only the request id that dispatch-tasks.ts makes from the card, the
      -- Agent and how often it was sent back (requestOf), or 151 from the last task: the same ids here.
      v_requests := ARRAY(
        SELECT 'req_' || encode(sha256(convert_to(x.said, 'UTF8')), 'hex') FROM (
          SELECT v_card.id || ' ' || substr(p.id, length('agent:') + 1) || ' ' || n.times AS said
            FROM unnest(v_card.handler_ids) p(id) CROSS JOIN generate_series(0, v_card.redo_count) n(times)
            WHERE starts_with(p.id, 'agent:')
          UNION ALL SELECT 'dispatch ended ' || v_card.id
          UNION ALL SELECT 'dispatch ended ' || k.id FROM agent_tasks k
            WHERE k.tenant_id = p_tenant AND k.dispatch_card_id = v_card.id) x);
      v_head := '派工卡「' || v_card.title || '」';
      UPDATE staff_messages SET body = '派工卡「' || v_label || '」' || substr(body, length(v_head) + 1)
        WHERE tenant_id = p_tenant AND owner_id = v_card.origin_user_id AND role = 'staff'
          AND request_id = ANY (v_requests) AND starts_with(body, v_head);
      GET DIAGNOSTICS v_count = ROW_COUNT; v_staff := v_staff + v_count;
      UPDATE work_items SET title = v_label WHERE tenant_id = p_tenant AND id = v_card.work_item_id;
      UPDATE dispatch_cards SET reason = v_label, expected_output = v_label WHERE tenant_id = p_tenant AND id = v_card.id;
      v_changed := v_changed + 1;
    END LOOP;

    -- What its Agent wrote on any card: returns, transfers, work sent back, work handed in. Every row names its author, not
    -- the task, so all notes of that Agent on the card go. Another Agent's and a person's stay.
    UPDATE dispatch_card_events SET note = v_label WHERE tenant_id = p_tenant AND card_id = ANY (v_cards)
      AND actor_kind = 'agent' AND actor_id = v_agent AND note IS NOT NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT; v_changed := v_changed + v_count;
    UPDATE dispatch_transfer_requests SET reason = v_label WHERE tenant_id = p_tenant AND card_id = ANY (v_cards)
      AND from_kind = 'agent' AND from_id = v_agent;
    GET DIAGNOSTICS v_count = ROW_COUNT; v_changed := v_changed + v_count;
    -- The copy made when the work was accepted (br_dispatch_archive, 104): of the last work handed in, so only when this
    -- Agent handed that in.
    v_accepted := ARRAY(SELECT r.card_id FROM dispatch_results r WHERE r.tenant_id = p_tenant AND r.card_id = ANY (v_cards)
      AND r.summary <> v_label AND (SELECT e.actor_kind = 'agent' AND e.actor_id = v_agent FROM dispatch_card_events e
        WHERE e.tenant_id = r.tenant_id AND e.card_id = r.card_id AND e.type IN ('submitted', 'self_completed')
          AND e.note IS NOT NULL ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1));
    -- br_dispatch_result_frozen lets exactly this statement through: change both together.
    UPDATE dispatch_results SET summary = v_label WHERE tenant_id = p_tenant AND card_id = ANY (v_accepted);
    GET DIAGNOSTICS v_count = ROW_COUNT; v_changed := v_changed + v_count;
    UPDATE dispatch_rollups SET note = v_label WHERE tenant_id = p_tenant AND note IS NOT NULL
      AND parent_work_item_id IN (SELECT jsonb_array_elements_text(p_found->'rollups'))
      AND note_by_kind = 'agent' AND note_by_id = v_agent;
    GET DIAGNOSTICS v_count = ROW_COUNT; v_changed := v_changed + v_count;

    -- The plan: only its words. Never delete the row or change its request_id or status. They say that a task was sent out by
    -- a plan; without them that task reads as one a person asked for directly, and is held to looser limits.
    UPDATE staff_plans s SET summary = CASE WHEN s.summary IS NULL THEN NULL ELSE v_label END,
        items = coalesce((SELECT jsonb_agg(i.value || jsonb_build_object('instructions', v_label) ORDER BY i.n)
          FROM jsonb_array_elements(s.items) WITH ORDINALITY i(value, n)), s.items)
      WHERE s.tenant_id = p_tenant AND s.plan_task_id = p_task AND num_nonnulls(s.items, s.summary) > 0;
    GET DIAGNOSTICS v_count = ROW_COUNT; v_changed := v_changed + v_count;

    RETURN jsonb_build_object('staff_messages', v_staff, 'cards', v_changed, 'channel_messages', v_messages,
      'handed_off', v_handed);
  END $$;
REVOKE ALL ON FUNCTION br_clear_task_copies(text, text, jsonb) FROM PUBLIC;

-- ---- An accepted result still never changes, but for the removal ----
-- One change passes: the summary becomes the label, every other column stays, and br_clear_task_copies itself runs its one
-- statement: right below it in the call stack. The whole statement is compared, so a comment or a string in another one
-- cannot pass for that line. Anything else is refused for every role, the table's owner included; so are DELETE and TRUNCATE.
CREATE OR REPLACE FUNCTION br_dispatch_result_frozen() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_stack text;
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      GET DIAGNOSTICS v_stack = PG_CONTEXT;
      IF NEW.summary = '已由管理員移除' AND OLD.summary <> NEW.summary
          AND to_jsonb(NEW) - 'summary' = to_jsonb(OLD) - 'summary'
          AND split_part(v_stack, E'\n', 2) = 'SQL statement "UPDATE dispatch_results SET summary = v_label '
            || 'WHERE tenant_id = p_tenant AND card_id = ANY (v_accepted)"'
          AND starts_with(split_part(v_stack, E'\n', 3), 'PL/pgSQL function br_clear_task_copies(text,text,jsonb) line ') THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'an accepted result is never changed or removed' USING ERRCODE = '42501';
  END $$;

-- ---- The removal: 132's, with the copies above ----
-- Returns what 132's returns, and dispatched_cards: how many cards the task had sent out.
CREATE OR REPLACE FUNCTION br_remove_task_output(p_task text) RETURNS jsonb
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
    v_messages jsonb; v_at timestamptz := clock_timestamp(); v_found jsonb; v_copies jsonb;
  BEGIN
    IF NOT coalesce(br_is_admin(), false) THEN
      RAISE EXCEPTION 'core members only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Before anything is cleared: task_events below are what names the cards this task acted on.
    v_found := br_lock_task_copies(br_tenant(), p_task);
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

    v_copies := br_clear_task_copies(br_tenant(), p_task, v_found);
    RETURN jsonb_build_object('outcome', 'removed', 'origin_user_id', t.origin_user_id, 'request_id', t.request_id,
      'removed_at', v_at, 'staff_messages', v_staff + (v_copies->>'staff_messages')::integer,
      'summaries', v_summaries + jsonb_array_length(v_copies->'channel_messages'), 'events', v_events,
      'cards', v_cards + (v_copies->>'cards')::integer, 'memories', v_memories,
      'channel_messages', v_messages || (v_copies->'channel_messages'), 'handed_off', v_handed || (v_copies->'handed_off'),
      'dispatched_cards', jsonb_array_length(v_found->'sent_out'));
  END $$;

-- ---- A task whose output was removed is not taken over ----
-- 106's, with that one condition: the takeover would write its own closing words to the task, which 132 refuses.
CREATE OR REPLACE FUNCTION br_takeover_begin(p_message_id text, p_wait interval)
RETURNS TABLE (outcome text, task_id text, asker_id text, agent_id text, channel_id text, topic text,
  entry_message_id text, reason text, stopped_tasks jsonb, stopped_approvals jsonb, stopped_decision_cards jsonb,
  stopped_level_raises jsonb, stopped_takeovers jsonb, stopped_lines jsonb)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_id text;
    v record;
    v_reason text;
    v_tasks jsonb;
    v_ids text[];
    v_below text[];
    v_lines jsonb;
  BEGIN
    IF br_user() IS NULL OR br_tenant() IS NULL THEN RAISE EXCEPTION 'session required' USING ERRCODE = '42501'; END IF;
    IF p_wait IS NULL OR p_wait < interval '15 minutes' OR p_wait > interval '23 hours' THEN
      RAISE EXCEPTION 'takeover wait out of range' USING ERRCODE = '22023';
    END IF;

    SELECT t.id INTO v_id FROM agent_tasks t
      WHERE t.tenant_id = br_tenant() AND p_message_id IS NOT NULL
        AND (t.status_message_id = p_message_id OR t.result_message_id = p_message_id)
      ORDER BY t.id LIMIT 1;
    PERFORM FROM agent_tasks c WHERE c.tenant_id = br_tenant() AND c.id IN (
        WITH RECURSIVE tree AS (
          SELECT v_id AS id
          UNION
          SELECT k.id FROM agent_tasks k JOIN handoffs hk ON hk.tenant_id = k.tenant_id AND hk.id = k.handoff_id
            JOIN tree ON hk.parent_task_id = tree.id WHERE k.tenant_id = br_tenant()
        ) SELECT tree.id FROM tree)
        AND (c.id = v_id OR c.status NOT IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped'))
      ORDER BY c.id FOR UPDATE OF c;
    IF v_id IS NULL OR NOT EXISTS (SELECT FROM messages m WHERE m.tenant_id = br_tenant() AND m.id = p_message_id
        AND m.deleted_at IS NULL) THEN
      RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::text, NULL::jsonb, NULL::jsonb, NULL::jsonb, NULL::jsonb, NULL::jsonb, NULL::jsonb;
      RETURN;
    END IF;

    -- 2. Read again in a new statement (after a wait it sees what the first press committed) and judge (spec §2).
    SELECT t.id, t.status, t.origin_user_id, t.agent_id, t.error_kind, t.claimed_local, t.local_touched, t.taken_over_by,
        t.output_removed_at,
        h.hop, h.parent_task_id, h.body->'entry' AS entry, a.kind AS agent_kind
      INTO v
      FROM agent_tasks t JOIN handoffs h ON h.tenant_id = t.tenant_id AND h.id = t.handoff_id
        JOIN agents a ON a.tenant_id = t.tenant_id AND a.id = t.agent_id
      WHERE t.tenant_id = br_tenant() AND t.id = v_id;
    IF v.agent_kind = 'team' AND v.entry->>'kind' = 'channel' AND v.hop = 1 AND v.parent_task_id IS NULL
        AND NOT v.claimed_local AND NOT v.local_touched AND v.taken_over_by IS NULL
        AND v.output_removed_at IS NULL -- a removed output stays removed: nobody does that work again from here
        AND v.origin_user_id <> br_user() AND br_channel_role(br_tenant(), v.entry->>'channel_id') IS NOT NULL THEN
      -- The first case that holds, in the order of the spec's table.
      v_reason := CASE
        WHEN v.status = 'failed' THEN 'failed'
        WHEN v.status = 'waiting_bridge' AND NOT EXISTS (SELECT FROM bridges b WHERE b.tenant_id = br_tenant()
            AND b.owner_id = v.origin_user_id AND b.revoked_at IS NULL AND b.last_seen_at > now() - interval '10 seconds')
          THEN 'bridge_offline'
        WHEN v.status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision',
            'on_hold')
            AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = br_tenant() AND m."userId" = v.origin_user_id)
          THEN 'asker_left'
        WHEN v.status = 'awaiting_approval' AND EXISTS (SELECT FROM approvals p WHERE p.tenant_id = br_tenant()
            AND p.task_id = v.id AND p.status = 'pending' AND p.created_at < now() - p_wait)
          THEN 'approval_wait'
        -- Cancelled by the 24-hour card expiry (expireApprovals): all three, error_kind alone is not enough.
        WHEN v.status = 'cancelled' AND v.error_kind = 'timeout' AND EXISTS (SELECT FROM approvals p
            WHERE p.tenant_id = br_tenant() AND p.task_id = v.id AND p.status = 'expired')
          THEN 'approval_wait'
      END;
    END IF;
    IF v_reason IS NULL THEN
      RETURN QUERY SELECT 'not_allowed'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::text, NULL::jsonb, NULL::jsonb, NULL::jsonb, NULL::jsonb, NULL::jsonb, NULL::jsonb;
      RETURN;
    END IF;

    -- 3. Its open sub-tasks at every level (openDescendants), already locked with the task in step 1; locked again here
    -- (a no-op for those) in id order, for one that opened while this press waited (鎖順序 1); then the
    -- channel row (鎖順序 2; takeover.ts locks no channel before this), where B's new task may post, then cards (3).
    SELECT coalesce(array_agg(l.id ORDER BY l.id), ARRAY[]::text[]) INTO v_below FROM (
      WITH RECURSIVE below AS (
        SELECT c.id FROM agent_tasks c JOIN handoffs hc ON hc.tenant_id = c.tenant_id AND hc.id = c.handoff_id
          WHERE c.tenant_id = br_tenant() AND hc.parent_task_id = v.id
        UNION
        SELECT c.id FROM agent_tasks c JOIN handoffs hc ON hc.tenant_id = c.tenant_id AND hc.id = c.handoff_id
          JOIN below ON hc.parent_task_id = below.id WHERE c.tenant_id = br_tenant()
      )
      SELECT c.id FROM agent_tasks c JOIN below ON below.id = c.id
        WHERE c.tenant_id = br_tenant()
          AND c.status NOT IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
        ORDER BY c.id FOR UPDATE OF c
    ) l;
    PERFORM FROM channels c WHERE c.tenant_id = br_tenant() AND c.id = v.entry->>'channel_id' FOR NO KEY UPDATE;

    -- 4. The task and those sub-tasks end cancelled (spec Q6), as the cancel route ends them; `from` for the audit.
    WITH targets AS (
      SELECT c.id, c.status, CASE WHEN c.id = v.id THEN 0 ELSE 1 END AS rank FROM agent_tasks c
        WHERE c.tenant_id = br_tenant() AND (c.id = v.id OR c.id = ANY(v_below))
    ), ended AS (
      UPDATE agent_tasks c SET status = 'cancelled', error_kind = 'other', error_message = '已由同事接手。',
          updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
        FROM targets x WHERE c.tenant_id = br_tenant() AND c.id = x.id
        RETURNING c.id, c.agent_id, x.status AS from_status, x.rank
    )
    SELECT jsonb_agg(jsonb_build_object('id', e.id, 'agent_id', e.agent_id, 'from', e.from_status) ORDER BY e.rank, e.id),
        array_agg(e.id ORDER BY e.rank, e.id)
      INTO v_tasks, v_ids FROM ended e;

    PERFORM FROM messages m JOIN agent_tasks t ON t.tenant_id = m.tenant_id AND t.status_message_id = m.id
      WHERE t.tenant_id = br_tenant() AND t.id = ANY(v_below)
      ORDER BY m.id FOR NO KEY UPDATE OF m;
    WITH lines AS (
      UPDATE messages m SET body = br_task_status_text(t.id, 'cancelled')
        FROM agent_tasks t
        WHERE t.tenant_id = br_tenant() AND t.id = ANY(v_below) AND NOT t.local_touched
          AND m.tenant_id = t.tenant_id AND m.id = t.status_message_id AND m.author_id = t.origin_user_id
          AND m.kind = 'agent_summary' AND m.deleted_at IS NULL AND br_task_status_text(t.id, 'cancelled') IS NOT NULL
          AND m.body IS DISTINCT FROM br_task_status_text(t.id, 'cancelled')
        RETURNING m.id, m.channel_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('message_id', l.id, 'channel_id', l.channel_id) ORDER BY l.id),
        '[]'::jsonb)
      INTO v_lines FROM lines l;

    -- 5. Pending approval cards, kept drafts, decision cards, level raises and waiting 「請你接手」 cards of those tasks end.
    RETURN QUERY SELECT 'taken_over'::text, v.id, v.origin_user_id, v.agent_id, v.entry->>'channel_id',
      v.entry->>'topic', v.entry->>'message_id', v_reason, v_tasks,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.approval_id, 'origin_user_id', r.origin_user_id,
        'from', r.from_status) ORDER BY r.approval_id), '[]'::jsonb) FROM br_stop_approval_rows(v_ids) r),
      (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.decision_card_id, 'origin_user_id', r.origin_user_id)
        ORDER BY r.decision_card_id), '[]'::jsonb) FROM br_stop_decision_card_rows(v_ids) r),
      (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.level_raise_id, 'origin_user_id', r.origin_user_id,
        'task_id', r.task_id, 'from_level', r.from_level, 'to_level', r.to_level) ORDER BY r.level_raise_id), '[]'::jsonb)
        FROM br_stop_level_raise_rows(v_ids) r),
      (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.takeover_id, 'origin_user_id', r.origin_user_id,
        'task_id', r.task_id) ORDER BY r.takeover_id), '[]'::jsonb) FROM br_stop_takeover_rows(v_ids) r),
      v_lines;
  END $$;

-- ---- Already removed ----
-- Removing them again answers already_removed, so their copies are cleared here, by the same two functions. Runs again
-- without changing anything more.
DO $$
DECLARE
  v_task record;
BEGIN
  FOR v_task IN SELECT tenant_id, id FROM agent_tasks WHERE output_removed_at IS NOT NULL ORDER BY tenant_id, id LOOP
    PERFORM br_clear_task_copies(v_task.tenant_id, v_task.id, br_lock_task_copies(v_task.tenant_id, v_task.id));
  END LOOP;
END $$;

