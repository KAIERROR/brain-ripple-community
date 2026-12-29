
-- Set when the card is made and never changed (no UPDATE grant). The last one may be missing: such a card is for one call.
ALTER TABLE approvals
  ADD COLUMN mcp_accepted_id text CHECK (mcp_accepted_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  -- 176 wants the whole identity on a card that names an MCP call; here: no card has a part of one, also an ordinary one.
  ADD CONSTRAINT approvals_mcp_whole CHECK (
    num_nonnulls(mcp_server_key, mcp_tool, mcp_schema_hash, mcp_args_sha256) = 4
    OR num_nonnulls(mcp_server_key, mcp_tool, mcp_schema_hash, mcp_args_sha256, mcp_accepted_id) = 0),
  DROP CONSTRAINT approvals_scope_check,
  ADD CONSTRAINT approvals_scope_check CHECK (scope IN ('once', 'conversation_app', 'conversation_tool')),
  -- The answer that allows the tool for the conversation: on an MCP card only, and only with the proof of the Mac that asked.
  ADD CONSTRAINT approvals_scope_mcp CHECK (scope IS DISTINCT FROM 'conversation_tool'
    OR (mcp_accepted_id IS NOT NULL AND requested_by_bridge IS NOT NULL AND desktop_proof IS NOT NULL));

-- A grant for an MCP tool always says which accepted row it is for; a grant for an app has no such id.
ALTER TABLE computer_use_grants
  ADD COLUMN accepted_id text CHECK (accepted_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  DROP CONSTRAINT computer_use_grants_one_kind,
  ADD CONSTRAINT computer_use_grants_one_kind CHECK (
    (bundle_id IS NOT NULL AND app_name IS NOT NULL
      AND server_key IS NULL AND tool IS NULL AND schema_hash IS NULL AND accepted_id IS NULL)
    OR (bundle_id IS NULL AND app_name IS NULL
      AND server_key IS NOT NULL AND tool IS NOT NULL AND schema_hash IS NOT NULL AND accepted_id IS NOT NULL));

-- The servers a grant may be for, by what their accepted row says of them (mcp-identity.ts writes target_norm): HTTP, at an
-- https address whose host is a full name, never a number, localhost or a .local name. Whatever does not read like that
-- is not one. Asked by the two functions below and by the list of cards (mcpToolBridges).
CREATE FUNCTION br_mcp_remote(p_transport text, p_target text) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT p_transport = 'http'
      AND p_target ~ '^https://([a-z0-9_]([a-z0-9_-]*[a-z0-9_])?\.)+[a-z]([a-z0-9-]*[a-z0-9])?:[0-9]{1,5}(/|$)'
      AND p_target !~ '^https://[^/:]*\.(localhost|local):'
  $$;

CREATE FUNCTION br_make_mcp_grant(p_approval text) RETURNS TABLE (grant_id text, ended_id text, ended_reason text)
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

-- 160's lookup with one more thing to match, the accepted id (a call without one matches nothing), only for a tool still
-- accepted since before the grant, and not for a task that has touched confidential data or Drive. The old signature goes,
-- so nothing can ask without the id.
DROP FUNCTION br_use_mcp_grant(text, text, text, text);
CREATE FUNCTION br_use_mcp_grant(p_task text, p_server_key text, p_tool text, p_schema_hash text, p_accepted_id text) RETURNS text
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
      AND g.expires_at > clock_timestamp()
      AND b.owner_id = br_user() AND b.revoked_at IS NULL AND b.desktop_key IS NOT NULL AND NOT b.desktop_key_mismatch
    LIMIT 1
  $$;
REVOKE ALL ON FUNCTION br_mcp_remote(text, text), br_make_mcp_grant(text), br_use_mcp_grant(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_mcp_remote(text, text), br_make_mcp_grant(text), br_use_mcp_grant(text, text, text, text, text) TO brain_ripple_app;
-- The list of cards asks whether a task is in a conversation. Plain SQL, so the row rules of the caller still hold.
GRANT EXECUTE ON FUNCTION br_task_conversation(text) TO brain_ripple_app;

