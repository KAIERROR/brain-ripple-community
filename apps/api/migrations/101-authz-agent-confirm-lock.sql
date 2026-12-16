ALTER TABLE authz_sync ADD COLUMN agent_lock_xid xid8;

CREATE OR REPLACE FUNCTION br_authz_agent_lock(p_tenant text, p_agent text) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v bigint;
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'only a core member of this workspace locks an agent''s sync row' USING ERRCODE = 'insufficient_privilege';
    END IF;
    INSERT INTO authz_sync (tenant_id, object_type, object_id, agent_lock_xid)
      VALUES (br_tenant(), 'agent', p_agent, pg_current_xact_id())
      ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET agent_lock_xid = excluded.agent_lock_xid
      RETURNING version INTO v;
    RETURN v;
  END $$;

CREATE OR REPLACE FUNCTION br_authz_agent_confirm(p_tenant text, p_agent text, p_version bigint) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL OR NOT br_is_admin() OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'only a core member of this workspace confirms an agent''s sync row' USING ERRCODE = 'insufficient_privilege';
    END IF;
    UPDATE authz_sync SET synced_version = version, updated_at = now(), agent_lock_xid = NULL
      WHERE tenant_id = br_tenant() AND object_type = 'agent' AND object_id = p_agent
        AND agent_lock_xid = pg_current_xact_id_if_assigned() AND version = p_version;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'lock the agent sync row in this transaction and confirm the returned version'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END $$;

