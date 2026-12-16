
CREATE TABLE schedules (
  id text NOT NULL CHECK (id ~ '^sch_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  owner_id text NOT NULL,
  agent_id text NOT NULL,
  company boolean NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  instructions text NOT NULL CHECK (length(instructions) BETWEEN 1 AND 8000),
  trigger jsonb NOT NULL,
  completion jsonb NOT NULL,
  action_level text NOT NULL CHECK (action_level IN ('A0', 'A1', 'A2', 'A3')),
  data_level text NOT NULL CHECK (data_level IN ('public', 'internal', 'confidential', 'secret')),
  enabled boolean NOT NULL DEFAULT true,
  completed_at timestamptz,
  disabled_reason text CHECK (disabled_reason IN ('by_person', 'completed', 'owner_lost_access')),
  run_count integer NOT NULL DEFAULT 0,
  consecutive_failures integer NOT NULL DEFAULT 0,
  -- SHA-256 of the webhook token; the token itself is shown once and never stored.
  webhook_token_hash text CHECK (webhook_token_hash ~ '^[0-9a-f]{64}$'),
  -- Event triggers: the last audit_records.seq looked at. Condition triggers: last check and last result.
  event_cursor bigint NOT NULL DEFAULT 0,
  condition_met boolean NOT NULL DEFAULT false,
  condition_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX schedules_owner ON schedules (tenant_id, owner_id);
CREATE UNIQUE INDEX schedules_webhook ON schedules (webhook_token_hash) WHERE webhook_token_hash IS NOT NULL;

CREATE TABLE schedule_runs (
  id text NOT NULL CHECK (id ~ '^run_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL,
  schedule_id text NOT NULL,
  executor_id text,
  task_id text,
  test boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'waiting_owner', 'running', 'succeeded', 'failed', 'blocked_policy')),
  location text CHECK (location IN ('owner_bridge')),
  -- Cron firings: the minute they belong to. One slot never makes two runs.
  slot timestamptz,
  -- Report threshold: notified = told right away; digested = included in a daily summary.
  needs_person_notified boolean NOT NULL DEFAULT false,
  notified boolean NOT NULL DEFAULT false,
  digested boolean NOT NULL DEFAULT false,
  -- Triggers that arrived while this run still waited and were merged into it (count only, never their content).
  folded integer NOT NULL DEFAULT 0 CHECK (folded >= 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES schedules(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX schedule_runs_schedule ON schedule_runs (tenant_id, schedule_id, started_at DESC);
CREATE INDEX schedule_runs_open ON schedule_runs (tenant_id, status) WHERE finished_at IS NULL;
CREATE UNIQUE INDEX schedule_runs_slot ON schedule_runs (tenant_id, schedule_id, slot) WHERE slot IS NOT NULL;
CREATE INDEX schedule_runs_task ON schedule_runs (tenant_id, task_id) WHERE task_id IS NOT NULL;

-- People: the owner, and the core tier for company schedules. System work (scheduler, no signed-in user) sees
-- the tenant's schedules so it can fire them; it still acts on tasks only as the executing person.
ALTER TABLE schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE schedules FORCE ROW LEVEL SECURITY;
REVOKE ALL ON schedules FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON schedules TO brain_ripple_app;
CREATE POLICY schedule_access ON schedules TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (br_user() IS NULL OR owner_id = br_user() OR (company AND br_is_admin())))
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR owner_id = br_user() OR (company AND br_is_admin())));

ALTER TABLE schedule_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE schedule_runs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON schedule_runs FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON schedule_runs TO brain_ripple_app;
CREATE POLICY schedule_run_access ON schedule_runs TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM schedules s
    WHERE s.tenant_id = schedule_runs.tenant_id AND s.id = schedule_runs.schedule_id))
  WITH CHECK (tenant_id = br_tenant() AND EXISTS (SELECT FROM schedules s
    WHERE s.tenant_id = schedule_runs.tenant_id AND s.id = schedule_runs.schedule_id));

-- Tenants with schedules, for the minute tick and the daily digest (ids only).
CREATE FUNCTION br_schedule_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT s.tenant_id FROM schedules s $$;
REVOKE ALL ON FUNCTION br_schedule_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_schedule_tenants() TO brain_ripple_app;

-- Webhook: the token hash is the secret, so the lookup works before a tenant is known. Returns a row only for an
-- enabled webhook schedule with that exact id and hash; otherwise nothing (the route answers 401 either way).
CREATE FUNCTION br_schedule_by_webhook(p_id text, p_hash text) RETURNS TABLE (tenant_id text, schedule_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT s.tenant_id, s.id FROM schedules s
    WHERE s.id = p_id AND s.webhook_token_hash = p_hash AND s.enabled AND s.completed_at IS NULL
      AND s.trigger->>'kind' = 'webhook' $$;
REVOKE ALL ON FUNCTION br_schedule_by_webhook(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_schedule_by_webhook(text, text) TO brain_ripple_app;
