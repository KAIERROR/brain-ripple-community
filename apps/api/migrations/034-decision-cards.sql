
ALTER TABLE agent_tasks DROP CONSTRAINT agent_tasks_status_check;
ALTER TABLE agent_tasks ADD CONSTRAINT agent_tasks_status_check CHECK (
  status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold',
    'blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped'));
DROP INDEX agent_tasks_open;
CREATE INDEX agent_tasks_open ON agent_tasks (tenant_id, origin_user_id, status)
  WHERE status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold');

ALTER TABLE task_events DROP CONSTRAINT task_events_type_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_type_check CHECK (type IN (
  'text', 'step', 'usage', 'action_request', 'handoff_request', 'engine_changed', 'text_delta', 'level_raise_request',
  'decision_request'));

-- ---- A3 cards: 「保留草稿」 and resubmission ---------------------------------------------------------------------
ALTER TABLE approvals DROP CONSTRAINT approvals_status_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_status_check CHECK (
  status IN ('pending', 'approved', 'rejected', 'expired', 'stopped', 'kept', 'resubmitted'));
ALTER TABLE approvals
  -- On a resubmitted card: the kept card it came from. One kept card leads to at most one new card (unique).
  ADD COLUMN resubmitted_from text,
  -- The decider's note (approvalDecision.note), e.g. why it was kept or rejected.
  ADD COLUMN note text CHECK (char_length(note) <= 1000),
  ADD FOREIGN KEY (tenant_id, resubmitted_from) REFERENCES approvals (tenant_id, id);
CREATE UNIQUE INDEX approvals_resubmitted_once ON approvals (tenant_id, resubmitted_from) WHERE resubmitted_from IS NOT NULL;
GRANT UPDATE (note) ON approvals TO brain_ripple_app;

-- ---- Decision cards (a2a.ts decisionCardRecord) ------------------------------------------------------------------
CREATE TABLE decision_cards (
  id text PRIMARY KEY CHECK (id ~ '^dcc_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  task_id text NOT NULL,
  agent_id text NOT NULL,
  origin_user_id text NOT NULL,
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 1000),
  options jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array' AND jsonb_array_length(options) BETWEEN 2 AND 4),
  recommended jsonb,
  risk text NOT NULL DEFAULT '' CHECK (char_length(risk) <= 1000),
  on_timeout text NOT NULL DEFAULT 'stay' CHECK (on_timeout IN ('stay', 'recommended', 'cancel')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'expired', 'stopped')),
  answer jsonb,
  -- How the card ended for the Bridge: answered by the asker, or the timeout rule (heartbeat decisions outcome).
  outcome text CHECK (outcome IN ('answered', 'timeout_recommended', 'timeout_cancel')),
  answered_at timestamptz,
  due_at timestamptz NOT NULL,
  requested_by_bridge text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id),
  CHECK ((status = 'answered') = (answer IS NOT NULL))
);
-- One open card per task.
CREATE UNIQUE INDEX decision_cards_one_pending ON decision_cards (tenant_id, task_id) WHERE status = 'pending';
CREATE INDEX decision_cards_mine ON decision_cards (tenant_id, origin_user_id, status, due_at);

ALTER TABLE decision_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision_cards FORCE ROW LEVEL SECURITY;
REVOKE ALL ON decision_cards FROM PUBLIC;
GRANT SELECT, INSERT ON decision_cards TO brain_ripple_app;
GRANT UPDATE (status, answer, outcome, answered_at, delivered_at) ON decision_cards TO brain_ripple_app;
CREATE POLICY decision_card_own ON decision_cards TO brain_ripple_app
  USING (tenant_id = br_tenant() AND origin_user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());

-- Emergency stop and cancel end open decision cards with their tasks. Same rule as br_stop_approvals.
CREATE FUNCTION br_stop_decision_cards(p_task_ids text[], p_tenant_scope boolean)
RETURNS TABLE (decision_card_id text, origin_user_id text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    UPDATE decision_cards d SET status = 'stopped'
      WHERE d.tenant_id = br_tenant() AND d.status = 'pending' AND EXISTS (
        SELECT FROM agent_tasks t WHERE t.tenant_id = d.tenant_id AND t.id = d.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
          AND ((p_tenant_scope AND br_is_admin()) OR
            (NOT p_tenant_scope AND d.task_id = ANY(p_task_ids)
              AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))))
      )
      RETURNING d.id, d.origin_user_id
  $$;
REVOKE ALL ON FUNCTION br_stop_decision_cards(text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stop_decision_cards(text[], boolean) TO brain_ripple_app;

-- ---- Open statuses in the definer functions (latest bodies: 021, 011) ---------------------------------------------
CREATE OR REPLACE FUNCTION br_stop_mine() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL THEN RAISE EXCEPTION 'session required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold')
        AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))
        ORDER BY t.id FOR UPDATE
    )
    UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
      FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;
CREATE OR REPLACE FUNCTION br_stop_tenant() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'tenant admin required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_tasks AS MATERIALIZED (
      SELECT t.tenant_id, t.id FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.status IN ('queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold')
        ORDER BY t.id FOR UPDATE
    )
    UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL, retry_at = NULL
      FROM open_tasks o WHERE t.tenant_id = o.tenant_id AND t.id = o.id
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;

-- An agent waiting on its asker's decision is still busy; a kept draft (on_hold) leaves it idle.
CREATE OR REPLACE FUNCTION br_refresh_agent_status(p_agent text) RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE agents a SET status = CASE WHEN EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = a.tenant_id
          AND t.agent_id = a.id AND t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_decision')) THEN 'busy'
          WHEN EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = a.tenant_id
          AND t.agent_id = a.id AND t.status IN ('waiting_bridge', 'waiting_quota')) THEN 'waiting' ELSE 'idle' END
        WHERE a.tenant_id = br_tenant() AND a.id = p_agent AND br_user() IS NOT NULL
        RETURNING a.status $$;

CREATE OR REPLACE FUNCTION br_bridge_sweep_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT t.tenant_id FROM agent_tasks t
        WHERE t.runtime = 'bridge' AND t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_decision') $$;

-- As 011, with awaiting_decision kept like awaiting_approval (only unbound). on_hold is never touched.
CREATE OR REPLACE FUNCTION br_sweep_bridge_tasks(p_online_secs double precision)
RETURNS TABLE (task_id text, origin_user_id text, agent_id text, from_status text, to_status text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_tenant() IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH online AS MATERIALIZED (
      SELECT b.id, b.owner_id FROM bridges b WHERE b.tenant_id = br_tenant() AND b.revoked_at IS NULL
        AND b.last_seen_at > now() - make_interval(secs => p_online_secs)
    ), stale AS MATERIALIZED (
      SELECT t.tenant_id, t.id, t.status AS old_status,
        CASE WHEN t.status IN ('awaiting_approval', 'awaiting_decision') THEN t.status
             WHEN EXISTS (SELECT FROM online o WHERE o.owner_id = t.origin_user_id) THEN 'queued'
             ELSE 'waiting_bridge' END AS new_status
      FROM agent_tasks t
      WHERE t.tenant_id = br_tenant() AND t.runtime = 'bridge' AND (
        (t.status IN ('running', 'awaiting_approval', 'awaiting_decision') AND t.claimed_by_bridge IS NOT NULL
          AND NOT EXISTS (SELECT FROM online o WHERE o.id = t.claimed_by_bridge))
        OR (t.status = 'running' AND t.claimed_by_bridge IS NULL)
        OR (t.status = 'queued' AND NOT EXISTS (SELECT FROM online o WHERE o.owner_id = t.origin_user_id)))
      ORDER BY t.id FOR UPDATE OF t SKIP LOCKED
    )
    UPDATE agent_tasks t SET status = s.new_status, claimed_by_bridge = NULL, lease_until = NULL, updated_at = now()
      FROM stale s WHERE t.tenant_id = s.tenant_id AND t.id = s.id
      RETURNING t.id, t.origin_user_id, t.agent_id, s.old_status, s.new_status;
  END $$;

ALTER TABLE decisions ADD COLUMN decided_at timestamptz;
UPDATE decisions SET decided_at = updated_at WHERE status IN ('decided', 'superseded');
