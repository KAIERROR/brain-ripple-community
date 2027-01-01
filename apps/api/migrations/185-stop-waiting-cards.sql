-- 「停止」 also stops the dispatch cards that have not started yet and would start by themselves, in the same transaction
-- as the stop: a card waiting for its asker's confirmation, and a card held by an Agent that would get a task now. Such a
-- card becomes 'stopped', which is final: the sweep and every other way that opens a card's task find nothing to open, and
-- a confirmation after the stop is refused. A card made after the stop carries nothing of it and starts as usual.

-- The cards a stop looks at: few next to the done and stopped ones, which stay in the table.
CREATE INDEX dispatch_cards_waiting ON dispatch_cards (tenant_id, id)
  WHERE status IN ('needs_confirm', 'pending', 'in_progress', 'transfer_pending');

-- The cards the stop ends, with who asked for each, its status before and whether a pending transfer request of it was
-- withdrawn with it. Scope as br_stop_mine / br_stop_tenant: mine are the cards I asked for and the cards held by an Agent
-- I own; everyone is every card of the company. The core tier only, as the stop itself.
-- It writes as the table owner, so a card stops even when its asker no longer reads its level, and it writes what the
-- guards of the card and event tables would: version + 1, the time, and one 'stopped' event by the person who pressed stop.
-- Ids and statuses only: no title or instructions.
--
-- Two statements, in this order:
-- 1. Lock every card that may have to stop, in id order, judging by the card's own columns only. A card changed while
--    this waits for its lock is checked again with its new columns.
-- 2. Decide in a statement of its own, which sees what was committed while the first one waited (a confirmation, a
--    rejected transfer, a task opened just then). A card stops when it
--    - waits for its asker's confirmation;
--    - is held by an Agent and has a task that has not ended: one opened while the stop ran, as the stop ended the rest;
--    - is pending or in progress for an Agent that would get a task now (br_dispatch_task_next says 'open');
--    - waits for a transfer decision and would get a task when it went back to its status before the request: the rule of
--      br_dispatch_task_next with status_before_request for the status.
--    Any other card stays as it is, and its lock is held until the stop commits.
CREATE FUNCTION br_stop_waiting_cards(p_everyone boolean)
  RETURNS TABLE (card_id text, origin_user_id text, previous_status text, transfer_withdrawn boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  #variable_conflict use_column
  DECLARE
    v_tenant text := br_tenant();
    v_user text := br_user();
    v_at timestamptz;
    v_locked text[];
    v_card record;
    v_request text;
  BEGIN
    IF v_user IS NULL THEN RAISE EXCEPTION 'signed-in person required' USING ERRCODE = '42501'; END IF;
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'core tier required' USING ERRCODE = '42501'; END IF;
    IF p_everyone IS NULL THEN RAISE EXCEPTION 'scope required' USING ERRCODE = '22004'; END IF;

    WITH picked AS MATERIALIZED (
      SELECT c.id FROM dispatch_cards c
       WHERE c.tenant_id = v_tenant
         AND c.status IN ('needs_confirm', 'pending', 'in_progress', 'transfer_pending')
         AND (c.status = 'needs_confirm' OR c.assignee_kind = 'agent')
         AND (p_everyone OR c.origin_user_id = v_user
              OR (c.assignee_kind = 'agent' AND br_owns_agent(c.tenant_id, c.assignee_id)))
       ORDER BY c.id FOR UPDATE)
    SELECT coalesce(array_agg(picked.id ORDER BY picked.id), '{}') INTO v_locked FROM picked;

    v_at := clock_timestamp();
    FOR v_card IN
      SELECT c.id, c.origin_user_id, c.status FROM dispatch_cards c
        -- What br_dispatch_task_next reads, for a card waiting for a transfer decision only.
        LEFT JOIN LATERAL (SELECT t.status, t.created_at, t.updated_at FROM agent_tasks t WHERE c.status = 'transfer_pending'
          AND t.tenant_id = c.tenant_id AND t.dispatch_card_id = c.id AND t.agent_id = c.assignee_id
          ORDER BY t.created_at DESC, t.id DESC LIMIT 1) last ON true
        LEFT JOIN LATERAL (SELECT e.actor_kind, e.occurred_at FROM dispatch_card_events e WHERE c.status = 'transfer_pending'
          AND e.tenant_id = c.tenant_id AND e.card_id = c.id AND e.type = 'redo'
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) redo ON true
       WHERE c.tenant_id = v_tenant AND c.id = ANY (v_locked)
         AND (c.status = 'needs_confirm'
           OR (c.assignee_kind = 'agent' AND (
             EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = c.tenant_id AND t.dispatch_card_id = c.id
               AND t.status NOT IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped'))
             OR (c.status IN ('pending', 'in_progress') AND br_dispatch_task_next(c.tenant_id, c.id) = 'open')
             OR (c.status = 'transfer_pending' AND CASE
                 WHEN last.status NOT IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped') THEN NULL
                 WHEN last.status IN ('cancelled', 'stopped') AND last.updated_at >= redo.occurred_at THEN 'ended'
                 WHEN c.status_before_request = 'in_progress' AND redo.occurred_at > coalesce(last.created_at, '-infinity')
                   THEN CASE WHEN redo.actor_kind = 'user' OR c.redo_count <= 3 THEN 'open' ELSE 'redo_limit' END
                 WHEN last.status IS NOT NULL THEN 'ended'
                 WHEN c.status_before_request = 'pending' THEN 'open' END = 'open'))))
       ORDER BY c.id
    LOOP
      SELECT r.id INTO v_request FROM dispatch_transfer_requests r
        WHERE r.tenant_id = v_tenant AND r.card_id = v_card.id AND r.status = 'pending';
      -- The pending request is withdrawn by dispatch_cards_withdraw_on_close, after the card's row is locked.
      UPDATE dispatch_cards c SET status = 'stopped', status_before_request = NULL, version = c.version + 1, updated_at = v_at
        WHERE c.tenant_id = v_tenant AND c.id = v_card.id;
      INSERT INTO dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note, occurred_at)
        VALUES ('dce_' || replace(gen_random_uuid()::text, '-', ''), v_tenant, v_card.id, 'stopped', 'user', v_user,
          '停止 Agent 時，這張卡還沒開工，已一起停止。', v_at);
      card_id := v_card.id;
      origin_user_id := v_card.origin_user_id;
      previous_status := v_card.status;
      transfer_withdrawn := v_request IS NOT NULL AND EXISTS (SELECT FROM dispatch_transfer_requests r
        WHERE r.tenant_id = v_tenant AND r.id = v_request AND r.status = 'withdrawn');
      RETURN NEXT;
    END LOOP;
  END $$;

REVOKE ALL ON FUNCTION br_stop_waiting_cards(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stop_waiting_cards(boolean) TO brain_ripple_app;

