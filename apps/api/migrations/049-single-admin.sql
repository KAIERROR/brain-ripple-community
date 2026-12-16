
-- ---- (1) The admin --------------------------------------------------------------------------------------------
INSERT INTO tenant_settings (tenant_id) SELECT id FROM tenants ON CONFLICT DO NOTHING;
UPDATE tenant_settings s SET admin_user_id = (SELECT t.user_id FROM member_tiers t
    JOIN "member" m ON m."organizationId" = t.tenant_id AND m."userId" = t.user_id
    JOIN "user" u ON u.id = t.user_id
    WHERE t.tenant_id = s.tenant_id AND t.tier = 'core'
    ORDER BY t.updated_at, u."createdAt", t.user_id LIMIT 1),
  updated_at = now();

-- The admin column is written only by the functions below (or the migration owner). Every other column keeps the
-- app's access; a later migration that adds a tenant_settings column grants it here as well.
REVOKE INSERT, UPDATE ON tenant_settings FROM brain_ripple_app;
GRANT INSERT (tenant_id, tier_labels, hidden_tiers, ai_exclude, updated_at) ON tenant_settings TO brain_ripple_app;
GRANT UPDATE (tier_labels, hidden_tiers, ai_exclude, updated_at) ON tenant_settings TO brain_ripple_app;

CREATE FUNCTION br_workspace_admin() RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT s.admin_user_id FROM tenant_settings s WHERE s.tenant_id = br_tenant() $$;
REVOKE ALL ON FUNCTION br_workspace_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_workspace_admin() TO brain_ripple_app;

CREATE FUNCTION br_is_workspace_admin() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(br_user() IS NOT NULL AND br_tier() = 'core' AND br_workspace_admin() = br_user(), false) $$;
REVOKE ALL ON FUNCTION br_is_workspace_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_is_workspace_admin() TO brain_ripple_app;

-- A new workspace: the first person to reach core (its creator) becomes the admin.
CREATE FUNCTION br_first_core_admin() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    INSERT INTO tenant_settings AS s (tenant_id, admin_user_id) VALUES (NEW.tenant_id, NEW.user_id)
      ON CONFLICT (tenant_id) DO UPDATE SET admin_user_id = NEW.user_id, updated_at = now()
      WHERE s.admin_user_id IS NULL;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_first_core_admin() FROM PUBLIC;
CREATE TRIGGER member_tiers_first_core_admin AFTER INSERT OR UPDATE OF tier ON member_tiers
  FOR EACH ROW WHEN (NEW.tier = 'core') EXECUTE FUNCTION br_first_core_admin();

CREATE FUNCTION br_keep_workspace_admin() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF EXISTS (SELECT FROM tenant_settings s WHERE s.tenant_id = OLD.tenant_id AND s.admin_user_id = OLD.user_id)
        AND (TG_OP = 'DELETE' OR NEW.tier <> 'core') THEN
      RAISE EXCEPTION 'the workspace admin stays core' USING ERRCODE = '42501';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END $$;
REVOKE ALL ON FUNCTION br_keep_workspace_admin() FROM PUBLIC;
CREATE TRIGGER member_tiers_keep_workspace_admin BEFORE UPDATE OF tier OR DELETE ON member_tiers
  FOR EACH ROW EXECUTE FUNCTION br_keep_workspace_admin();

-- (2) In the database too: a core row (or a row becoming core) changes only by the admin.
DROP POLICY tier_change ON member_tiers;
CREATE POLICY tier_change ON member_tiers FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin() AND user_id <> br_user() AND (tier <> 'core' OR br_is_workspace_admin()))
  WITH CHECK (tenant_id = br_tenant() AND (tier <> 'core' OR br_is_workspace_admin()));
DROP POLICY tier_remove ON member_tiers;
CREATE POLICY tier_remove ON member_tiers FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin() AND user_id <> br_user() AND (tier <> 'core' OR br_is_workspace_admin()));

-- (5) Handover: the admin names another core member; it takes effect at once (the API audits and notifies).
CREATE FUNCTION br_transfer_workspace_admin(p_user text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('tenant-membership:' || br_tenant(), 0));
    IF NOT br_is_workspace_admin() OR p_user = br_user() OR NOT EXISTS (SELECT FROM member_tiers t
        JOIN "member" m ON m."organizationId" = t.tenant_id AND m."userId" = t.user_id
        WHERE t.tenant_id = br_tenant() AND t.user_id = p_user AND t.tier = 'core' FOR SHARE OF t) THEN
      RAISE EXCEPTION 'admin transfer denied' USING ERRCODE = '42501';
    END IF;
    UPDATE tenant_settings SET admin_user_id = p_user, updated_at = now() WHERE tenant_id = br_tenant();
  END $$;
REVOKE ALL ON FUNCTION br_transfer_workspace_admin(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_transfer_workspace_admin(text) TO brain_ripple_app;

CREATE FUNCTION br_admin_successor() RETURNS TABLE (user_id text, tier text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT t.user_id, t.tier FROM member_tiers t
      JOIN "member" m ON m."organizationId" = t.tenant_id AND m."userId" = t.user_id
      JOIN "user" u ON u.id = t.user_id
      WHERE t.tenant_id = br_tenant() AND t.user_id <> br_user() AND t.tier IN ('core', 'inner', 'outer')
      ORDER BY array_position(ARRAY['core', 'inner', 'outer'], t.tier), t.updated_at, u."createdAt", t.user_id
      LIMIT 1 $$;
REVOKE ALL ON FUNCTION br_admin_successor() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_admin_successor() TO brain_ripple_app;

-- ---- Leaving and removal ------------------------------------------------------------------------------------
-- 041's br_remove_member body, shared with leaving. Not callable by the app directly.
CREATE FUNCTION br_remove_member_rows(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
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
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;
REVOKE ALL ON FUNCTION br_remove_member_rows(text) FROM PUBLIC;

-- Removing someone: a core member removes a non-core one; only the admin removes a core member; nobody the admin.
CREATE OR REPLACE FUNCTION br_remove_member(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_is_admin() OR p_user = br_user() OR p_user = br_workspace_admin()
        OR (EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = p_user AND t.tier = 'core')
          AND NOT br_is_workspace_admin()) THEN
      RAISE EXCEPTION 'member removal denied' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT * FROM br_remove_member_rows(p_user);
  END $$;

-- Leaving: any member but the admin (who hands over first).
CREATE FUNCTION br_leave_workspace() RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NULL OR br_tier() IS NULL OR br_user() = br_workspace_admin() THEN
      RAISE EXCEPTION 'leaving denied' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT * FROM br_remove_member_rows(br_user());
  END $$;
REVOKE ALL ON FUNCTION br_leave_workspace() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_leave_workspace() TO brain_ripple_app;

-- (2) An invitation into core counts only while its inviter is still the admin (an older one from another core
-- member cannot be used). Otherwise as 014.
CREATE OR REPLACE FUNCTION br_apply_invitation(p_id text) RETURNS TABLE (channel_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE invited record;
  BEGIN
    SELECT i.* INTO STRICT invited FROM "invitation" i
      JOIN "user" u ON lower(u.email) = lower(i.email)
      JOIN "member" m ON m."userId" = u.id AND m."organizationId" = i."organizationId"
      WHERE i.id = p_id AND i."organizationId" = br_tenant() AND u.id = br_user()
        AND m.xmin = pg_current_xact_id()::xid AND u."emailVerified" AND i.status = 'accepted' AND i."expiresAt" > now();
    IF invited.tier = 'core' AND invited."inviterId" IS DISTINCT FROM br_workspace_admin() THEN
      RAISE EXCEPTION 'core invitation from someone who is not the admin' USING ERRCODE = '42501';
    END IF;
    UPDATE member_tiers SET tier = invited.tier, updated_by = invited."inviterId", updated_at = now()
      WHERE tenant_id = br_tenant() AND user_id = br_user();
    RETURN QUERY
      INSERT INTO channel_members AS cm (tenant_id, channel_id, user_id, role)
        SELECT br_tenant(), unnest(string_to_array(invited."channelIds", ',')), br_user(), 'member'
        ON CONFLICT DO NOTHING RETURNING cm.channel_id;
  END $$;

ALTER TABLE tenant_settings DROP CONSTRAINT tenant_settings_admin_user_id_fkey,
  ADD CONSTRAINT tenant_settings_admin_user_id_fkey FOREIGN KEY (admin_user_id) REFERENCES "user"(id) ON DELETE RESTRICT;

-- (4) Review 5: the admin's workspace membership row cannot be deleted either (it would leave an admin who is not a
-- member). Leaving and removal never reach the admin (they hand over first / are refused).
CREATE FUNCTION br_keep_workspace_admin_member() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF EXISTS (SELECT FROM "organization" o WHERE o.id = OLD."organizationId")
      AND EXISTS (SELECT FROM tenant_settings s WHERE s.tenant_id = OLD."organizationId" AND s.admin_user_id = OLD."userId") THEN
      RAISE EXCEPTION 'the workspace admin stays a member' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END $$;
REVOKE ALL ON FUNCTION br_keep_workspace_admin_member() FROM PUBLIC;
CREATE TRIGGER member_keep_workspace_admin BEFORE DELETE ON "member"
  FOR EACH ROW EXECUTE FUNCTION br_keep_workspace_admin_member();

DROP POLICY tier_add ON member_tiers;
CREATE POLICY tier_add ON member_tiers FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_is_admin() AND user_id <> br_user() AND (tier <> 'core' OR br_is_workspace_admin()));

-- (2) Review 1: 014's fixture helper sets core only with no signed-in user (sign-in seeding, system context) or for
-- the admin; a core member who is not the admin cannot use it to lift someone they just changed into core.
-- "No signed-in user" is a convention for the system context, not a security boundary: anyone who can run arbitrary
-- SQL can set app.user_id anyway. Through the API only the sign-in seeding fixture path in auth.ts reaches it.
CREATE OR REPLACE FUNCTION br_set_fixture_tier(p_user text, p_tier text) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE member_tiers SET tier = p_tier
    WHERE tenant_id = br_tenant() AND user_id = p_user AND xmin = pg_current_xact_id()::xid
      AND (p_tier <> 'core' OR br_user() IS NULL OR br_is_workspace_admin()) $$;

CREATE FUNCTION br_agent_core_by_admin() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF (TG_OP = 'INSERT' OR OLD.position_tier IS DISTINCT FROM 'core')
        AND br_user() IS NOT NULL AND NOT br_is_workspace_admin() THEN
      RAISE EXCEPTION 'only the workspace admin sets a core position' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_agent_core_by_admin() FROM PUBLIC;
CREATE TRIGGER agents_core_by_admin BEFORE INSERT OR UPDATE OF position_tier ON agents
  FOR EACH ROW WHEN (NEW.position_tier = 'core') EXECUTE FUNCTION br_agent_core_by_admin();

-- (2) Review 4: core invitations still pending from someone who is not the admin (made before this upgrade, or by an
-- admin who has since handed over) can never be accepted. The tier-change sweep (members.ts, every 5 s) cancels
-- them and audits each (invitation.canceled, no actor), so the first sweep after deploy clears the old ones.
CREATE FUNCTION br_stale_core_invitation_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT i."organizationId" FROM "invitation" i JOIN tenant_settings s ON s.tenant_id = i."organizationId"
    WHERE i.status = 'pending' AND i.tier = 'core' AND i."inviterId" IS DISTINCT FROM s.admin_user_id $$;
CREATE FUNCTION br_cancel_stale_core_invitations() RETURNS SETOF text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE "invitation" i SET status = 'canceled'
    WHERE i."organizationId" = br_tenant() AND br_tenant() IS NOT NULL AND i.status = 'pending' AND i.tier = 'core'
      AND i."inviterId" IS DISTINCT FROM br_workspace_admin()
    RETURNING i.id $$;
REVOKE ALL ON FUNCTION br_stale_core_invitation_tenants(), br_cancel_stale_core_invitations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stale_core_invitation_tenants(), br_cancel_stale_core_invitations() TO brain_ripple_app;
