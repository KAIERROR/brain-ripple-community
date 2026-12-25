-- A grant for the whole conversation (an App, or an MCP tool) is made only with the person's own 幕僚 or personal Agent;
-- for any other Agent the decision is refused whole (the card stays waiting, the route answers 403). Each use checks the
-- same, so a grant whose Agent is a team Agent, or no longer the person's, does not count. Owner and kind are never
-- changed by the app (test/app-writable/agents.ts), so that is what the check at use is for. The four functions are
-- 135's and 182's otherwise.

-- Whether the Agent is the person's own 幕僚 or one of their own personal Agents. Asked only by the four functions below,
-- which run as their owner; nobody else may call it.
CREATE FUNCTION br_own_agent(p_agent text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT EXISTS (SELECT FROM agents a WHERE a.tenant_id = br_tenant() AND a.id = p_agent AND a.owner_id = p_user
      AND a.kind IN ('staff', 'personal'))
  $$;
REVOKE ALL ON FUNCTION br_own_agent(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION br_make_computer_use_grant(p_approval text) RETURNS TABLE (grant_id text, ended_id text, ended_reason text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    card record;
    made text := 'cug_' || gen_random_uuid();
    made_at timestamptz := clock_timestamp();
    old_id text;
    old_reason text;
  BEGIN
    SELECT p.agent_id, c.dm_agent, c.start_id, p.requested_by_bridge AS bridge,
        p.computer_use->'app'->>'bundle_id' AS bundle, p.computer_use->'app'->>'name' AS app INTO card
      FROM approvals p CROSS JOIN LATERAL br_task_conversation(p.task_id) c
        JOIN bridges b ON b.tenant_id = p.tenant_id AND b.id = p.requested_by_bridge
      WHERE p.tenant_id = br_tenant() AND p.id = p_approval AND p.origin_user_id = br_user() AND p.decided_by = br_user()
        AND p.kind = 'computer_use' AND p.status = 'approved' AND p.scope = 'conversation_app' AND p.desktop_proof IS NOT NULL
        AND b.owner_id = br_user() AND b.revoked_at IS NULL AND b.desktop_key IS NOT NULL
        AND b.computer_use_enabled AND NOT b.desktop_key_mismatch;
    IF NOT FOUND THEN RETURN; END IF;
    -- Everything else holds; only the person's own 幕僚 or personal Agent, both the one at work and the one of the DM.
    IF NOT br_own_agent(card.agent_id, br_user()) OR NOT br_own_agent(card.dm_agent, br_user()) THEN
      RAISE EXCEPTION 'conversation grant: own staff or personal agent only' USING ERRCODE = '42501';
    END IF;
    UPDATE computer_use_grants g SET ended_at = made_at,
        end_reason = CASE WHEN g.expires_at <= made_at THEN 'expired' ELSE 'replaced' END
      WHERE g.tenant_id = br_tenant() AND g.user_id = br_user() AND g.agent_id = card.agent_id
        AND g.conversation_start_id = card.start_id AND g.bundle_id = card.bundle AND g.ended_at IS NULL
        AND g.server_key IS NULL AND g.tool IS NULL AND g.schema_hash IS NULL
      RETURNING g.id, g.end_reason INTO old_id, old_reason;
    INSERT INTO computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, bundle_id, app_name,
        server_key, tool, schema_hash, bridge_id, approval_id, created_at, expires_at)
      VALUES (made, br_tenant(), br_user(), card.agent_id, card.dm_agent, card.start_id, card.bundle, card.app,
        NULL, NULL, NULL, card.bridge, p_approval, made_at, made_at + interval '24 hours');
    RETURN QUERY SELECT made, old_id, old_reason;
  END $$;

CREATE OR REPLACE FUNCTION br_use_computer_use_grant(p_task text, p_bundle text) RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT g.id FROM agent_tasks t CROSS JOIN LATERAL br_task_conversation(t.id) c
      JOIN bridges b ON b.tenant_id = t.tenant_id AND b.id = t.claimed_by_bridge
      JOIN computer_use_grants g ON g.tenant_id = t.tenant_id AND g.user_id = t.origin_user_id AND g.agent_id = t.agent_id
        AND g.dm_agent_id = c.dm_agent AND g.conversation_start_id = c.start_id AND g.bridge_id = b.id
    WHERE t.tenant_id = br_tenant() AND t.id = p_task AND t.origin_user_id = br_user() AND g.bundle_id = p_bundle
      AND g.server_key IS NULL AND g.tool IS NULL AND g.schema_hash IS NULL
      AND g.ended_at IS NULL AND g.expires_at > clock_timestamp()
      AND br_own_agent(g.agent_id, g.user_id) AND br_own_agent(g.dm_agent_id, g.user_id)
      AND b.owner_id = br_user() AND b.revoked_at IS NULL AND b.desktop_key IS NOT NULL
      AND b.computer_use_enabled AND NOT b.desktop_key_mismatch
    LIMIT 1
  $$;

CREATE OR REPLACE FUNCTION br_make_mcp_grant(p_approval text) RETURNS TABLE (grant_id text, ended_id text, ended_reason text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    card record;
    made text := 'cug_' || gen_random_uuid();
    made_at timestamptz := clock_timestamp();
    old_id text;
    old_reason text;
  BEGIN
    SELECT p.agent_id, c.dm_agent, c.start_id, p.requested_by_bridge AS bridge,
        p.mcp_server_key, p.mcp_tool, p.mcp_schema_hash, p.mcp_accepted_id INTO card
      FROM approvals p CROSS JOIN LATERAL br_task_conversation(p.task_id) c
        JOIN agent_tasks t ON t.tenant_id = p.tenant_id AND t.id = p.task_id
        JOIN bridges b ON b.tenant_id = p.tenant_id AND b.id = p.requested_by_bridge
      WHERE p.tenant_id = br_tenant() AND p.id = p_approval
        AND p.origin_user_id = br_user()
        AND p.decided_by = br_user()
        AND p.status = 'approved'
        AND p.scope = 'conversation_tool'
        AND p.mcp_accepted_id IS NOT NULL
        -- The tool is still accepted and on, and was when the card was made: 176's rule for every use of a card.
        AND EXISTS (SELECT FROM mcp_tools_accepted ma JOIN mcp_servers ms
            ON ms.tenant_id = ma.tenant_id AND ms.user_id = ma.user_id AND ms.server_key = ma.server_key
          WHERE ma.tenant_id = p.tenant_id AND ma.user_id = p.origin_user_id AND ma.server_key = p.mcp_server_key
            AND ma.tool = p.mcp_tool AND ma.schema_hash = p.mcp_schema_hash AND ma.enabled AND ms.enabled
            AND ma.accepted_at <= p.created_at AND ms.accepted_at <= p.created_at
            AND br_mcp_remote(ms.transport, ms.target_norm))
        AND t.data_level NOT IN ('confidential', 'secret')
        AND coalesce(t.kb_level, 'public') NOT IN ('confidential', 'secret')
        AND NOT t.drive_touched
        AND b.owner_id = br_user() AND b.revoked_at IS NULL AND b.desktop_key IS NOT NULL AND NOT b.desktop_key_mismatch;
    IF NOT FOUND THEN RETURN; END IF;
    -- Everything else holds; only the person's own 幕僚 or personal Agent, both the one at work and the one of the DM.
    IF NOT br_own_agent(card.agent_id, br_user()) OR NOT br_own_agent(card.dm_agent, br_user()) THEN
      RAISE EXCEPTION 'conversation grant: own staff or personal agent only' USING ERRCODE = '42501';
    END IF;
    UPDATE computer_use_grants g SET ended_at = made_at,
        end_reason = CASE WHEN g.expires_at <= made_at THEN 'expired' ELSE 'replaced' END
      WHERE g.tenant_id = br_tenant() AND g.user_id = br_user() AND g.agent_id = card.agent_id
        AND g.conversation_start_id = card.start_id AND g.server_key = card.mcp_server_key AND g.tool = card.mcp_tool
        AND g.ended_at IS NULL
      RETURNING g.id, g.end_reason INTO old_id, old_reason;
    INSERT INTO computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, server_key, tool,
        schema_hash, accepted_id, bridge_id, approval_id, created_at, expires_at)
      VALUES (made, br_tenant(), br_user(), card.agent_id, card.dm_agent, card.start_id, card.mcp_server_key, card.mcp_tool,
        card.mcp_schema_hash, card.mcp_accepted_id, card.bridge, p_approval, made_at, made_at + interval '24 hours');
    RETURN QUERY SELECT made, old_id, old_reason;
  END $$;

CREATE OR REPLACE FUNCTION br_use_mcp_grant(p_task text, p_server_key text, p_tool text, p_schema_hash text, p_accepted_id text) RETURNS text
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
      AND t.data_level NOT IN ('confidential', 'secret')
      AND coalesce(t.kb_level, 'public') NOT IN ('confidential', 'secret')
      AND NOT t.drive_touched
      -- A tool turned off, or off and on again, since the grant was made asks again.
      AND EXISTS (SELECT FROM mcp_tools_accepted ma JOIN mcp_servers ms
          ON ms.tenant_id = ma.tenant_id AND ms.user_id = ma.user_id AND ms.server_key = ma.server_key
        WHERE ma.tenant_id = g.tenant_id AND ma.user_id = g.user_id AND ma.server_key = g.server_key
          AND ma.tool = g.tool AND ma.schema_hash = g.schema_hash AND ma.enabled AND ms.enabled
          AND ma.accepted_at <= g.created_at AND ms.accepted_at <= g.created_at
          AND br_mcp_remote(ms.transport, ms.target_norm))
      AND g.server_key = p_server_key
      AND g.tool = p_tool
      AND g.schema_hash = p_schema_hash
      AND g.accepted_id = p_accepted_id
      AND g.ended_at IS NULL
      AND br_own_agent(g.agent_id, g.user_id) AND br_own_agent(g.dm_agent_id, g.user_id)
      AND g.expires_at > clock_timestamp()
      AND b.owner_id = br_user() AND b.revoked_at IS NULL AND b.desktop_key IS NOT NULL AND NOT b.desktop_key_mismatch
    LIMIT 1
  $$;

REVOKE ALL ON FUNCTION br_make_computer_use_grant(text), br_use_computer_use_grant(text, text), br_make_mcp_grant(text),
  br_use_mcp_grant(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_make_computer_use_grant(text), br_use_computer_use_grant(text, text), br_make_mcp_grant(text),
  br_use_mcp_grant(text, text, text, text, text) TO brain_ripple_app;

