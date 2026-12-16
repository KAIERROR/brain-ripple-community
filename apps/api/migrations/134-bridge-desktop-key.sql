ALTER TABLE bridges
  ADD COLUMN desktop_key text CHECK (desktop_key ~ '^[A-Za-z0-9_-]{43}$'),
  ADD COLUMN desktop_key_mismatch boolean NOT NULL DEFAULT false,
  ADD COLUMN computer_use_enabled boolean NOT NULL DEFAULT false;
GRANT UPDATE (desktop_key_mismatch, computer_use_enabled) ON bridges TO brain_ripple_app;

-- Computer Use may run (contracts a2a.ts approvalDecision): set while a local task is on a Bridge whose switch is on,
-- and not cleared when the switch goes off: every approval of that person needs a desktop proof until the run ends.
ALTER TABLE agent_tasks ADD COLUMN computer_use_seen boolean NOT NULL DEFAULT false;
GRANT UPDATE (computer_use_seen) ON agent_tasks TO brain_ripple_app;

-- One Computer Use step on a card. The card's Bridge is requested_by_bridge. kind and computer_use are set when the card
-- is made (no UPDATE), and no such card is approved without its proof, kept as a draft or sent again.
ALTER TABLE approvals
  ADD COLUMN kind text NOT NULL DEFAULT 'action' CHECK (kind IN ('action', 'computer_use')),
  ADD COLUMN computer_use jsonb,
  ADD COLUMN scope text CHECK (scope IN ('once', 'conversation_app')),
  ADD COLUMN desktop_proof text CHECK (desktop_proof ~ '^[A-Za-z0-9_-]{86}$'),
  ADD CONSTRAINT approvals_computer_use_whole CHECK (
    (kind = 'computer_use') = (computer_use IS NOT NULL) AND (kind = 'action' OR requested_by_bridge IS NOT NULL)),
  ADD CONSTRAINT approvals_computer_use_proof CHECK (kind = 'action' OR (status NOT IN ('kept', 'resubmitted')
    AND (status <> 'approved' OR (desktop_proof IS NOT NULL AND scope IS NOT NULL)))),
  ADD CONSTRAINT approvals_scope_computer_use CHECK (scope IS DISTINCT FROM 'conversation_app' OR kind = 'computer_use');
GRANT UPDATE (scope, desktop_proof) ON approvals TO brain_ripple_app;

CREATE TABLE computer_use_grants (
  id text NOT NULL CHECK (id ~ '^cug_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  agent_id text NOT NULL,
  dm_agent_id text NOT NULL,
  conversation_start_id text NOT NULL CHECK (length(conversation_start_id) <= 80),
  bundle_id text NOT NULL CHECK (length(bundle_id) BETWEEN 1 AND 255),
  app_name text NOT NULL CHECK (length(app_name) BETWEEN 1 AND 255),
  bridge_id text NOT NULL,
  approval_id text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('taken_back', 'replaced', 'expired', 'new_conversation', 'new_pairing',
    'bridge_revoked', 'switch_off', 'key_mismatch', 'emergency_stop')),
  PRIMARY KEY (tenant_id, id),
  -- A grant that ended never comes back from the same approval.
  UNIQUE (tenant_id, approval_id),
  FOREIGN KEY (tenant_id, approval_id) REFERENCES approvals (tenant_id, id),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);
CREATE UNIQUE INDEX computer_use_grants_open ON computer_use_grants
  (tenant_id, user_id, agent_id, conversation_start_id, bundle_id) WHERE ended_at IS NULL;
ALTER TABLE computer_use_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer_use_grants FORCE ROW LEVEL SECURITY;
REVOKE ALL ON computer_use_grants FROM PUBLIC;
GRANT SELECT ON computer_use_grants TO brain_ripple_app;
CREATE POLICY computer_use_grant_own ON computer_use_grants FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user());

-- The DM conversation of the caller's own local task, only while it is still that DM's current one (local-scope.ts
-- localClaim: the latest 「＋ 新對話」, else the agent). No row = no conversation a grant could belong to.
CREATE FUNCTION br_task_conversation(p_task text) RETURNS TABLE (dm_agent text, start_id text)
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT h.body->'entry'->>'agent_id', COALESCE(latest.id, h.body->'entry'->>'agent_id')
    FROM agent_tasks t
      JOIN handoffs h ON h.tenant_id = t.tenant_id AND h.id = t.handoff_id
      JOIN LATERAL (SELECT m.created_at FROM staff_messages m WHERE m.tenant_id = t.tenant_id AND m.owner_id = t.origin_user_id
        AND m.agent_id = h.body->'entry'->>'agent_id' AND m.request_id = t.request_id AND m.role = 'user'
        ORDER BY m.created_at, m.id LIMIT 1) asked ON true
      LEFT JOIN LATERAL (SELECT m.id, m.created_at FROM staff_messages m WHERE m.tenant_id = t.tenant_id
        AND m.owner_id = t.origin_user_id AND m.agent_id = h.body->'entry'->>'agent_id' AND m.role = 'user' AND m.context_start
        ORDER BY m.created_at DESC, m.id DESC LIMIT 1) latest ON true
    WHERE t.tenant_id = br_tenant() AND t.id = p_task AND t.origin_user_id = br_user() AND t.claimed_local
      AND h.body->'entry'->>'kind' = 'agent_dm' AND (latest.id IS NULL OR latest.created_at <= asked.created_at)
  $$;

-- Makes the grant of one approved card; person, agent, conversation and app all come from the card and its task. No
-- row: the conversation is no longer the current one, or that Mac may not use Computer Use now. The API has checked the
-- proof and holds the Bridge's row.
CREATE FUNCTION br_make_computer_use_grant(p_approval text) RETURNS TABLE (grant_id text, ended_id text, ended_reason text)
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
      RETURNING g.id, g.end_reason INTO old_id, old_reason;
    INSERT INTO computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, bundle_id, app_name,
        bridge_id, approval_id, created_at, expires_at)
      VALUES (made, br_tenant(), br_user(), card.agent_id, card.dm_agent, card.start_id, card.bundle, card.app,
        card.bridge, p_approval, made_at, made_at + interval '24 hours');
    RETURN QUERY SELECT made, old_id, old_reason;
  END $$;

-- The grant that lets this step through now, or NULL: every condition is read here, at the step (not ended, not past
-- 24 hours, the same current conversation, and the same Mac, still paired and with its switch on).
CREATE FUNCTION br_use_computer_use_grant(p_task text, p_bundle text) RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT g.id FROM agent_tasks t CROSS JOIN LATERAL br_task_conversation(t.id) c
      JOIN bridges b ON b.tenant_id = t.tenant_id AND b.id = t.claimed_by_bridge
      JOIN computer_use_grants g ON g.tenant_id = t.tenant_id AND g.user_id = t.origin_user_id AND g.agent_id = t.agent_id
        AND g.dm_agent_id = c.dm_agent AND g.conversation_start_id = c.start_id AND g.bridge_id = b.id
    WHERE t.tenant_id = br_tenant() AND t.id = p_task AND t.origin_user_id = br_user() AND g.bundle_id = p_bundle
      AND g.ended_at IS NULL AND g.expires_at > clock_timestamp()
      AND b.owner_id = br_user() AND b.revoked_at IS NULL AND b.desktop_key IS NOT NULL
      AND b.computer_use_enabled AND NOT b.desktop_key_mismatch
    LIMIT 1
  $$;

-- Ends open grants and returns them for the audit: the caller's own, or everyone's for a core member's tenant-wide
-- emergency stop. p_grant: that one. p_dm_agent: those of that DM. 'expired' ends only those past their time, and
-- 'taken_back' only those still alive.
CREATE FUNCTION br_end_computer_use_grants(p_reason text, p_grant text, p_dm_agent text, p_everyone boolean)
RETURNS TABLE (grant_id text, reason text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH picked AS (
      SELECT g.id FROM computer_use_grants g WHERE g.tenant_id = br_tenant() AND g.ended_at IS NULL
        AND ((p_everyone AND p_reason = 'emergency_stop' AND br_is_admin()) OR (NOT p_everyone AND g.user_id = br_user()))
        AND (p_grant IS NULL OR g.id = p_grant) AND (p_dm_agent IS NULL OR g.dm_agent_id = p_dm_agent)
        AND (p_reason <> 'expired' OR g.expires_at <= clock_timestamp())
        AND (p_reason <> 'taken_back' OR g.expires_at > clock_timestamp())
      ORDER BY g.id FOR UPDATE
    )
    UPDATE computer_use_grants g SET ended_at = clock_timestamp(), end_reason = p_reason
      FROM picked WHERE g.tenant_id = br_tenant() AND g.id = picked.id RETURNING g.id, g.end_reason
  $$;

REVOKE ALL ON FUNCTION br_task_conversation(text), br_make_computer_use_grant(text), br_use_computer_use_grant(text, text),
  br_end_computer_use_grants(text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_make_computer_use_grant(text), br_use_computer_use_grant(text, text),
  br_end_computer_use_grants(text, text, text, boolean) TO brain_ripple_app;
