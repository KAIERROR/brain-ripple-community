
-- ---- Tiers -----------------------------------------------------------------------------------------
CREATE TABLE member_tiers (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  tier text NOT NULL CHECK (tier IN ('core', 'inner', 'outer', 'guest')),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- One direct tier per person: a change replaces the row.
  PRIMARY KEY (tenant_id, user_id)
);

INSERT INTO member_tiers (tenant_id, user_id, tier)
  SELECT m."organizationId", m."userId", CASE WHEN m.role IN ('owner', 'admin') THEN 'core' ELSE 'inner' END
  FROM "member" m ON CONFLICT DO NOTHING;

-- People who join from now on start in the outer tier (owner/admin rows, used by fixtures, start in core).
-- Accepting an invitation then sets the invitation's tier in the same transaction.
CREATE FUNCTION br_member_default_tier() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    INSERT INTO member_tiers (tenant_id, user_id, tier)
      VALUES (NEW."organizationId", NEW."userId", CASE WHEN NEW.role IN ('owner', 'admin') THEN 'core' ELSE 'outer' END)
      ON CONFLICT (tenant_id, user_id) DO NOTHING;
    RETURN NEW;
  END $$;
CREATE TRIGGER member_default_tier AFTER INSERT ON "member" FOR EACH ROW EXECUTE FUNCTION br_member_default_tier();
REVOKE ALL ON FUNCTION br_member_default_tier() FROM PUBLIC;

-- The caller's tier in the current tenant, or null.
CREATE FUNCTION br_tier() RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT t.tier FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = br_user() $$;
REVOKE ALL ON FUNCTION br_tier() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_tier() TO brain_ripple_app;

-- br_is_admin() now means the core tier (manage_team_agents, groups, tenant-wide stop). Same signature, so every
-- existing policy and definer function follows the tier without being rewritten.
CREATE OR REPLACE FUNCTION br_is_admin() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(br_tier() = 'core', false) $$;

ALTER TABLE member_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_tiers FORCE ROW LEVEL SECURITY;
REVOKE ALL ON member_tiers FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON member_tiers TO brain_ripple_app;
-- Everyone reads their own tier; the core tier reads and changes all of them. The API adds the guards
-- (not yourself, not the last core member) and writes the audit.
CREATE POLICY tier_read ON member_tiers FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (user_id = br_user() OR br_is_admin()));
CREATE POLICY tier_change ON member_tiers FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin() AND user_id <> br_user()) WITH CHECK (tenant_id = br_tenant());
CREATE POLICY tier_add ON member_tiers FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_is_admin() AND user_id <> br_user());
CREATE POLICY tier_remove ON member_tiers FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin() AND user_id <> br_user());

-- The OpenFGA sync and the member page read every tier without a signed-in core user.
CREATE FUNCTION br_authz_tiers() RETURNS TABLE (user_id text, tier text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT t.user_id, t.tier FROM member_tiers t JOIN "member" m ON m."organizationId" = t.tenant_id
          AND m."userId" = t.user_id WHERE t.tenant_id = br_tenant() ORDER BY t.user_id $$;
REVOKE ALL ON FUNCTION br_authz_tiers() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_authz_tiers() TO brain_ripple_app;

-- ---- Display settings ------------------------------------------------------------------------------
CREATE TABLE tenant_settings (
  tenant_id text PRIMARY KEY REFERENCES tenants(id),
  tier_labels jsonb NOT NULL DEFAULT '{}'::jsonb,
  hidden_tiers text[] NOT NULL DEFAULT '{}' CHECK (hidden_tiers <@ ARRAY['inner', 'outer', 'guest']::text[]),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON tenant_settings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON tenant_settings TO brain_ripple_app;
CREATE POLICY settings_read ON tenant_settings FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant());
CREATE POLICY settings_add ON tenant_settings FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_is_admin());
CREATE POLICY settings_change ON tenant_settings FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin()) WITH CHECK (tenant_id = br_tenant());

-- ---- Channels: only core creates; the guest tier sees and joins only channels it belongs to ---------------
DROP POLICY channel_create ON channels;
CREATE POLICY channel_create ON channels FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND created_by = br_user() AND br_is_admin());
CREATE OR REPLACE FUNCTION br_can_add_member(p_tenant text, p_channel text, p_user text, p_role text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND (
          br_channel_role(p_tenant, p_channel) = 'owner'
          OR EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel AND (
            (c.created_by = br_user() AND p_user = br_user() AND p_role = 'owner'
              AND NOT EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id))
            -- Outer and above may join a public channel as a plain member; guests only by invitation.
            OR (c.visibility = 'public' AND p_user = br_user() AND p_role = 'member'
              AND br_tier() <> 'guest')))) $$;

-- ---- Company agents: tier defaults and exception lists ---------------------------------------------------
ALTER TABLE agents ADD COLUMN open_to_outer boolean NOT NULL DEFAULT false;
ALTER TABLE agents ADD COLUMN guest_ask boolean NOT NULL DEFAULT false;
GRANT UPDATE (open_to_outer, guest_ask) ON agents TO brain_ripple_app;
-- Old "everyone" use lists become "opened to outer"; owner/admin role grants stay and mean the core tier.
UPDATE agents a SET open_to_outer = true WHERE a.kind = 'team' AND EXISTS (SELECT FROM agent_grants g
  WHERE g.tenant_id = a.tenant_id AND g.agent_id = a.id AND g.subject = 'role' AND g.subject_id = 'member');
DELETE FROM agent_grants WHERE subject = 'role' AND subject_id = 'member';

-- Only core creates company agents (was: channel owners too).
DROP POLICY agent_create ON agents;
CREATE POLICY agent_create ON agents FOR INSERT TO brain_ripple_app WITH CHECK (tenant_id = br_tenant()
  AND owner_id = br_user() AND (kind <> 'team' OR br_is_admin()));
-- Company agents are configured by core only (was: their creator too).
DROP POLICY agent_update ON agents;
CREATE POLICY agent_update ON agents FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND ((kind <> 'team' AND owner_id = br_user()) OR (kind = 'team' AND br_is_admin())))
  WITH CHECK (tenant_id = br_tenant());
DROP POLICY grant_manage ON agent_grants;
CREATE POLICY grant_manage ON agent_grants TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin() AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = agent_grants.tenant_id
    AND a.id = agent_grants.agent_id AND a.kind = 'team'))
  WITH CHECK (tenant_id = br_tenant() AND br_is_admin() AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = agent_grants.tenant_id
    AND a.id = agent_grants.agent_id AND a.kind = 'team'));

-- Exclusions (例外排除): win over every grant and tier default.
CREATE TABLE agent_exclusions (
  tenant_id text NOT NULL,
  agent_id text NOT NULL,
  subject text NOT NULL CHECK (subject IN ('user', 'group')),
  subject_id text NOT NULL,
  PRIMARY KEY (tenant_id, agent_id, subject, subject_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id)
);
ALTER TABLE agent_exclusions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_exclusions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON agent_exclusions FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON agent_exclusions TO brain_ripple_app;
CREATE POLICY exclusion_manage ON agent_exclusions TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin()) WITH CHECK (tenant_id = br_tenant() AND br_is_admin());

CREATE OR REPLACE FUNCTION br_authz_agent(p_agent text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('owner_id',
          (SELECT m."userId" FROM "member" m WHERE m."organizationId" = a.tenant_id AND m."userId" = a.owner_id),
          'kind', a.kind,
          'open_to_outer', a.open_to_outer, 'guest_ask', a.guest_ask,
          'grants', coalesce((SELECT jsonb_agg(jsonb_build_object('subject', g.subject, 'subject_id', g.subject_id, 'level', g.level)
            ORDER BY g.subject, g.subject_id) FROM agent_grants g WHERE g.tenant_id = a.tenant_id AND g.agent_id = a.id), '[]'::jsonb),
          'excluded', coalesce((SELECT jsonb_agg(jsonb_build_object('subject', x.subject, 'subject_id', x.subject_id)
            ORDER BY x.subject, x.subject_id) FROM agent_exclusions x WHERE x.tenant_id = a.tenant_id AND x.agent_id = a.id), '[]'::jsonb))
        FROM agents a WHERE a.tenant_id = br_tenant() AND a.id = p_agent $$;

-- Every company agent's default use follows the tiers, so a tier change not yet confirmed in OpenFGA hides all
-- of them; so does a pending change to any group in an exclusion list.
CREATE OR REPLACE FUNCTION br_authz_unsynced_agents() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT a.id FROM agents a WHERE a.tenant_id = br_tenant() AND a.kind = 'team' AND (
          EXISTS (SELECT FROM authz_sync s WHERE s.tenant_id = a.tenant_id AND s.object_type = 'agent'
            AND s.object_id = a.id AND s.synced_version < s.version)
          OR EXISTS (SELECT FROM authz_sync s WHERE s.tenant_id = a.tenant_id AND s.object_type = 'tenant'
            AND s.object_id = a.tenant_id AND s.synced_version < s.version)
          OR EXISTS (SELECT FROM agent_grants g JOIN authz_sync s ON s.tenant_id = g.tenant_id
              AND s.synced_version < s.version AND g.subject IN ('channel', 'group') AND s.object_type = g.subject
              AND s.object_id = g.subject_id
            WHERE g.tenant_id = a.tenant_id AND g.agent_id = a.id)
          OR EXISTS (SELECT FROM agent_exclusions x JOIN authz_sync s ON s.tenant_id = x.tenant_id
              AND s.synced_version < s.version AND x.subject = 'group' AND s.object_type = 'group'
              AND s.object_id = x.subject_id
            WHERE x.tenant_id = a.tenant_id AND x.agent_id = a.id)) $$;

-- ---- Invitations (Better Auth organization plugin) ------------------------------------------------------
-- additionalFields: tier and the channels a guest joins on acceptance (comma-separated channel ids).
ALTER TABLE "invitation" ADD COLUMN tier text NOT NULL DEFAULT 'outer' CHECK (tier IN ('core', 'inner', 'outer', 'guest'));
ALTER TABLE "invitation" ADD COLUMN "channelIds" text NOT NULL DEFAULT '';
CREATE INDEX invitation_pending ON "invitation" (lower(email)) WHERE status = 'pending';
GRANT SELECT, INSERT, UPDATE ON "invitation" TO brain_ripple_app;
-- Removing a member deletes their membership row and sessions (the session grant already includes DELETE).


-- Only the transactional invitation flow may add members from an accepted invitation. The verified
-- recipient and tenant are bound to the database session before Better Auth invokes its acceptance hook.
CREATE FUNCTION br_apply_invitation(p_id text) RETURNS TABLE (channel_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE invited record;
  BEGIN
    SELECT i.* INTO STRICT invited FROM "invitation" i
      JOIN "user" u ON lower(u.email) = lower(i.email)
      JOIN "member" m ON m."userId" = u.id AND m."organizationId" = i."organizationId"
      WHERE i.id = p_id AND i."organizationId" = br_tenant() AND u.id = br_user()
        AND m.xmin = pg_current_xact_id()::xid AND u."emailVerified" AND i.status = 'accepted' AND i."expiresAt" > now();
    UPDATE member_tiers SET tier = invited.tier, updated_by = invited."inviterId", updated_at = now()
      WHERE tenant_id = br_tenant() AND user_id = br_user();
    RETURN QUERY
      INSERT INTO channel_members AS cm (tenant_id, channel_id, user_id, role)
        SELECT br_tenant(), unnest(string_to_array(invited."channelIds", ',')), br_user(), 'member'
        ON CONFLICT DO NOTHING RETURNING cm.channel_id;
  END $$;
REVOKE ALL ON FUNCTION br_apply_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_apply_invitation(text) TO brain_ripple_app;

-- Database-side enforcement for revocation and a list of objects whose tuples need replacement.
CREATE FUNCTION br_remove_member(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_is_admin() OR p_user = br_user() THEN
      RAISE EXCEPTION 'member removal denied' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY DELETE FROM channel_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'channel'::text, m.channel_id;
    RETURN QUERY DELETE FROM group_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'group'::text, m.group_id;
    RETURN QUERY DELETE FROM agent_grants g WHERE g.tenant_id = br_tenant()
      AND g.subject = 'user' AND g.subject_id = p_user RETURNING 'agent'::text, g.agent_id;
    RETURN QUERY DELETE FROM agent_exclusions e WHERE e.tenant_id = br_tenant()
      AND e.subject = 'user' AND e.subject_id = p_user RETURNING 'agent'::text, e.agent_id;
    RETURN QUERY SELECT 'agent'::text, a.id FROM agents a
      WHERE a.tenant_id = br_tenant() AND a.kind = 'team' AND a.owner_id = p_user;
    UPDATE bridges b SET revoked_at = now() WHERE b.tenant_id = br_tenant() AND b.owner_id = p_user AND b.revoked_at IS NULL;
    DELETE FROM "session" WHERE "userId" = p_user;
    UPDATE "invitation" i SET status = 'canceled' FROM "user" u
      WHERE i."organizationId" = br_tenant() AND lower(i.email) = lower(u.email)
        AND u.id = p_user AND i.status = 'pending';
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;
REVOKE ALL ON FUNCTION br_remove_member(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_remove_member(text) TO brain_ripple_app;

-- Revoked users can no longer read through former channel ownership or public visibility.
CREATE OR REPLACE FUNCTION br_can_read_channel(p_tenant text, p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tier() IS NOT NULL AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant
        AND c.id = p_channel AND p_tenant = br_tenant()
        AND ((c.visibility = 'public' AND br_tier() <> 'guest') OR c.created_by = br_user()
          OR EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id
            AND m.user_id = br_user()))) $$;
DROP POLICY channel_read ON channels;
CREATE POLICY channel_read ON channels FOR SELECT TO brain_ripple_app USING (br_can_read_channel(tenant_id, id));

-- The local authenticated fixture runs with the app role; it sets a tier only for a member inserted in
-- that transaction. Production acceptance uses br_apply_invitation instead.
CREATE FUNCTION br_set_fixture_tier(p_user text, p_tier text) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE member_tiers SET tier = p_tier
    WHERE tenant_id = br_tenant() AND user_id = p_user AND xmin = pg_current_xact_id()::xid $$;
REVOKE ALL ON FUNCTION br_set_fixture_tier(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_set_fixture_tier(text, text) TO brain_ripple_app;

ALTER TABLE channels ADD COLUMN data_level text NOT NULL DEFAULT 'confidential'
  CHECK (data_level IN ('public', 'internal', 'confidential', 'secret'));
ALTER TABLE work_items ADD COLUMN data_level text NOT NULL DEFAULT 'confidential'
  CHECK (data_level IN ('public', 'internal', 'confidential', 'secret'));
ALTER TABLE sources ADD COLUMN data_level text NOT NULL DEFAULT 'confidential'
  CHECK (data_level IN ('public', 'internal', 'confidential', 'secret'));
