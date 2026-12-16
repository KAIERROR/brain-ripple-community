
-- Tenants with open Bridge work. Ids only.
CREATE FUNCTION br_bridge_sweep_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT t.tenant_id FROM agent_tasks t
        WHERE t.runtime = 'bridge' AND t.status IN ('queued', 'running', 'awaiting_approval') $$;

-- For the current tenant (app.tenant_id):
-- - running work held by a revoked or offline Bridge, or running work without a Bridge → queued when the asker
--   has another Bridge online, otherwise waiting_bridge;
-- - work awaiting approval on such a Bridge → unbound only (the card and its decision stay);
-- - queued work whose asker has no Bridge online → waiting_bridge.
-- Returns identifiers and statuses only.
CREATE FUNCTION br_sweep_bridge_tasks(p_online_secs double precision)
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
        CASE WHEN t.status = 'awaiting_approval' THEN 'awaiting_approval'
             WHEN EXISTS (SELECT FROM online o WHERE o.owner_id = t.origin_user_id) THEN 'queued'
             ELSE 'waiting_bridge' END AS new_status
      FROM agent_tasks t
      WHERE t.tenant_id = br_tenant() AND t.runtime = 'bridge' AND (
        (t.status IN ('running', 'awaiting_approval') AND t.claimed_by_bridge IS NOT NULL
          AND NOT EXISTS (SELECT FROM online o WHERE o.id = t.claimed_by_bridge))
        OR (t.status = 'running' AND t.claimed_by_bridge IS NULL)
        OR (t.status = 'queued' AND NOT EXISTS (SELECT FROM online o WHERE o.owner_id = t.origin_user_id)))
      ORDER BY t.id FOR UPDATE OF t SKIP LOCKED
    )
    UPDATE agent_tasks t SET status = s.new_status, claimed_by_bridge = NULL, lease_until = NULL, updated_at = now()
      FROM stale s WHERE t.tenant_id = s.tenant_id AND t.id = s.id
      RETURNING t.id, t.origin_user_id, t.agent_id, s.old_status, s.new_status;
  END $$;

REVOKE ALL ON FUNCTION br_bridge_sweep_tenants(), br_sweep_bridge_tasks(double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_bridge_sweep_tenants(), br_sweep_bridge_tasks(double precision) TO brain_ripple_app;
