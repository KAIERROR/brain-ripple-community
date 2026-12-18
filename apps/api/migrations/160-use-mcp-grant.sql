CREATE FUNCTION br_use_mcp_grant(p_task text, p_server_key text, p_tool text, p_schema_hash text) RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT g.id FROM agent_tasks t CROSS JOIN LATERAL br_task_conversation(t.id) c
      JOIN bridges b ON b.tenant_id = t.tenant_id AND b.id = t.claimed_by_bridge
      JOIN computer_use_grants g ON g.tenant_id = t.tenant_id AND g.user_id = t.origin_user_id
        AND g.agent_id = t.agent_id
        AND g.dm_agent_id = c.dm_agent
        AND g.conversation_start_id = c.start_id
        AND g.bridge_id = b.id
    WHERE t.tenant_id = br_tenant() AND t.id = p_task AND t.origin_user_id = br_user()
      AND g.server_key = p_server_key
      AND g.tool = p_tool
      AND g.schema_hash = p_schema_hash
      AND g.ended_at IS NULL
      AND g.expires_at > clock_timestamp()
      AND b.owner_id = br_user() AND b.revoked_at IS NULL AND b.desktop_key IS NOT NULL AND NOT b.desktop_key_mismatch
    LIMIT 1
  $$;
REVOKE ALL ON FUNCTION br_use_mcp_grant(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_use_mcp_grant(text, text, text, text) TO brain_ripple_app;
