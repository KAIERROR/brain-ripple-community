
-- A dispatch card held by an Agent has a task of that Agent. The card's asker asks for it, never the Agent's owner.
-- dispatch-tasks.ts opens and stops these tasks; this file is the second line of defence.

-- ---- The card of a task, and one unfinished task per card ----
-- dispatch_card_id is set when the task is made and never changes: the app role gets no UPDATE on it. The final statuses are
-- the contract's finalTaskStatuses; an integration test compares them.
ALTER TABLE agent_tasks ADD COLUMN dispatch_card_id text,
  ADD FOREIGN KEY (tenant_id, dispatch_card_id) REFERENCES dispatch_cards (tenant_id, id);
CREATE UNIQUE INDEX agent_tasks_one_per_dispatch_card ON agent_tasks (tenant_id, dispatch_card_id)
  WHERE dispatch_card_id IS NOT NULL AND status NOT IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped');
CREATE INDEX agent_tasks_dispatch_card ON agent_tasks (tenant_id, dispatch_card_id) WHERE dispatch_card_id IS NOT NULL;
-- Was this request's notice written? br_dispatch_task_due asks this for every card waiting on its asker.
CREATE INDEX staff_messages_request ON staff_messages (tenant_id, request_id) WHERE request_id IS NOT NULL;

-- ---- What the Agent that holds a card needs now ----
-- 'open': a task, because it never had one or the work was sent back after its last one. A person's sending back always
-- opens one; an Agent's does up to the card's third time, so two Agents cannot use up the asker's quota between them
-- ('redo_limit' from the fourth). 'ended': its last task ended and nothing was sent back since, or it was cancelled or
-- stopped after that. Null: nothing, as while a task of it is unfinished.
-- Only for the two functions below, which run as the owner.
CREATE FUNCTION br_dispatch_task_next(p_tenant text, p_card text) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE
          WHEN last.status NOT IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped') THEN NULL
          -- Cancelled or stopped after the work came back: someone wanted it to end, an emergency stop most of all.
          WHEN last.status IN ('cancelled', 'stopped') AND last.updated_at >= redo.occurred_at THEN 'ended'
          WHEN c.status = 'in_progress' AND redo.occurred_at > coalesce(last.created_at, '-infinity')
            THEN CASE WHEN redo.actor_kind = 'user' OR c.redo_count <= 3 THEN 'open' ELSE 'redo_limit' END
          WHEN last.status IS NOT NULL THEN 'ended'
          WHEN c.status = 'pending' THEN 'open' END
        FROM dispatch_cards c
          LEFT JOIN LATERAL (SELECT t.status, t.created_at, t.updated_at FROM agent_tasks t WHERE t.tenant_id = c.tenant_id
            AND t.dispatch_card_id = c.id AND t.agent_id = c.assignee_id ORDER BY t.created_at DESC, t.id DESC LIMIT 1) last ON true
          LEFT JOIN LATERAL (SELECT e.actor_kind, e.occurred_at FROM dispatch_card_events e WHERE e.tenant_id = c.tenant_id
            AND e.card_id = c.id AND e.type = 'redo' ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) redo ON true
        WHERE c.tenant_id = p_tenant AND c.id = p_card AND c.assignee_kind = 'agent' AND c.status IN ('pending', 'in_progress') $$;
REVOKE ALL ON FUNCTION br_dispatch_task_next(text, text) FROM PUBLIC;

-- A card's task is for the Agent that holds the card now and for the card's own asker, while the card is pending or the
-- function above says 'open', and never for an Agent that br_dispatch_reclaimable finds below the card or its work item.
CREATE FUNCTION br_dispatch_task_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT EXISTS (SELECT FROM public.dispatch_cards c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.dispatch_card_id
        AND (c.status = 'pending' OR public.br_dispatch_task_next(c.tenant_id, c.id) = 'open')
        AND c.assignee_kind = 'agent' AND c.assignee_id = NEW.agent_id
        AND c.origin_user_id = NEW.origin_user_id) THEN
      RAISE EXCEPTION 'a dispatch card''s task is for its Agent and its asker, while it is pending or sent back' USING ERRCODE = '23514';
    END IF;
    IF public.br_dispatch_reclaimable(NEW.tenant_id, NEW.dispatch_card_id) THEN
      RAISE EXCEPTION 'this Agent does not read the dispatch card''s level' USING ERRCODE = '23514';
    END IF;
    -- The time of this very write, not of the transaction's start: a card sent back in between is not older than its task.
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_task_guard() FROM PUBLIC;
CREATE TRIGGER agent_tasks_dispatch_card_guard BEFORE INSERT ON agent_tasks
  FOR EACH ROW WHEN (NEW.dispatch_card_id IS NOT NULL) EXECUTE FUNCTION br_dispatch_task_guard();

-- ---- What is left to do for a card (null: for every card) ----
-- The Agent to open a task for, the tasks to stop, what to tell the asker once, and the request id that notice carries (one
-- per last task, so a card told about is no longer due). A person gets only the cards they are the asker of; the system's
-- sweep (no user) gets the company's. Ids only.
-- A task stops when its card was stopped, went to someone else, or was taken back by the asker (a returned event written
-- by a person while an Agent held it). A card the Agent returned or submitted itself leaves its task to end by itself.
-- An Agent never gets the same card twice (dispatch_cards.handler_ids), so its tasks of a card are all of one stay.
CREATE FUNCTION br_dispatch_task_due(p_card text) RETURNS TABLE (card_id text, origin_user_id text, open_agent_id text,
    stop_task_ids text[], tell text, tell_request_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT due.id, due.origin_user_id, CASE WHEN due.next = 'open' THEN due.assignee_id END, due.stop_tasks,
          CASE WHEN due.untold THEN due.next END, CASE WHEN due.untold THEN due.request_id END
        FROM (SELECT c.id, c.origin_user_id, c.updated_at, c.assignee_id, n.next, r.request_id,
            coalesce(n.next IN ('ended', 'redo_limit') AND NOT EXISTS (SELECT FROM staff_messages m WHERE m.tenant_id = c.tenant_id
              AND m.owner_id = c.origin_user_id AND m.request_id = r.request_id), false) AS untold,
            ARRAY(SELECT t.id FROM agent_tasks t WHERE t.tenant_id = c.tenant_id AND t.dispatch_card_id = c.id
              AND t.status NOT IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
              AND (c.status = 'stopped' OR c.assignee_kind <> 'agent' OR c.assignee_id <> t.agent_id
                OR (c.status = 'returned' AND EXISTS (SELECT FROM dispatch_card_events e WHERE e.tenant_id = c.tenant_id
                  AND e.card_id = c.id AND e.type = 'returned' AND e.actor_kind = 'user' AND e.occurred_at >= t.created_at)))
              ORDER BY t.id) AS stop_tasks
          FROM dispatch_cards c
            CROSS JOIN LATERAL (SELECT br_dispatch_task_next(c.tenant_id, c.id) AS next) n
            -- Only a notice needs it: made from the Agent's last task (the card, if it never had one).
            CROSS JOIN LATERAL (SELECT CASE WHEN n.next IN ('ended', 'redo_limit') THEN 'req_' || encode(sha256(convert_to(
              'dispatch ended ' || coalesce((SELECT t.id FROM agent_tasks t WHERE t.tenant_id = c.tenant_id AND t.dispatch_card_id = c.id
                AND t.agent_id = c.assignee_id ORDER BY t.created_at DESC, t.id DESC LIMIT 1), c.id), 'UTF8')), 'hex') END AS request_id) r
          WHERE br_tenant() IS NOT NULL AND c.tenant_id = br_tenant()
            AND (p_card IS NULL OR c.id = p_card) AND (br_user() IS NULL OR c.origin_user_id = br_user())) due
        WHERE due.next = 'open' OR due.untold OR cardinality(due.stop_tasks) > 0
        ORDER BY due.updated_at DESC, due.id LIMIT 200 $$;
REVOKE ALL ON FUNCTION br_dispatch_task_due(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_task_due(text) TO brain_ripple_app;

-- ---- The cap counts work sent on to another Agent ----
-- A card counts for its first executor when it was made, and for every other Agent once, when that Agent's first task was
-- opened: work sent back is the same work. A cap does not refuse sending on.
CREATE OR REPLACE FUNCTION br_dispatch_cap_hit(p_tenant text, p_origin text, p_assignee_kind text, p_assignee_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ WITH given AS (
          SELECT c.handler_ids[1] AS assignee, c.created_at
          FROM dispatch_cards c
          WHERE c.tenant_id = p_tenant AND c.origin_user_id = p_origin AND c.auto AND c.status <> 'needs_confirm'
          UNION ALL
          SELECT 'agent:' || t.agent_id, min(t.created_at)
          FROM agent_tasks t JOIN dispatch_cards c ON c.tenant_id = t.tenant_id AND c.id = t.dispatch_card_id
          WHERE t.tenant_id = p_tenant AND t.origin_user_id = p_origin AND c.auto AND 'agent:' || t.agent_id <> c.handler_ids[1]
          GROUP BY c.id, t.agent_id),
        sent AS (
          SELECT given.assignee, (given.created_at AT TIME ZONE 'Asia/Taipei') AS at FROM given
          WHERE given.created_at >= (date_trunc('day', clock_timestamp() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei'))
        SELECT CASE
          WHEN p_tenant IS DISTINCT FROM br_tenant() OR p_origin IS DISTINCT FROM br_user() THEN 'denied'
          WHEN (SELECT count(*) FROM sent) >= 10 THEN 'day'
          WHEN (SELECT count(*) FROM sent WHERE at >= date_trunc('hour', clock_timestamp() AT TIME ZONE 'Asia/Taipei')) >= 3 THEN 'hour'
          WHEN (SELECT count(*) FROM sent WHERE assignee = p_assignee_kind || ':' || p_assignee_id) >= 3 THEN 'assignee'
          END $$;
