
-- (1)
REVOKE EXECUTE ON FUNCTION br_authz_tiers() FROM brain_ripple_app;

CREATE FUNCTION br_authz_tiers_for_core() RETURNS TABLE (user_id text, tier text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF br_user() IS NULL OR br_tier() IS DISTINCT FROM 'core' THEN
      RAISE EXCEPTION 'only a core member reads every tier' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN QUERY SELECT t.user_id, t.tier FROM member_tiers t JOIN "member" m ON m."organizationId" = t.tenant_id
      AND m."userId" = t.user_id WHERE t.tenant_id = br_tenant() ORDER BY t.user_id;
  END $$;
REVOKE ALL ON FUNCTION br_authz_tiers_for_core() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_authz_tiers_for_core() TO brain_ripple_app;

-- (2)
REVOKE EXECUTE ON FUNCTION br_kb_tenants(), br_schedule_tenants(), br_attachment_sweep_tenants(integer),
  br_dm_file_sweep_tenants(), br_departed_dm_file_tenants(), br_core_tier_change_tenants(),
  br_stale_core_invitation_tenants() FROM brain_ripple_app;
REVOKE EXECUTE ON FUNCTION br_kb_tenants() FROM brain_ripple_knowledge;
GRANT EXECUTE ON FUNCTION br_kb_tenants(), br_schedule_tenants(), br_attachment_sweep_tenants(integer),
  br_dm_file_sweep_tenants(), br_departed_dm_file_tenants(), br_core_tier_change_tenants(),
  br_stale_core_invitation_tenants() TO brain_ripple_sync;

-- (3) Same test as 030, limited to the ids given and to this workspace.
DROP FUNCTION br_authz_unsynced_agents();
CREATE FUNCTION br_authz_unsynced_agents(p_ids text[]) RETURNS SETOF text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF cardinality(p_ids) > 1000 THEN
      RAISE EXCEPTION 'at most 1000 agent ids at a time' USING ERRCODE = 'program_limit_exceeded';
    END IF;
    RETURN QUERY SELECT a.id FROM agents a WHERE a.tenant_id = br_tenant() AND a.kind = 'team' AND a.id = ANY (p_ids) AND (
          EXISTS (SELECT FROM authz_sync s WHERE s.tenant_id = a.tenant_id AND s.object_type = 'agent'
            AND s.object_id = a.id AND s.synced_version < s.version)
          OR EXISTS (SELECT FROM authz_sync s WHERE s.tenant_id = a.tenant_id AND s.object_type = 'tenant'
            AND s.object_id = a.tenant_id AND s.synced_version < s.version)
          OR EXISTS (SELECT FROM authz_sync s WHERE s.tenant_id = a.tenant_id AND s.object_type = 'channel'
            AND s.object_id = a.channel_scope_id AND s.synced_version < s.version)
          OR EXISTS (SELECT FROM agent_grants g JOIN authz_sync s ON s.tenant_id = g.tenant_id
              AND s.synced_version < s.version AND g.subject IN ('channel', 'group') AND s.object_type = g.subject
              AND s.object_id = g.subject_id
            WHERE g.tenant_id = a.tenant_id AND g.agent_id = a.id)
          OR EXISTS (SELECT FROM agent_exclusions x JOIN authz_sync s ON s.tenant_id = x.tenant_id
              AND s.synced_version < s.version AND x.subject = 'group' AND s.object_type = 'group'
              AND s.object_id = x.subject_id
            WHERE x.tenant_id = a.tenant_id AND x.agent_id = a.id));
  END $$;
REVOKE ALL ON FUNCTION br_authz_unsynced_agents(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_authz_unsynced_agents(text[]) TO brain_ripple_app;
