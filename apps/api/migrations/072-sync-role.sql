
DO $$
BEGIN
  -- A deployment and a fresh local database already have it with a password; an older local volume gets a role
  -- without login here (pnpm dev:up then sets the local password, scripts/dev.mjs).
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'brain_ripple_sync') THEN
    CREATE ROLE brain_ripple_sync NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO brain_ripple_sync', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO brain_ripple_sync;
GRANT EXECUTE ON FUNCTION br_tenant(), br_user() TO brain_ripple_sync;

-- What AuthzSync reads and writes outside a user session (withSystemTenant: app.tenant_id only).
GRANT SELECT, INSERT, UPDATE ON authz_sync TO brain_ripple_sync;
CREATE POLICY authz_sync_sync ON authz_sync TO brain_ripple_sync
  USING (tenant_id = br_tenant()) WITH CHECK (tenant_id = br_tenant());
GRANT SELECT ON groups TO brain_ripple_sync;
CREATE POLICY group_read_sync ON groups FOR SELECT TO brain_ripple_sync USING (tenant_id = br_tenant());
-- A group's push reads its members directly (authz-sync.ts push 'group'); the rebuild lists the groups.
GRANT SELECT ON group_members TO brain_ripple_sync;
CREATE POLICY group_member_read_sync ON group_members FOR SELECT TO brain_ripple_sync USING (tenant_id = br_tenant());

REVOKE EXECUTE ON FUNCTION br_authz_agent(text), br_authz_channel_members(text), br_authz_kb_space(text),
  br_authz_kb_doc(text), br_bridge_sweep_tenants() FROM brain_ripple_app;
GRANT EXECUTE ON FUNCTION br_authz_agent(text), br_authz_channel_members(text), br_authz_kb_space(text),
  br_authz_kb_doc(text), br_authz_tiers(), br_bridge_sweep_tenants() TO brain_ripple_sync;

-- The app's two core-only uses. A refusal raises (never an empty answer): an empty snapshot pushed to OpenFGA would
-- clear the agent's grants.
CREATE FUNCTION br_authz_agent_for_admin(p_agent text) RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() THEN
      RAISE EXCEPTION 'only a core member reads an agent''s use list' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN br_authz_agent(p_agent);
  END $$;
CREATE FUNCTION br_authz_channel_members_for_admin(p_channel text) RETURNS TABLE (user_id text, role text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() THEN
      RAISE EXCEPTION 'only a core member reads a channel''s members here' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN QUERY SELECT m.user_id, m.role FROM br_authz_channel_members(p_channel) m;
  END $$;
REVOKE ALL ON FUNCTION br_authz_agent_for_admin(text), br_authz_channel_members_for_admin(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_authz_agent_for_admin(text), br_authz_channel_members_for_admin(text) TO brain_ripple_app;
