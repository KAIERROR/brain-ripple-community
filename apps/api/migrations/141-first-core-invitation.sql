
-- ---- (1) the marker ------------------------------------------------------------------------------------------------
CREATE TABLE first_core_invitations (
  tenant_id text PRIMARY KEY REFERENCES tenants(id),
  invitation_id text NOT NULL UNIQUE REFERENCES "invitation"(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz
);
ALTER TABLE first_core_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE first_core_invitations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON first_core_invitations FROM PUBLIC, brain_ripple_app, brain_ripple_knowledge, brain_ripple_sync;

-- ---- (2) is the door open? -----------------------------------------------------------------------------------------
CREATE FUNCTION br_first_core_invitation_open(p_id text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM first_core_invitations f
      JOIN "invitation" i ON i.id = f.invitation_id AND i."organizationId" = f.tenant_id
      WHERE f.invitation_id = p_id AND f.used_at IS NULL
        AND i.tier = 'core' AND i.status = 'pending' AND i."expiresAt" > now()
        AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = f.tenant_id)
        AND NOT EXISTS (SELECT FROM tenant_settings s WHERE s.tenant_id = f.tenant_id AND s.admin_user_id IS NOT NULL)) $$;
REVOKE ALL ON FUNCTION br_first_core_invitation_open(text) FROM PUBLIC;

-- ---- (3) accepting it ----------------------------------------------------------------------------------------------
-- As 116's br_invitation_inviter_may_invite: it answers only for an invitation of the session's company addressed to
-- the signed-in user's verified email; anything else is false. Only a yes or no comes back.
CREATE FUNCTION br_is_first_core_invitation(p_id text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM "invitation" i
      JOIN "user" u ON u.id = br_user() AND u."emailVerified" AND lower(u.email) = lower(i.email)
      WHERE i.id = p_id AND i."organizationId" = br_tenant() AND i."channelIds" = ''
        AND br_first_core_invitation_open(i.id)) $$;
REVOKE ALL ON FUNCTION br_is_first_core_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_is_first_core_invitation(text) TO brain_ripple_app;

-- Every condition again, now that better-auth has accepted the invitation and added the member: both in this very
-- transaction, and that member the only one. Anything else is 42501, and the whole transaction goes back.
CREATE FUNCTION br_apply_first_core_invitation(p_id text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    -- The API's lockMembership key, as 049 br_transfer_workspace_admin: the rule holds without relying on the caller.
    PERFORM pg_advisory_xact_lock(hashtextextended('tenant-membership:' || br_tenant(), 0));
    PERFORM FROM first_core_invitations f
      WHERE f.tenant_id = br_tenant() AND f.invitation_id = p_id AND f.used_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not this company''s open first core invitation' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM "invitation" i
        JOIN "user" u ON u.id = br_user() AND u."emailVerified" AND lower(u.email) = lower(i.email)
        JOIN "member" m ON m."organizationId" = i."organizationId" AND m."userId" = u.id
        WHERE i.id = p_id AND i."organizationId" = br_tenant() AND i.tier = 'core' AND i."channelIds" = ''
          AND i.status = 'accepted' AND i."expiresAt" > now()
          AND i.xmin = pg_current_xact_id()::xid AND m.xmin = pg_current_xact_id()::xid) THEN
      RAISE EXCEPTION 'the first core invitation is accepted only by its invitee, in this transaction' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT FROM "member" m WHERE m."organizationId" = br_tenant() AND m."userId" <> br_user()) THEN
      RAISE EXCEPTION 'the company already has a member' USING ERRCODE = '42501';
    END IF;
    IF br_workspace_admin() IS NOT NULL THEN
      RAISE EXCEPTION 'the company already has an admin' USING ERRCODE = '42501';
    END IF;
    -- 049's trigger member_tiers_first_core_admin makes the first core member the admin.
    UPDATE member_tiers SET tier = 'core', updated_by = NULL, updated_at = now()
      WHERE tenant_id = br_tenant() AND user_id = br_user();
    UPDATE first_core_invitations SET used_at = now() WHERE tenant_id = br_tenant();
    IF br_tier() IS DISTINCT FROM 'core' OR br_workspace_admin() IS DISTINCT FROM br_user() THEN
      RAISE EXCEPTION 'the first person did not become the core admin' USING ERRCODE = '42501';
    END IF;
  END $$;
REVOKE ALL ON FUNCTION br_apply_first_core_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_apply_first_core_invitation(text) TO brain_ripple_app;

-- ---- (4) the 5-second cleanup --------------------------------------------------------------------------------------
-- 049's bodies plus the last line of each condition.
CREATE OR REPLACE FUNCTION br_stale_core_invitation_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT i."organizationId" FROM "invitation" i JOIN tenant_settings s ON s.tenant_id = i."organizationId"
    WHERE i.status = 'pending' AND i.tier = 'core' AND i."inviterId" IS DISTINCT FROM s.admin_user_id
      AND NOT br_first_core_invitation_open(i.id) $$;
CREATE OR REPLACE FUNCTION br_cancel_stale_core_invitations() RETURNS SETOF text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE "invitation" i SET status = 'canceled'
    WHERE i."organizationId" = br_tenant() AND br_tenant() IS NOT NULL AND i.status = 'pending' AND i.tier = 'core'
      AND i."inviterId" IS DISTINCT FROM br_workspace_admin()
      AND NOT br_first_core_invitation_open(i.id)
    RETURNING i.id $$;
