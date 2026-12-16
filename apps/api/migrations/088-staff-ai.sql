
CREATE TABLE staff_plans (
  id text NOT NULL CHECK (id ~ '^spl_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  request_id text NOT NULL CHECK (request_id ~ '^req_[A-Za-z0-9_-]{1,64}$'),
  -- NULL when the plan fell back before any task was made (offline, no_feature, quota).
  plan_task_id text,
  status text NOT NULL CHECK (status IN ('planning', 'dispatched', 'proposed', 'confirmed', 'cancelled', 'expired',
    'fallback')),
  -- What the rules need to fall back: action_level, data_level, the context ids, whether it came from a channel.
  input jsonb NOT NULL CHECK (jsonb_typeof(input) = 'object' AND pg_column_size(input) <= 16384),
  candidate_ids text[] NOT NULL CHECK (cardinality(candidate_ids) <= 20),
  items jsonb CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 5),
  level text CHECK (level IN ('A0', 'A1', 'A2', 'A3')),
  summary text CHECK (char_length(summary) <= 200),
  fallback_reason text CHECK (fallback_reason IN ('offline', 'no_feature', 'quota', 'timeout', 'engine_failed',
    'bad_format', 'no_target')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, request_id),
  FOREIGN KEY (tenant_id, plan_task_id) REFERENCES agent_tasks(tenant_id, id),
  CONSTRAINT staff_plans_confirmed_when CHECK (status <> 'confirmed' OR decided_at IS NOT NULL),
  -- A reason exactly when the plan fell back to the rules.
  CONSTRAINT staff_plans_fallback_reason CHECK ((status = 'fallback') = (fallback_reason IS NOT NULL))
);
CREATE INDEX staff_plans_owner ON staff_plans (tenant_id, owner_id, created_at DESC);
-- The sweep works in one workspace at a time under its row security, so the workspace leads.
CREATE INDEX staff_plans_due ON staff_plans (tenant_id, status, expires_at) WHERE status IN ('planning', 'proposed');

CREATE TABLE staff_ai_usage (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  day date NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (tenant_id, user_id, day)
);

ALTER TABLE staff_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_plans FORCE ROW LEVEL SECURITY;
ALTER TABLE staff_ai_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_ai_usage FORCE ROW LEVEL SECURITY;
REVOKE ALL ON staff_plans, staff_ai_usage FROM PUBLIC;
-- No DELETE (a plan is kept with its request; leaving deletes it in br_remove_member_rows). Who, which request, what
-- the rules need and what the AI was offered are fixed once written: UPDATE is only what the plan's life changes.
GRANT SELECT ON staff_plans TO brain_ripple_app;
GRANT INSERT (id, tenant_id, owner_id, request_id, plan_task_id, status, input, candidate_ids, items, level, summary,
  fallback_reason, decided_at, expires_at) ON staff_plans TO brain_ripple_app;
GRANT UPDATE (plan_task_id, status, items, level, summary, fallback_reason, decided_at, expires_at)
  ON staff_plans TO brain_ripple_app;
GRANT SELECT, INSERT ON staff_ai_usage TO brain_ripple_app;
GRANT UPDATE (count) ON staff_ai_usage TO brain_ripple_app;

-- Only the person's own rows. A foreign key check skips RLS, so the plan's task must also be the person's own 幕僚 plan
-- task (read under agent_tasks' own row security: the asker sees their tasks).
CREATE POLICY staff_plans_own ON staff_plans TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND (plan_task_id IS NULL OR EXISTS (
    SELECT FROM agent_tasks t WHERE t.tenant_id = staff_plans.tenant_id AND t.id = staff_plans.plan_task_id
      AND t.origin_user_id = br_user() AND t.origin = 'staff_plan')));
CREATE POLICY staff_ai_usage_own ON staff_ai_usage TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());

CREATE FUNCTION br_staff_ai_per_day() RETURNS integer
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$ SELECT 50 $$;
GRANT EXECUTE ON FUNCTION br_staff_ai_per_day() TO brain_ripple_app;

-- The second line under the API's count: a row is always today's (Taipei), only today's row changes, the count never
-- goes down (failed and dropped plans stay counted) and never passes the daily limit.
CREATE FUNCTION br_staff_ai_usage_cap() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE today date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.day := today;
    ELSIF OLD.day <> today OR NEW.day <> OLD.day THEN
      RAISE EXCEPTION 'staff AI usage: only today''s count changes' USING ERRCODE = 'check_violation';
    ELSIF NEW.count < OLD.count THEN
      RAISE EXCEPTION 'staff AI usage: the count never goes down' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.count > br_staff_ai_per_day() THEN
      RAISE EXCEPTION 'staff AI usage: at most % a day', br_staff_ai_per_day() USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_staff_ai_usage_cap() FROM PUBLIC;
CREATE TRIGGER staff_ai_usage_cap BEFORE INSERT OR UPDATE ON staff_ai_usage
  FOR EACH ROW EXECUTE FUNCTION br_staff_ai_usage_cap();

-- A 幕僚 plan task (origin 'staff_plan') runs only on a Bridge (AI-2: the person's own; the claim checks which one).
-- 'a2a' is for (119), which rebuilds this same CHECK: both list every value, so neither order drops one.
ALTER TABLE agent_tasks DROP CONSTRAINT agent_tasks_origin_check;
ALTER TABLE agent_tasks ADD CONSTRAINT agent_tasks_origin_check CHECK (origin IN ('person', 'schedule', 'staff_plan', 'a2a'));
ALTER TABLE agent_tasks ADD CONSTRAINT agent_tasks_staff_plan_bridge CHECK (origin <> 'staff_plan' OR runtime = 'bridge');
CREATE POLICY task_staff_plan_create ON agent_tasks AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND (origin <> 'staff_plan' OR (
    origin_user_id = br_user() AND runtime = 'bridge' AND coalesce(action_ceiling, 'A0') = 'A0'
    AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = agent_tasks.tenant_id AND a.id = agent_tasks.agent_id
      AND a.kind = 'staff' AND a.owner_id = br_user())
    AND EXISTS (SELECT FROM handoffs h WHERE h.tenant_id = agent_tasks.tenant_id AND h.id = agent_tasks.handoff_id
      AND h.origin_user_id = br_user() AND h.to_agent_id = agent_tasks.agent_id AND h.hop = 1 AND h.parent_task_id IS NULL
      AND h.body->>'action_level' = 'A0'))));
CREATE POLICY task_staff_plan_update ON agent_tasks AS RESTRICTIVE FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant())
  WITH CHECK (tenant_id = br_tenant() AND (origin <> 'staff_plan' OR coalesce(action_ceiling, 'A0') = 'A0'));

-- What the Bridge says it can do, from its heartbeat (contracts bridge.ts heartbeatRequest.features). Only names the
-- contract knows; a new one needs a migration.
ALTER TABLE bridges ADD COLUMN features text[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(features) <= 8 AND features <@ ARRAY['staff_plan_v1']::text[]);
GRANT UPDATE (features) ON bridges TO brain_ripple_app;

-- 034's body, and a 幕僚 plan task is never moved back to queued or waiting_bridge (spec §1 7): sweepStaffPlans falls
-- it back to the rules instead.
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
      WHERE t.tenant_id = br_tenant() AND t.runtime = 'bridge' AND t.origin <> 'staff_plan' AND (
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
