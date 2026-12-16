
REVOKE INSERT, UPDATE ON authz_sync FROM brain_ripple_app;

CREATE FUNCTION br_authz_mark_pending(p_tenant text, p_type text, p_id text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_tenant() IS NULL OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'not this session''s workspace' USING ERRCODE = 'insufficient_privilege';
    END IF;
    INSERT INTO authz_sync (tenant_id, object_type, object_id) VALUES (br_tenant(), p_type, p_id)
      ON CONFLICT (tenant_id, object_type, object_id)
      DO UPDATE SET version = authz_sync.version + 1, updated_at = now();
  END $$;

CREATE FUNCTION br_authz_agent_lock(p_tenant text, p_agent text) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v bigint;
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'only a core member of this workspace locks an agent''s sync row' USING ERRCODE = 'insufficient_privilege';
    END IF;
    INSERT INTO authz_sync (tenant_id, object_type, object_id) VALUES (br_tenant(), 'agent', p_agent)
      ON CONFLICT DO NOTHING;
    SELECT s.version INTO v FROM authz_sync s
      WHERE s.tenant_id = br_tenant() AND s.object_type = 'agent' AND s.object_id = p_agent FOR UPDATE;
    RETURN v;
  END $$;

CREATE FUNCTION br_authz_agent_confirm(p_tenant text, p_agent text, p_version bigint) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'only a core member of this workspace confirms an agent''s sync row' USING ERRCODE = 'insufficient_privilege';
    END IF;
    UPDATE authz_sync SET synced_version = greatest(synced_version, least(p_version, version)), updated_at = now()
      WHERE tenant_id = br_tenant() AND object_type = 'agent' AND object_id = p_agent;
  END $$;

REVOKE ALL ON FUNCTION br_authz_mark_pending(text, text, text), br_authz_agent_lock(text, text),
  br_authz_agent_confirm(text, text, bigint)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_authz_mark_pending(text, text, text) TO brain_ripple_app, brain_ripple_sync;
GRANT EXECUTE ON FUNCTION br_authz_agent_lock(text, text), br_authz_agent_confirm(text, text, bigint) TO brain_ripple_app;
