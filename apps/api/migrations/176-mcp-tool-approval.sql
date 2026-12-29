-- ---- The MCP servers and tools a person accepted, kept by the server -------------------------------------------------
-- Every decision on an MCP call reads these rows, never what the Bridge says it accepted. server_key is computed by the
-- API from the transport and the masked target (contracts mcp-identity.ts); the name is only shown. A row is written
-- from a confirmed change (mcp_changes), and a person reads and writes only their own, in their own company.
CREATE TABLE mcp_servers (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  server_key text NOT NULL CHECK (server_key ~ '^[0-9a-f]{32}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  transport text NOT NULL CHECK (transport IN ('stdio', 'http', 'sse')),
  target_norm text NOT NULL CHECK (length(target_norm) BETWEEN 1 AND 2000),
  enabled boolean NOT NULL DEFAULT true,
  accepted_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id, server_key)
);

CREATE TABLE mcp_tools_accepted (
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  server_key text NOT NULL,
  tool text NOT NULL CHECK (tool ~ '^[A-Za-z0-9_.-]{1,128}$' AND strpos(tool, '__') = 0),
  schema_hash text NOT NULL CHECK (schema_hash ~ '^[0-9a-f]{64}$'),
  enabled boolean NOT NULL DEFAULT true,
  accepted_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id, server_key, tool),
  FOREIGN KEY (tenant_id, user_id, server_key) REFERENCES mcp_servers ON DELETE CASCADE
);

-- accepted_at is when the database wrote it, never a time the API sends: a card made before the tool was accepted
-- again must never match it (approvals are checked against accepted_at <= created_at).
CREATE FUNCTION br_mcp_accepted_now() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.accepted_at := now();
    ELSIF NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
      NEW.accepted_at := now();
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_mcp_accepted_now() FROM PUBLIC;
CREATE TRIGGER mcp_servers_accepted_now BEFORE INSERT OR UPDATE ON mcp_servers
  FOR EACH ROW EXECUTE FUNCTION br_mcp_accepted_now();
CREATE TRIGGER mcp_tools_accepted_now BEFORE INSERT OR UPDATE ON mcp_tools_accepted
  FOR EACH ROW EXECUTE FUNCTION br_mcp_accepted_now();

-- ---- The person's "read only, no approval" marks ---------------------------------------------------------------------
-- Taking a mark back sets revoked_at and keeps the row for the audit; a mark taken back never comes back (a new one is
-- a new row). One live mark per tool: a changed schema or a disabled server takes the old one back first.
CREATE TABLE mcp_tool_marks (
  id text NOT NULL CHECK (id ~ '^mtm_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  server_key text NOT NULL CHECK (server_key ~ '^[0-9a-f]{32}$'),
  tool text NOT NULL CHECK (tool ~ '^[A-Za-z0-9_.-]{1,128}$' AND strpos(tool, '__') = 0),
  schema_hash text NOT NULL CHECK (schema_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX mcp_tool_marks_live ON mcp_tool_marks (tenant_id, user_id, server_key, tool) WHERE revoked_at IS NULL;

CREATE FUNCTION br_mcp_mark_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.created_at := now();
      NEW.revoked_at := NULL;
      RETURN NEW;
    END IF;
    IF OLD.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'an MCP mark taken back stays taken back' USING ERRCODE = '23514';
    END IF;
    IF NEW.revoked_at IS NOT NULL THEN
      NEW.revoked_at := now();
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_mcp_mark_guard() FROM PUBLIC;
CREATE TRIGGER mcp_tool_marks_guard BEFORE INSERT OR UPDATE ON mcp_tool_marks
  FOR EACH ROW EXECUTE FUNCTION br_mcp_mark_guard();

-- ---- A change the desktop App confirms -------------------------------------------------------------------------------
-- Accepting a server's tools, or marking one read only, is asked here first and confirmed with a desktop proof bound to
-- this row's id and created_at. The content is fixed when the row is made: afterwards it can only become null (used or
-- expired), and used_at only be set, once.
CREATE TABLE mcp_changes (
  id text NOT NULL CHECK (id ~ '^mcc_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  op text NOT NULL CHECK (op IN ('accept', 'mark_readonly')),
  content jsonb,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK (used_at IS NULL OR content IS NULL)
);

CREATE FUNCTION br_mcp_change_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.content IS NULL THEN
        RAISE EXCEPTION 'an MCP change is made with its content' USING ERRCODE = '23514';
      END IF;
      NEW.created_at := clock_timestamp();
      NEW.expires_at := NEW.created_at + interval '5 minutes';
      NEW.used_at := NULL;
      RETURN NEW;
    END IF;
    IF NEW.content IS NOT NULL AND NEW.content IS DISTINCT FROM OLD.content THEN
      RAISE EXCEPTION 'an MCP change keeps its content until it is cleared' USING ERRCODE = '23514';
    END IF;
    IF NEW.used_at IS DISTINCT FROM OLD.used_at THEN
      -- A used change has no content (CHECK), so this is once too.
      IF OLD.content IS NULL OR clock_timestamp() >= OLD.expires_at THEN
        RAISE EXCEPTION 'an MCP change is used once, before it expires' USING ERRCODE = '23514';
      END IF;
      NEW.used_at := clock_timestamp();
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_mcp_change_guard() FROM PUBLIC;
CREATE TRIGGER mcp_changes_guard BEFORE INSERT OR UPDATE ON mcp_changes
  FOR EACH ROW EXECUTE FUNCTION br_mcp_change_guard();

-- ---- Rights: own rows only, in the company of the session ------------------------------------------------------------
ALTER TABLE mcp_servers ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_servers FORCE ROW LEVEL SECURITY;
ALTER TABLE mcp_tools_accepted ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_tools_accepted FORCE ROW LEVEL SECURITY;
ALTER TABLE mcp_tool_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_tool_marks FORCE ROW LEVEL SECURITY;
ALTER TABLE mcp_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_changes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON mcp_servers, mcp_tools_accepted, mcp_tool_marks, mcp_changes FROM PUBLIC;

GRANT SELECT, INSERT (tenant_id, user_id, server_key, name, transport, target_norm) ON mcp_servers TO brain_ripple_app;
GRANT UPDATE (name, enabled, accepted_at) ON mcp_servers TO brain_ripple_app;
GRANT SELECT, INSERT (tenant_id, user_id, server_key, tool, schema_hash) ON mcp_tools_accepted TO brain_ripple_app;
GRANT UPDATE (schema_hash, enabled, accepted_at) ON mcp_tools_accepted TO brain_ripple_app;
GRANT SELECT, INSERT (id, tenant_id, user_id, server_key, tool, schema_hash) ON mcp_tool_marks TO brain_ripple_app;
GRANT UPDATE (revoked_at) ON mcp_tool_marks TO brain_ripple_app;
GRANT SELECT, INSERT (id, tenant_id, user_id, op, content) ON mcp_changes TO brain_ripple_app;
GRANT UPDATE (content, used_at) ON mcp_changes TO brain_ripple_app;

CREATE POLICY mcp_servers_own ON mcp_servers TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());
CREATE POLICY mcp_tools_accepted_own ON mcp_tools_accepted TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());
CREATE POLICY mcp_tool_marks_own ON mcp_tool_marks TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());
CREATE POLICY mcp_changes_own ON mcp_changes TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());

-- ---- Which tool a card is for ----------------------------------------------------------------------------------------
-- Each path that uses an approved card checks these against the accepted rows. A card made before this migration has
-- none of them: it is marked, never matches an accepted tool, and the open ones stop now. A card sent again must copy
-- all four, or it cannot be written.
ALTER TABLE approvals
  ADD COLUMN mcp_server_key text CHECK (mcp_server_key ~ '^[0-9a-f]{32}$'),
  ADD COLUMN mcp_tool text CHECK (mcp_tool ~ '^[A-Za-z0-9_.-]{1,128}$' AND strpos(mcp_tool, '__') = 0),
  ADD COLUMN mcp_schema_hash text CHECK (mcp_schema_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN mcp_args_sha256 text CHECK (mcp_args_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN mcp_before_identity boolean NOT NULL DEFAULT false;
UPDATE approvals SET mcp_before_identity = true WHERE action ILIKE 'mcp.%';
UPDATE approvals SET status = 'stopped'
  WHERE action ILIKE 'mcp.%' AND (status IN ('pending', 'kept') OR (status = 'approved' AND consumed_at IS NULL));
ALTER TABLE approvals ADD CONSTRAINT approvals_mcp_identity CHECK (action NOT ILIKE 'mcp.%' OR mcp_before_identity
  OR (mcp_server_key IS NOT NULL AND mcp_tool IS NOT NULL AND mcp_schema_hash IS NOT NULL AND mcp_args_sha256 IS NOT NULL));
-- The app may insert any column of approvals, so only this migration ever marks a card as made before the identity.
CREATE FUNCTION br_approval_mcp_new() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.mcp_before_identity := false;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_approval_mcp_new() FROM PUBLIC;
CREATE TRIGGER approvals_mcp_new BEFORE INSERT ON approvals
  FOR EACH ROW EXECUTE FUNCTION br_approval_mcp_new();

-- ---- A person removed from the company leaves no MCP rows behind ----------------------------------------------------
-- 174's br_remove_member_rows with the four MCP tables added; definer and search_path unchanged, grants kept by
-- CREATE OR REPLACE. Any later CREATE OR REPLACE builds on this version.
CREATE OR REPLACE FUNCTION br_remove_member_rows(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN QUERY DELETE FROM channel_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'channel'::text, m.channel_id;
    RETURN QUERY WITH gone AS (DELETE FROM org_unit_members m WHERE m.tenant_id = br_tenant() AND m.member_kind = 'user'
        AND m.member_id = p_user RETURNING m.unit_id, m.role)
      SELECT 'org_unit'::text, g.unit_id FROM gone g
      UNION ALL
      SELECT 'org_unit_vacant'::text, g.unit_id FROM gone g WHERE g.role = 'lead' AND NOT EXISTS (
        SELECT FROM org_unit_members r WHERE r.tenant_id = br_tenant() AND r.unit_id = g.unit_id AND r.role = 'lead'
          AND NOT (r.member_kind = 'user' AND r.member_id = p_user)
          AND br_unit_lead_of(r.tenant_id, r.unit_id, r.member_id));
    RETURN QUERY DELETE FROM group_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'group'::text, m.group_id;
    RETURN QUERY DELETE FROM agent_grants g WHERE g.tenant_id = br_tenant()
      AND g.subject = 'user' AND g.subject_id = p_user RETURNING 'agent'::text, g.agent_id;
    RETURN QUERY DELETE FROM agent_exclusions e WHERE e.tenant_id = br_tenant()
      AND e.subject = 'user' AND e.subject_id = p_user RETURNING 'agent'::text, e.agent_id;
    RETURN QUERY SELECT 'agent'::text, a.id FROM agents a
      WHERE a.tenant_id = br_tenant() AND a.kind = 'team' AND a.owner_id = p_user;
    RETURN QUERY DELETE FROM kb_doc_shares x USING kb_docs d, kb_spaces s
      WHERE x.tenant_id = br_tenant() AND d.tenant_id = x.tenant_id AND d.id = x.doc_id
        AND s.tenant_id = d.tenant_id AND s.id = d.space_id AND s.kind = 'personal' AND s.owner_id = p_user
      RETURNING 'kb_doc'::text, x.doc_id;
    RETURN QUERY DELETE FROM kb_doc_shares x WHERE x.tenant_id = br_tenant() AND x.subject = 'user'
      AND x.subject_id = p_user RETURNING 'kb_doc'::text, x.doc_id;
    UPDATE bridges b SET revoked_at = now() WHERE b.tenant_id = br_tenant() AND b.owner_id = p_user AND b.revoked_at IS NULL;
    DELETE FROM "session" WHERE "userId" = p_user;
    UPDATE "invitation" i SET status = 'canceled' FROM "user" u
      WHERE i."organizationId" = br_tenant() AND lower(i.email) = lower(u.email)
        AND u.id = p_user AND i.status = 'pending';
    DELETE FROM kb_unanswered_questions WHERE tenant_id = br_tenant() AND asker_id = p_user;
    DELETE FROM agent_folder_items WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM agent_folders WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM sidebar_prefs WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM agent_read_positions WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM agent_memories WHERE tenant_id = br_tenant() AND owner_id = p_user;
    DELETE FROM staff_plans WHERE tenant_id = br_tenant() AND owner_id = p_user;
    DELETE FROM staff_ai_usage WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM mcp_changes WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM mcp_tool_marks WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM mcp_servers WHERE tenant_id = br_tenant() AND user_id = p_user;
    INSERT INTO member_departures (tenant_id, user_id, left_at) VALUES (br_tenant(), p_user, now())
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET left_at = excluded.left_at;
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    -- After member_tiers, so every request naming them counts as stale. The comments go after the requests are locked: one
    -- being written then finds its request closed.
    PERFORM br_void_stale_member_changes();
    DELETE FROM member_change_comments c USING member_change_requests r WHERE c.tenant_id = br_tenant()
      AND r.tenant_id = c.tenant_id AND r.id = c.request_id AND p_user IN (r.subject_id, r.requested_by);
    DELETE FROM member_change_snoozes WHERE tenant_id = br_tenant() AND user_id = p_user;
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;

