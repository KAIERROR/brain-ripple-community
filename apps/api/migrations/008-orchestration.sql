
CREATE TABLE staff_messages (
  id text NOT NULL CHECK (id ~ '^stm_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  owner_id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  role text NOT NULL CHECK (role IN ('user', 'staff')),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),
  task_id text,
  approval_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX staff_messages_owner ON staff_messages (tenant_id, owner_id, seq);

-- The fixed handoff JSON, stored as built. Append only.
CREATE TABLE handoffs (
  id text NOT NULL CHECK (id ~ '^hnd_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  origin_user_id text NOT NULL,
  to_agent_id text NOT NULL,
  hop int NOT NULL CHECK (hop BETWEEN 1 AND 3),
  parent_task_id text,
  body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, to_agent_id) REFERENCES agents(tenant_id, id)
);

CREATE TABLE agent_tasks (
  id text NOT NULL CHECK (id ~ '^tsk_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  handoff_id text NOT NULL,
  agent_id text NOT NULL,
  origin_user_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'waiting_bridge', 'running', 'awaiting_approval', 'blocked_policy',
    'succeeded', 'failed', 'cancelled', 'stopped')),
  runtime text NOT NULL CHECK (runtime IN ('bridge', 'cloud')),
  data_level text NOT NULL CHECK (data_level IN ('public', 'internal', 'confidential', 'secret')),
  claimed_by_bridge text,
  lease_until timestamptz,
  engine text,
  account text CHECK (account IN ('personal', 'company')),
  model_used text,
  summary text,
  result text,
  error_kind text,
  error_message text,
  run_record_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, handoff_id) REFERENCES handoffs(tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id)
);
CREATE INDEX agent_tasks_origin ON agent_tasks (tenant_id, origin_user_id, created_at DESC);
CREATE INDEX agent_tasks_open ON agent_tasks (tenant_id, origin_user_id, status)
  WHERE status IN ('queued', 'waiting_bridge', 'running', 'awaiting_approval');
CREATE INDEX agent_tasks_agent ON agent_tasks (tenant_id, agent_id);

CREATE TABLE approvals (
  id text NOT NULL CHECK (id ~ '^apr_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  task_id text NOT NULL,
  agent_id text NOT NULL,
  origin_user_id text NOT NULL,
  action text NOT NULL CHECK (length(action) <= 200),
  detail text NOT NULL CHECK (length(detail) <= 4000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'stopped')),
  decided_by text,
  decided_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks(tenant_id, id)
);
CREATE INDEX approvals_task ON approvals (tenant_id, task_id);

-- token_hash = HMAC-SHA-256(pepper, token). Tokens are 256-bit random values, so a slow password hash adds
-- nothing against guessing and would cost a hash per heartbeat; the pepper keeps a leaked table useless.
CREATE TABLE bridges (
  id text NOT NULL CHECK (id ~ '^brg_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  owner_id text NOT NULL,
  device_name text NOT NULL CHECK (length(device_name) BETWEEN 1 AND 60),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  accounts jsonb NOT NULL DEFAULT '[]',
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX bridges_owner ON bridges (tenant_id, owner_id);

-- Bridge text and step events. Kept 30 days (br_purge_task_events).
CREATE TABLE task_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  task_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('text', 'step', 'usage', 'action_request', 'handoff_request')),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks(tenant_id, id)
);
CREATE INDEX task_events_task ON task_events (tenant_id, task_id, id);
CREATE INDEX task_events_age ON task_events (created_at);

-- Run records of agent work: engine, account kind and the model actually used. No task content: the Work Graph
-- is readable tenant-wide and by the knowledge role.
ALTER TABLE run_records ADD COLUMN task_id text, ADD COLUMN engine text, ADD COLUMN account text, ADD COLUMN model_used text;

-- ---- Row level security ----------------------------------------------------------
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['staff_messages', 'handoffs', 'agent_tasks', 'approvals', 'bridges', 'task_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', relation);
  END LOOP;
END $$;

-- Owner of an agent (any kind) as seen without RLS; yes/no for the caller only.
CREATE FUNCTION br_owns_agent(p_tenant text, p_agent text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND EXISTS (SELECT FROM agents a
        WHERE a.tenant_id = p_tenant AND a.id = p_agent AND a.owner_id = br_user()) $$;

GRANT SELECT, INSERT ON staff_messages TO brain_ripple_app;
CREATE POLICY staff_message_own ON staff_messages TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user());

GRANT SELECT, INSERT ON handoffs TO brain_ripple_app;
CREATE POLICY handoff_read ON handoffs FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant()
  AND (origin_user_id = br_user() OR br_owns_agent(tenant_id, to_agent_id)));
CREATE POLICY handoff_create ON handoffs FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());

GRANT SELECT, INSERT ON agent_tasks TO brain_ripple_app;
GRANT UPDATE (status, claimed_by_bridge, lease_until, engine, account, model_used, summary, result, error_kind,
  error_message, run_record_id, updated_at, finished_at, data_level) ON agent_tasks TO brain_ripple_app;
CREATE POLICY task_read ON agent_tasks FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant()
  AND (origin_user_id = br_user() OR br_owns_agent(tenant_id, agent_id)));
CREATE POLICY task_create ON agent_tasks FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());
-- The asker runs the task; the agent owner may stop it (emergency stop scope mine).
CREATE POLICY task_update ON agent_tasks FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (origin_user_id = br_user() OR br_owns_agent(tenant_id, agent_id)))
  WITH CHECK (tenant_id = br_tenant());

GRANT SELECT, INSERT ON approvals TO brain_ripple_app;
GRANT UPDATE (status, decided_by, decided_at, delivered_at) ON approvals TO brain_ripple_app;
-- The API sets this transaction-local list only after checking the caller's current OpenFGA grants.
CREATE POLICY approval_read ON approvals FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant()
  AND (origin_user_id = br_user() OR (br_user() IS NOT NULL
    AND COALESCE(NULLIF(current_setting('app.approvable_agents', true), ''), '[]')::jsonb ? agent_id)));
CREATE POLICY approval_create ON approvals FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());
CREATE POLICY approval_update ON approvals FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (origin_user_id = br_user() OR br_owns_agent(tenant_id, agent_id)))
  WITH CHECK (tenant_id = br_tenant());

GRANT SELECT, INSERT ON bridges TO brain_ripple_app;
GRANT UPDATE (accounts, last_seen_at, revoked_at) ON bridges TO brain_ripple_app;
CREATE POLICY bridge_own ON bridges TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user());

GRANT SELECT, INSERT ON task_events TO brain_ripple_app;
CREATE POLICY task_event_read ON task_events FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant()
  AND EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = task_events.tenant_id AND t.id = task_events.task_id));
CREATE POLICY task_event_add ON task_events FOR INSERT TO brain_ripple_app WITH CHECK (tenant_id = br_tenant()
  AND EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = task_events.tenant_id AND t.id = task_events.task_id
    AND t.origin_user_id = br_user()));

-- ---- Definer helpers ---------------------------------------------------------------
-- Bridge authentication: the token hash is the secret, so the lookup works before a tenant is known.
-- Returns nothing for revoked Bridges.
CREATE FUNCTION br_bridge_by_token(p_hash text) RETURNS TABLE (id text, tenant_id text, owner_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT b.id, b.tenant_id, b.owner_id FROM bridges b WHERE b.token_hash = p_hash AND b.revoked_at IS NULL $$;

-- Agent busy/idle derived from all open tasks of the agent (any asker). Ids only; callable for agents the
-- caller just worked with.
CREATE FUNCTION br_refresh_agent_status(p_agent text) RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE agents a SET status = CASE WHEN EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = a.tenant_id
          AND t.agent_id = a.id AND t.status IN ('queued', 'running', 'awaiting_approval')) THEN 'busy'
          WHEN EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = a.tenant_id
          AND t.agent_id = a.id AND t.status = 'waiting_bridge') THEN 'waiting' ELSE 'idle' END
        WHERE a.tenant_id = br_tenant() AND a.id = p_agent AND br_user() IS NOT NULL
        RETURNING a.status $$;

-- Emergency stop for the whole tenant. Tenant admins only; returns the stopped task ids and their askers.
CREATE FUNCTION br_stop_tenant() RETURNS TABLE (task_id text, origin_user_id text, agent_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'tenant admin required' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM agent_tasks t WHERE t.tenant_id = br_tenant()
      AND t.status IN ('queued', 'waiting_bridge', 'running', 'awaiting_approval') ORDER BY t.id FOR UPDATE;
    UPDATE approvals p SET status = 'stopped', decided_by = br_user(), decided_at = now()
      WHERE p.tenant_id = br_tenant() AND p.status = 'pending';
    RETURN QUERY UPDATE agent_tasks t SET status = 'stopped', error_kind = 'other', error_message = '緊急停止',
        updated_at = now(), finished_at = now(), lease_until = NULL
      WHERE t.tenant_id = br_tenant() AND t.status IN ('queued', 'waiting_bridge', 'running', 'awaiting_approval')
      RETURNING t.id, t.origin_user_id, t.agent_id;
  END $$;

CREATE FUNCTION br_purge_task_events() RETURNS bigint
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ WITH gone AS (DELETE FROM task_events WHERE created_at < now() - interval '30 days' RETURNING 1)
        SELECT count(*) FROM gone $$;

REVOKE ALL ON FUNCTION br_owns_agent(text, text), br_bridge_by_token(text), br_refresh_agent_status(text),
  br_stop_tenant(), br_purge_task_events() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_owns_agent(text, text), br_bridge_by_token(text), br_refresh_agent_status(text),
  br_stop_tenant(), br_purge_task_events() TO brain_ripple_app;
