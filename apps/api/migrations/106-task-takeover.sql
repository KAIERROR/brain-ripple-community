
ALTER TABLE agent_tasks
  -- The result summary posted when the task ended (channelSummary stage 'result'), next to status_message_id (068).
  ADD COLUMN result_message_id text,
  -- On A's old task: who took it over and the new task.
  ADD COLUMN taken_over_by text,
  ADD COLUMN taken_over_task_id text,
  -- On B's new task: the task and the person it was taken over from.
  ADD COLUMN taken_over_from_task_id text,
  ADD COLUMN taken_over_from_user_id text;
CREATE UNIQUE INDEX agent_tasks_result_message ON agent_tasks (tenant_id, result_message_id)
  WHERE result_message_id IS NOT NULL;
-- Never granted (008:147-149 grants UPDATE per column); revoked explicitly so a later blanket grant reads as a choice.
REVOKE UPDATE (result_message_id, taken_over_by, taken_over_task_id, taken_over_from_task_id, taken_over_from_user_id)
  ON agent_tasks FROM brain_ripple_app;

CREATE FUNCTION br_task_takeover_once() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' THEN
      IF num_nonnulls(NEW.result_message_id, NEW.taken_over_by, NEW.taken_over_task_id, NEW.taken_over_from_task_id,
          NEW.taken_over_from_user_id) > 0 THEN
        RAISE EXCEPTION 'takeover columns are written by their functions only' USING ERRCODE = '42501';
      END IF;
    ELSIF (OLD.result_message_id IS NOT NULL AND NEW.result_message_id IS DISTINCT FROM OLD.result_message_id)
        OR (OLD.taken_over_by IS NOT NULL AND NEW.taken_over_by IS DISTINCT FROM OLD.taken_over_by)
        OR (OLD.taken_over_task_id IS NOT NULL AND NEW.taken_over_task_id IS DISTINCT FROM OLD.taken_over_task_id)
        OR (OLD.taken_over_from_task_id IS NOT NULL
          AND NEW.taken_over_from_task_id IS DISTINCT FROM OLD.taken_over_from_task_id)
        OR (OLD.taken_over_from_user_id IS NOT NULL
          AND NEW.taken_over_from_user_id IS DISTINCT FROM OLD.taken_over_from_user_id) THEN
      RAISE EXCEPTION 'takeover columns are written once' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_tasks_takeover_once
  BEFORE INSERT OR UPDATE OF result_message_id, taken_over_by, taken_over_task_id, taken_over_from_task_id,
    taken_over_from_user_id ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION br_task_takeover_once();

-- Records the task's result summary, once: the asker's own ended task, the asker's own agent_summary, not removed,
-- posted in the task's channel (as br_set_task_status_message_id) no earlier than the task, and not another task's
-- status or result message. True when recorded.
CREATE FUNCTION br_set_task_result_message_id(p_task text, p_message text) RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH recorded AS (
      UPDATE agent_tasks t SET result_message_id = m.id
        FROM handoffs h, messages m
        WHERE t.tenant_id = br_tenant() AND t.id = p_task AND t.origin_user_id = br_user() AND t.result_message_id IS NULL
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
          AND h.tenant_id = t.tenant_id AND h.id = t.handoff_id AND coalesce(h.body->'entry'->>'kind', '') <> 'agent_dm'
          AND m.tenant_id = t.tenant_id AND m.id = p_message AND m.author_id = t.origin_user_id
          AND m.kind = 'agent_summary' AND m.deleted_at IS NULL AND m.created_at >= t.created_at
          AND m.channel_id = coalesce(CASE WHEN h.body->'entry'->>'kind' = 'channel' THEN h.body->'entry'->>'channel_id' END,
            h.body->'context'->>'channel_id')
          AND NOT EXISTS (SELECT FROM agent_tasks o WHERE o.tenant_id = m.tenant_id
            AND (o.status_message_id = m.id OR o.result_message_id = m.id))
        RETURNING t.id
    )
    SELECT EXISTS (SELECT FROM recorded)
  $$;
REVOKE ALL ON FUNCTION br_set_task_result_message_id(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_set_task_result_message_id(text, text) TO brain_ripple_app;

-- ---- Ending the cards of ended tasks: one body each, shared (spec §4, Q9) -------------------------------------------
-- The row changes of br_stop_approvals (069), br_stop_decision_cards (034) and br_stop_level_raises (033), for the
-- given tasks, which must already be ended. No permission check here: the callers decide which tasks. Not SECURITY
-- DEFINER and no EXECUTE for the app, so only the definers below (run as their owner) reach them.
CREATE FUNCTION br_stop_approval_rows(p_task_ids text[])
RETURNS TABLE (approval_id text, origin_user_id text, from_status text)
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH ended AS (
      SELECT p.id, p.status FROM approvals p
      WHERE p.tenant_id = br_tenant() AND p.status IN ('pending', 'kept') AND p.task_id = ANY(p_task_ids) AND EXISTS (
        SELECT FROM agent_tasks t WHERE t.tenant_id = p.tenant_id AND t.id = p.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped'))
      ORDER BY p.id
      FOR UPDATE OF p
    )
    UPDATE approvals p SET status = 'stopped', decided_by = br_user(), decided_at = now()
      FROM ended WHERE p.tenant_id = br_tenant() AND p.id = ended.id
      RETURNING p.id, p.origin_user_id, ended.status
  $$;
REVOKE ALL ON FUNCTION br_stop_approval_rows(text[]) FROM PUBLIC;

CREATE FUNCTION br_stop_decision_card_rows(p_task_ids text[])
RETURNS TABLE (decision_card_id text, origin_user_id text)
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
    UPDATE decision_cards d SET status = 'stopped'
      WHERE d.tenant_id = br_tenant() AND d.status = 'pending' AND d.task_id = ANY(p_task_ids) AND EXISTS (
        SELECT FROM agent_tasks t WHERE t.tenant_id = d.tenant_id AND t.id = d.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped'))
      RETURNING d.id, d.origin_user_id
  $$;
REVOKE ALL ON FUNCTION br_stop_decision_card_rows(text[]) FROM PUBLIC;

CREATE FUNCTION br_stop_level_raise_rows(p_task_ids text[])
RETURNS TABLE (level_raise_id text, origin_user_id text, task_id text, from_level text, to_level text)
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$
    UPDATE level_raises r SET status = 'expired', decided_at = now()
      WHERE r.tenant_id = br_tenant() AND r.status = 'pending' AND r.task_id = ANY(p_task_ids) AND EXISTS (
        SELECT FROM agent_tasks t WHERE t.tenant_id = r.tenant_id AND t.id = r.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped'))
      RETURNING r.id, r.origin_user_id, r.task_id, r.from_level, r.to_level
  $$;
REVOKE ALL ON FUNCTION br_stop_level_raise_rows(text[]) FROM PUBLIC;

-- the waiting 「請你接手」 cards (takeovers, 140) of those tasks, as br_stop_takeovers cancels them. plpgsql, not
-- sql: a new database runs 106 before 140 makes the table, and only a plpgsql body is not checked when created.
CREATE FUNCTION br_stop_takeover_rows(p_task_ids text[])
RETURNS TABLE (takeover_id text, origin_user_id text, task_id text)
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN QUERY
      WITH ended AS (
        SELECT k.id FROM takeovers k
        WHERE k.tenant_id = br_tenant() AND k.state = 'waiting' AND k.task_id = ANY(p_task_ids) AND EXISTS (
          SELECT FROM agent_tasks t WHERE t.tenant_id = k.tenant_id AND t.id = k.task_id
            AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped'))
        ORDER BY k.id
        FOR UPDATE OF k
      )
      UPDATE takeovers k SET state = 'cancelled'
        FROM ended WHERE k.tenant_id = br_tenant() AND k.id = ended.id
        RETURNING k.id, k.origin_user_id, k.task_id;
  END $$;
REVOKE ALL ON FUNCTION br_stop_takeover_rows(text[]) FROM PUBLIC;

-- The three stop functions keep their signatures, grants and rule (the task is ended, and the caller asked for it,
-- owns its agent, or stops the tenant as a core member); they pick the tasks and hand them to the shared bodies.
-- Only tasks with an open card are listed, so a tenant-wide stop does not collect every ended task.
CREATE OR REPLACE FUNCTION br_stop_approvals(p_task_ids text[], p_tenant_scope boolean)
RETURNS TABLE (approval_id text, origin_user_id text, from_status text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT * FROM br_stop_approval_rows(ARRAY(
      SELECT t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND ((p_tenant_scope AND br_is_admin()) OR (NOT p_tenant_scope AND t.id = ANY(p_task_ids)
          AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))))
        AND EXISTS (SELECT FROM approvals p WHERE p.tenant_id = t.tenant_id AND p.task_id = t.id
          AND p.status IN ('pending', 'kept'))))
  $$;

CREATE OR REPLACE FUNCTION br_stop_decision_cards(p_task_ids text[], p_tenant_scope boolean)
RETURNS TABLE (decision_card_id text, origin_user_id text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT * FROM br_stop_decision_card_rows(ARRAY(
      SELECT t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND ((p_tenant_scope AND br_is_admin()) OR (NOT p_tenant_scope AND t.id = ANY(p_task_ids)
          AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))))
        AND EXISTS (SELECT FROM decision_cards d WHERE d.tenant_id = t.tenant_id AND d.task_id = t.id
          AND d.status = 'pending')))
  $$;

CREATE OR REPLACE FUNCTION br_stop_level_raises(p_task_ids text[], p_tenant_scope boolean)
RETURNS TABLE (level_raise_id text, origin_user_id text, task_id text, from_level text, to_level text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT * FROM br_stop_level_raise_rows(ARRAY(
      SELECT t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND ((p_tenant_scope AND br_is_admin()) OR (NOT p_tenant_scope AND t.id = ANY(p_task_ids)
          AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))))
        AND EXISTS (SELECT FROM level_raises r WHERE r.tenant_id = t.tenant_id AND r.task_id = t.id
          AND r.status = 'pending')))
  $$;

CREATE FUNCTION br_takeover_begin(p_message_id text, p_wait interval)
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
        h.hop, h.parent_task_id, h.body->'entry' AS entry, a.kind AS agent_kind
      INTO v
      FROM agent_tasks t JOIN handoffs h ON h.tenant_id = t.tenant_id AND h.id = t.handoff_id
        JOIN agents a ON a.tenant_id = t.tenant_id AND a.id = t.agent_id
      WHERE t.tenant_id = br_tenant() AND t.id = v_id;
    IF v.agent_kind = 'team' AND v.entry->>'kind' = 'channel' AND v.hop = 1 AND v.parent_task_id IS NULL
        AND NOT v.claimed_local AND NOT v.local_touched AND v.taken_over_by IS NULL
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
REVOKE ALL ON FUNCTION br_takeover_begin(text, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_takeover_begin(text, interval) TO brain_ripple_app;

-- Links A's old task and B's new one, after br_takeover_begin and dispatchDirect in the same transaction. Refuses
-- (42501) unless: the old task was stopped by a takeover in this transaction (cancelled with the takeover's error
-- message, updated_at = now(), now() being fixed for the transaction), the new task was created in it
-- (created_at = now()), B asked for the new task and not the old one, both use the same Agent and the same channel
-- @ message (a hop-1 channel task), and none of the four columns is set yet.
CREATE FUNCTION br_takeover_link(p_old text, p_new text, p_reason text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_asker text;
  BEGIN
    IF br_user() IS NULL OR br_tenant() IS NULL THEN RAISE EXCEPTION 'session required' USING ERRCODE = '42501'; END IF;
    IF p_reason IS NULL OR p_reason <> ALL (ARRAY['failed', 'bridge_offline', 'asker_left', 'approval_wait']) THEN
      RAISE EXCEPTION 'unknown takeover reason' USING ERRCODE = '22023';
    END IF;
    UPDATE agent_tasks o SET taken_over_by = br_user(), taken_over_task_id = n.id
      FROM agent_tasks n, handoffs ho, handoffs hn
      WHERE o.tenant_id = br_tenant() AND o.id = p_old AND o.origin_user_id <> br_user()
        AND o.status = 'cancelled' AND o.error_kind = 'other' AND o.error_message = '已由同事接手。'
        AND o.updated_at = now() AND o.taken_over_by IS NULL AND o.taken_over_task_id IS NULL
        AND n.tenant_id = o.tenant_id AND n.id = p_new AND n.id <> o.id AND n.origin_user_id = br_user()
        AND n.created_at = now() AND n.agent_id = o.agent_id
        AND n.taken_over_from_task_id IS NULL AND n.taken_over_from_user_id IS NULL
        AND ho.tenant_id = o.tenant_id AND ho.id = o.handoff_id AND hn.tenant_id = n.tenant_id AND hn.id = n.handoff_id
        AND ho.body->'entry'->>'kind' = 'channel' AND hn.body->'entry'->>'kind' = 'channel'
        AND hn.body->'entry'->>'channel_id' = ho.body->'entry'->>'channel_id'
        AND hn.body->'entry'->>'message_id' = ho.body->'entry'->>'message_id'
        AND hn.hop = 1 AND hn.parent_task_id IS NULL
      RETURNING o.origin_user_id INTO v_asker;
    IF v_asker IS NULL THEN RAISE EXCEPTION 'not a takeover of this transaction' USING ERRCODE = '42501'; END IF;
    UPDATE agent_tasks n SET taken_over_from_task_id = p_old, taken_over_from_user_id = v_asker
      WHERE n.tenant_id = br_tenant() AND n.id = p_new;
  END $$;
REVOKE ALL ON FUNCTION br_takeover_link(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_takeover_link(text, text, text) TO brain_ripple_app;

-- Tells the asker in her 幕僚 DM that a colleague took her task over (spec §5 step 7, §6): one fixed line, built here
-- from the names on file (the app passes no text), on the task the caller took over in this transaction (taken_over_by
-- is the caller, updated_at = now(): br_takeover_begin stopped it and br_takeover_link linked it in this transaction),
-- once per task. The app does not call it when the asker left the company (asker_left). Returns the new staff message
-- id, or NULL when nothing was written.
CREATE FUNCTION br_takeover_notice(p_old text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v record;
    v_line text;
    v_id text;
  BEGIN
    IF br_user() IS NULL OR br_tenant() IS NULL THEN RETURN NULL; END IF;
    SELECT t.id, t.origin_user_id, coalesce(b.name, '') AS taker, coalesce(c.name, '') AS room
      INTO v
      FROM agent_tasks t JOIN handoffs h ON h.tenant_id = t.tenant_id AND h.id = t.handoff_id
        JOIN channels c ON c.tenant_id = t.tenant_id AND c.id = h.body->'entry'->>'channel_id'
        LEFT JOIN "user" b ON b.id = t.taken_over_by
      WHERE t.tenant_id = br_tenant() AND t.id = p_old AND t.taken_over_by = br_user() AND t.taken_over_task_id IS NOT NULL
        AND t.updated_at = now() AND h.body->'entry'->>'kind' = 'channel';
    IF v.id IS NULL THEN RETURN NULL; END IF;
    v_line := v.taker || ' 接手了你在 #' || v.room || ' 交辦的工作。原工作已停止，待核准和待決定的卡已作廢。';
    IF EXISTS (SELECT FROM staff_messages s WHERE s.tenant_id = br_tenant() AND s.owner_id = v.origin_user_id
        AND s.task_id = v.id AND s.body = v_line) THEN
      RETURN NULL;
    END IF;
    v_id := 'stm_' || gen_random_uuid()::text;
    INSERT INTO staff_messages (id, tenant_id, owner_id, role, body, task_id)
      VALUES (v_id, br_tenant(), v.origin_user_id, 'staff', v_line, v.id);
    RETURN v_id;
  END $$;
REVOKE ALL ON FUNCTION br_takeover_notice(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_takeover_notice(text) TO brain_ripple_app;

-- ---- The status message's new word (068) ----------------------------------------------------------------------------
-- 'taken_over': 「<A> 交辦的工作已由 <B> 接手。」, B being whoever took the task over (read here, never passed in).
-- NULL for a task nobody took over.
CREATE OR REPLACE FUNCTION br_task_status_text(p_task_id text, p_word text) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce(u.name, '')
      || CASE WHEN h.body->'entry'->>'kind' IS DISTINCT FROM 'channel' OR (h.hop = 2 AND h.parent_task_id IS NULL)
           THEN ' 的幕僚分派的工作' ELSE ' 交辦的工作' END
      || CASE p_word WHEN 'waiting' THEN '等待中' WHEN 'running' THEN '進行中' WHEN 'succeeded' THEN '完成'
           WHEN 'succeeded_below' THEN '完成，結果見下方' WHEN 'failed' THEN '失敗' WHEN 'cancelled' THEN '已取消'
           WHEN 'stopped' THEN '已停止' WHEN 'blocked_policy' THEN '因資料政策未執行' WHEN 'ended' THEN '已結束'
           WHEN 'taken_over' THEN CASE WHEN t.taken_over_by IS NOT NULL THEN '已由 ' || coalesce(b.name, '') || ' 接手' END
         END
      || '。'
    FROM agent_tasks t JOIN handoffs h ON h.tenant_id = t.tenant_id AND h.id = t.handoff_id
      LEFT JOIN "user" u ON u.id = t.origin_user_id
      LEFT JOIN "user" b ON b.id = t.taken_over_by
    WHERE t.tenant_id = br_tenant() AND t.id = p_task_id
  $$;

-- As 068, plus: once a task is taken over, its line only reads 'taken_over', and only the one who took it over sets it
-- (A's ended task has no other change to show); 'taken_over' is refused for a task nobody took over.
CREATE OR REPLACE FUNCTION br_set_task_status_message(p_task_id text, p_word text)
RETURNS TABLE (message_id text, channel_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF p_word IS NULL OR p_word <> ALL (ARRAY['waiting', 'running', 'succeeded', 'succeeded_below', 'failed', 'cancelled',
        'stopped', 'blocked_policy', 'ended', 'taken_over']) THEN
      RAISE EXCEPTION 'unknown status word' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY UPDATE messages m SET body = br_task_status_text(t.id, p_word)
      FROM agent_tasks t
      WHERE t.tenant_id = br_tenant() AND t.id = p_task_id
        AND CASE WHEN t.taken_over_by IS NULL THEN p_word <> 'taken_over' AND t.origin_user_id = br_user()
          ELSE p_word = 'taken_over' AND t.taken_over_by = br_user() END
        AND m.tenant_id = t.tenant_id AND m.id = t.status_message_id AND m.author_id = t.origin_user_id
        AND m.kind = 'agent_summary' AND m.deleted_at IS NULL AND br_task_status_text(t.id, p_word) IS NOT NULL
        AND m.body IS DISTINCT FROM br_task_status_text(t.id, p_word)
      RETURNING m.id, m.channel_id;
  END $$;
