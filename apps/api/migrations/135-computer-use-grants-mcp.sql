ALTER TABLE computer_use_grants
  ADD COLUMN server_key text CHECK (server_key ~ '^[0-9a-f]{32}$'),
  ADD COLUMN tool text CHECK (tool ~ '^[A-Za-z0-9_.-]{1,128}$' AND strpos(tool, '__') = 0),
  ADD COLUMN schema_hash text CHECK (schema_hash ~ '^[0-9a-f]{64}$'),
  ALTER COLUMN bundle_id DROP NOT NULL,
  ALTER COLUMN app_name DROP NOT NULL,
  -- One kind, whole: an App (both App columns, no MCP column) or an MCP tool (all three, no App column). Written with
  -- IS NULL / IS NOT NULL on every column, as a CHECK that meets NULL passes.
  ADD CONSTRAINT computer_use_grants_one_kind CHECK (
    (bundle_id IS NOT NULL AND app_name IS NOT NULL AND server_key IS NULL AND tool IS NULL AND schema_hash IS NULL)
    OR (bundle_id IS NULL AND app_name IS NULL AND server_key IS NOT NULL AND tool IS NOT NULL AND schema_hash IS NOT NULL));

-- One live grant per target: the App one for App grants only, and one per MCP tool (a changed schema_hash is the same
-- tool and must replace the grant, not sit beside it).
DROP INDEX computer_use_grants_open;
CREATE UNIQUE INDEX computer_use_grants_open ON computer_use_grants
  (tenant_id, user_id, agent_id, conversation_start_id, bundle_id) WHERE ended_at IS NULL AND server_key IS NULL;
CREATE UNIQUE INDEX computer_use_grants_open_mcp ON computer_use_grants
  (tenant_id, user_id, agent_id, conversation_start_id, server_key, tool) WHERE ended_at IS NULL AND server_key IS NOT NULL;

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
      AND b.owner_id = br_user() AND b.revoked_at IS NULL AND b.desktop_key IS NOT NULL
      AND b.computer_use_enabled AND NOT b.desktop_key_mismatch
    LIMIT 1
  $$;
