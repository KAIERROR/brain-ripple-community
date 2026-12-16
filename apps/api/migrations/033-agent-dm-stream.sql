
ALTER TABLE agent_tasks
  ADD COLUMN action_ceiling text CHECK (action_ceiling IN ('A0', 'A1', 'A2', 'A3')),
  ADD COLUMN message_id text,
  ADD COLUMN progress text CHECK (char_length(progress) <= 200),
  ADD COLUMN stream_seq integer NOT NULL DEFAULT 0,
  -- A Codex 補充指示 restarts the run: the task is queued again, but the Bridge that ran it may claim it only once
  -- its old run is gone from its heartbeat (so the old run's `stopped` can never end the new run).
  ADD COLUMN restart_hold text,
  ADD COLUMN restart_hold_at timestamptz,
  ADD COLUMN skill_id text;
GRANT UPDATE (action_ceiling, message_id, progress, stream_seq, restart_hold, restart_hold_at, skill_id) ON agent_tasks TO brain_ripple_app;

ALTER TABLE task_events ADD COLUMN seq integer;
CREATE UNIQUE INDEX task_events_stream ON task_events (tenant_id, task_id, seq) WHERE seq IS NOT NULL;
ALTER TABLE task_events DROP CONSTRAINT task_events_type_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_type_check CHECK (type IN (
  'text', 'step', 'usage', 'action_request', 'handoff_request', 'engine_changed', 'text_delta', 'level_raise_request'));

-- 「＋ 新對話」: the first message of a new context in an Agent DM.
ALTER TABLE staff_messages ADD COLUMN context_start boolean NOT NULL DEFAULT false;

-- ---- Attachments (dm.ts attachmentRecord; stored here by id, never under their name) ----------------------------
CREATE TABLE attachments (
  id text PRIMARY KEY CHECK (id ~ '^att_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  owner_id text NOT NULL,
  agent_id text NOT NULL,
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 200),
  mime_type text NOT NULL CHECK (mime_type IN ('text/plain', 'text/markdown', 'application/pdf', 'image/png',
    'image/jpeg', 'image/gif', 'image/webp')),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 10485760),
  data_level text NOT NULL CHECK (data_level IN ('public', 'internal', 'confidential', 'secret')),
  content bytea NOT NULL,
  task_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id),
  CHECK (octet_length(content) = size)
);
CREATE INDEX attachments_task ON attachments (tenant_id, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX attachments_unsent ON attachments (tenant_id, owner_id, created_at) WHERE task_id IS NULL;

-- ---- Level raises (dm.ts levelRaiseRecord) ------------------------------------------------------------------------
CREATE TABLE level_raises (
  id text PRIMARY KEY CHECK (id ~ '^lvr_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  task_id text NOT NULL,
  agent_id text NOT NULL,
  origin_user_id text NOT NULL,
  from_level text NOT NULL CHECK (from_level IN ('A0', 'A1', 'A2')),
  to_level text NOT NULL CHECK (to_level IN ('A1', 'A2')),
  abilities jsonb NOT NULL DEFAULT '[]',
  reason text NOT NULL CHECK (char_length(reason) <= 1000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  requested_by_bridge text,
  decided_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id),
  CHECK (from_level < to_level)
);
-- One open card per task.
CREATE UNIQUE INDEX level_raises_one_pending ON level_raises (tenant_id, task_id) WHERE status = 'pending';
CREATE INDEX level_raises_mine ON level_raises (tenant_id, origin_user_id, created_at);

-- ---- 補充指示 (dm.ts taskInstruction) ------------------------------------------------------------------------------
CREATE TABLE task_instructions (
  id text PRIMARY KEY CHECK (id ~ '^ins_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  task_id text NOT NULL,
  origin_user_id text NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  delivery text NOT NULL CHECK (delivery IN ('live', 'restart')),
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id)
);
CREATE INDEX task_instructions_task ON task_instructions (tenant_id, task_id, created_at);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['attachments', 'level_raises', 'task_instructions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', relation);
  END LOOP;
END $$;

GRANT SELECT, INSERT, DELETE ON attachments TO brain_ripple_app;
GRANT UPDATE (task_id) ON attachments TO brain_ripple_app;
CREATE POLICY attachment_own ON attachments TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user());

GRANT SELECT, INSERT ON level_raises TO brain_ripple_app;
GRANT UPDATE (status, decided_at, delivered_at) ON level_raises TO brain_ripple_app;
CREATE POLICY level_raise_own ON level_raises TO brain_ripple_app
  USING (tenant_id = br_tenant() AND origin_user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());

GRANT SELECT, INSERT ON task_instructions TO brain_ripple_app;
GRANT UPDATE (delivered_at) ON task_instructions TO brain_ripple_app;
CREATE POLICY task_instruction_own ON task_instructions TO brain_ripple_app
  USING (tenant_id = br_tenant() AND origin_user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());

CREATE FUNCTION br_stop_level_raises(p_task_ids text[], p_tenant_scope boolean)
RETURNS TABLE (level_raise_id text, origin_user_id text, task_id text, from_level text, to_level text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    UPDATE level_raises r SET status = 'expired', decided_at = now()
      WHERE r.tenant_id = br_tenant() AND r.status = 'pending' AND EXISTS (
        SELECT FROM agent_tasks t WHERE t.tenant_id = r.tenant_id AND t.id = r.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
          AND ((p_tenant_scope AND br_is_admin()) OR
            (NOT p_tenant_scope AND r.task_id = ANY(p_task_ids)
              AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))))
      )
      RETURNING r.id, r.origin_user_id, r.task_id, r.from_level, r.to_level
  $$;
REVOKE ALL ON FUNCTION br_stop_level_raises(text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stop_level_raises(text[], boolean) TO brain_ripple_app;
