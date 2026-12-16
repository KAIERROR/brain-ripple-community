
ALTER TABLE agent_tasks
  ADD COLUMN claimed_local boolean NOT NULL DEFAULT false,
  ADD COLUMN local_touched boolean NOT NULL DEFAULT false,
  ADD COLUMN origin text NOT NULL DEFAULT 'person' CHECK (origin IN ('person', 'schedule'));
GRANT UPDATE (claimed_local, local_touched) ON agent_tasks TO brain_ripple_app;
-- Runs started before this migration: every task of a request a schedule run started.
UPDATE agent_tasks t SET origin = 'schedule' WHERE EXISTS (SELECT FROM schedule_runs r
  JOIN agent_tasks s ON s.tenant_id = r.tenant_id AND s.id = r.task_id
  WHERE s.tenant_id = t.tenant_id AND s.request_id = t.request_id);

CREATE FUNCTION br_bridge_left_member(p_hash text) RETURNS TABLE (tenant_id text, owner_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT b.tenant_id, b.owner_id FROM bridges b
    WHERE b.token_hash = p_hash AND b.revoked_at IS NOT NULL
      AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = b.tenant_id AND m."userId" = b.owner_id) $$;
REVOKE ALL ON FUNCTION br_bridge_left_member(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_bridge_left_member(text) TO brain_ripple_app;
