
-- ---- member ---------------------------------------------------------------------------------------------------
-- Only the signed-in user's own row, in the session's company, role 'member', and only right after that user's verified
-- email accepted an invitation of this company in this transaction (xmin: the accepted row was written by this
-- transaction, as br_apply_invitation already requires of the member row).
CREATE FUNCTION br_member_insert_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF public.br_user() IS NULL OR NEW."userId" IS DISTINCT FROM public.br_user() THEN
      RAISE EXCEPTION 'a member row is added only for the signed-in user' USING ERRCODE = '42501';
    END IF;
    IF NEW."organizationId" IS DISTINCT FROM public.br_tenant() THEN
      RAISE EXCEPTION 'a member row is added only in the session''s company' USING ERRCODE = '42501';
    END IF;
    IF NEW.role IS DISTINCT FROM 'member' THEN
      RAISE EXCEPTION 'the app adds only role member' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM "invitation" i JOIN "user" u ON lower(u.email) = lower(i.email)
        WHERE u.id = NEW."userId" AND u."emailVerified" AND i."organizationId" = NEW."organizationId"
          AND i.status = 'accepted' AND i."expiresAt" > now() AND i.xmin = pg_current_xact_id()::xid) THEN
      RAISE EXCEPTION 'a member row needs an invitation accepted in this transaction' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_member_insert_guard() FROM PUBLIC;
CREATE TRIGGER member_insert_guard BEFORE INSERT ON "member"
  FOR EACH ROW EXECUTE FUNCTION br_member_insert_guard();

-- ---- invitation -----------------------------------------------------------------------------------------------
-- better-auth changes only status (updateInvitation sets status alone): the app keeps UPDATE on that column only, so an
-- invitation's inviter, company, tier, email, channels and expiry cannot be rewritten. The trigger repeats it for any
-- column a later migration might grant.
REVOKE UPDATE ON "invitation" FROM brain_ripple_app;
GRANT UPDATE (status) ON "invitation" TO brain_ripple_app;

CREATE FUNCTION br_tier_rank(p_tier text) RETURNS int
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT coalesce(array_position(ARRAY['guest', 'outer', 'inner', 'core'], p_tier), 0) $$;
CREATE FUNCTION br_invite_needs(p_tier text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT CASE p_tier WHEN 'core' THEN 'core' WHEN 'inner' THEN 'core' WHEN 'outer' THEN 'inner'
    WHEN 'guest' THEN 'inner' END $$;
REVOKE ALL ON FUNCTION br_tier_rank(text), br_invite_needs(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_tier_rank(text), br_invite_needs(text) TO brain_ripple_app;

CREATE FUNCTION br_invitation_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF public.br_user() IS NULL THEN
      RAISE EXCEPTION 'invitations are written only by a signed-in user' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW."inviterId" IS DISTINCT FROM public.br_user() THEN
        RAISE EXCEPTION 'the inviter is the signed-in user' USING ERRCODE = '42501';
      END IF;
      IF NEW."organizationId" IS DISTINCT FROM public.br_tenant() OR public.br_tier() IS NULL THEN
        RAISE EXCEPTION 'an invitation is made only by a member of the session''s company' USING ERRCODE = '42501';
      END IF;
      IF NEW.status IS DISTINCT FROM 'pending' OR NEW.role IS DISTINCT FROM 'member' THEN
        RAISE EXCEPTION 'a new invitation is pending, role member' USING ERRCODE = '42501';
      END IF;
      IF NEW.tier = 'core' AND NOT public.br_is_workspace_admin() THEN
        RAISE EXCEPTION 'only the workspace admin invites into core' USING ERRCODE = '42501';
      END IF;
      IF public.br_tier_rank(public.br_tier()) < public.br_tier_rank(public.br_invite_needs(NEW.tier)) THEN
        RAISE EXCEPTION 'inviting into % needs tier % or above', NEW.tier, public.br_invite_needs(NEW.tier)
          USING ERRCODE = '42501';
      END IF;
      IF NEW."channelIds" <> '' AND EXISTS (
          SELECT FROM unnest(string_to_array(NEW."channelIds", ',')) WITH ORDINALITY AS c(id, n)
          WHERE c.id = '' OR public.br_channel_role(NEW."organizationId", c.id) IS NULL
            OR c.id = ANY ((string_to_array(NEW."channelIds", ','))[1:c.n - 1])) THEN
        RAISE EXCEPTION 'an invitation names only channels the inviter is in, each once' USING ERRCODE = '42501';
      END IF;
      IF NEW."expiresAt" > now() + interval '30 days 5 minutes' THEN
        RAISE EXCEPTION 'an invitation lasts at most 30 days' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
      RAISE EXCEPTION 'only an invitation''s status changes' USING ERRCODE = '42501';
    END IF;
    IF OLD."organizationId" IS DISTINCT FROM public.br_tenant() THEN
      RAISE EXCEPTION 'an invitation changes only in the session''s company' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NULL;
    ELSIF OLD.status = 'pending' AND NEW.status = 'canceled' THEN
      -- As the API: its inviter, or a core member (auth.ts DELETE /api/invitations/:id, manage_tiers).
      IF public.br_tier() IS NULL OR (OLD."inviterId" IS DISTINCT FROM public.br_user() AND NOT public.br_is_admin()) THEN
        RAISE EXCEPTION 'an invitation is cancelled by its inviter or a core member' USING ERRCODE = '42501';
      END IF;
    ELSIF (OLD.status = 'pending' AND NEW.status = 'accepted' AND OLD."expiresAt" > now())
        OR (OLD.status = 'accepted' AND NEW.status = 'pending' AND OLD.xmin = pg_current_xact_id()::xid) THEN
      IF NOT EXISTS (SELECT FROM "user" u WHERE u.id = public.br_user() AND u."emailVerified"
          AND lower(u.email) = lower(OLD.email)) THEN
        RAISE EXCEPTION 'an invitation is accepted only by its invitee' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'this invitation status change is not allowed' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_invitation_guard() FROM PUBLIC;
CREATE TRIGGER invitation_guard BEFORE INSERT OR UPDATE ON "invitation"
  FOR EACH ROW EXECUTE FUNCTION br_invitation_guard();

CREATE OR REPLACE FUNCTION br_member_default_tier() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    INSERT INTO member_tiers (tenant_id, user_id, tier)
      VALUES (NEW."organizationId", NEW."userId", CASE
        WHEN NEW.role IN ('owner', 'admin') THEN 'core'
        WHEN EXISTS (SELECT FROM "invitation" i JOIN "user" u ON lower(u.email) = lower(i.email)
            WHERE u.id = NEW."userId" AND i."organizationId" = NEW."organizationId" AND i.status = 'accepted'
              AND i.tier = 'guest' AND i.xmin = pg_current_xact_id()::xid) THEN 'guest'
        ELSE 'outer' END)
      ON CONFLICT (tenant_id, user_id) DO NOTHING;
    RETURN NEW;
  END $$;

-- ---- br_apply_invitation --------------------------------------------------------------------------------------
-- 060's body plus two checks. (a) Spec item 4: a core invitation counts only while its inviter is the admin of the
-- invitation's own company, read from that company's tenant_settings row by the invitation's organizationId (the same
-- row br_workspace_admin() reads, since the invitation is bound to br_tenant() above; written out so the check does
-- not depend on the session). (b) Design note: the inviter must still be a member of this company (a member_tiers
-- row): an invitation left pending by someone who has since left or been removed no longer lets anyone in.
CREATE OR REPLACE FUNCTION br_apply_invitation(p_id text) RETURNS TABLE (channel_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE invited record;
  BEGIN
    SELECT i.* INTO STRICT invited FROM "invitation" i
      JOIN "user" u ON lower(u.email) = lower(i.email)
      JOIN "member" m ON m."userId" = u.id AND m."organizationId" = i."organizationId"
      WHERE i.id = p_id AND i."organizationId" = br_tenant() AND u.id = br_user()
        AND m.xmin = pg_current_xact_id()::xid AND u."emailVerified" AND i.status = 'accepted' AND i."expiresAt" > now();
    IF invited.tier = 'core' AND invited."inviterId" IS DISTINCT FROM
        (SELECT s.admin_user_id FROM tenant_settings s WHERE s.tenant_id = invited."organizationId") THEN
      RAISE EXCEPTION 'core invitation from someone who is not this company''s admin' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = invited."organizationId"
        AND t.user_id = invited."inviterId") THEN
      RAISE EXCEPTION 'the inviter is no longer a member of this company' USING ERRCODE = '42501';
    END IF;
    DELETE FROM member_departures WHERE tenant_id = br_tenant() AND user_id = br_user();
    UPDATE member_tiers SET tier = invited.tier, updated_by = invited."inviterId", updated_at = now()
      WHERE tenant_id = br_tenant() AND user_id = br_user();
    RETURN QUERY
      INSERT INTO channel_members AS cm (tenant_id, channel_id, user_id, role)
        SELECT br_tenant(), c.id, br_user(), 'member'
          FROM unnest(string_to_array(invited."channelIds", ',')) AS c(id)
          WHERE EXISTS (SELECT FROM channel_members i WHERE i.tenant_id = br_tenant() AND i.channel_id = c.id
            AND i.user_id = invited."inviterId")
        ON CONFLICT DO NOTHING RETURNING cm.channel_id;
  END $$;

-- ---- Fixture accounts -----------------------------------------------------------------------------------------
-- Tests and the local demo sign fixture people in with no invitation (auth.ts bindSession, config.allowedEmails). They
-- join through this function, which works only where the marker role brain_ripple_fixtures exists: init.sql creates
-- it for local and CI databases, and the app role (no CREATEROLE) cannot. It adds the signed-in user's own row in the
-- session's company with role 'member' and the given tier. It replaces 014/049's br_set_fixture_tier, whose "no
-- signed-in user" pass was the system-context convention this migration drops.
DROP FUNCTION br_set_fixture_tier(text, text);
CREATE FUNCTION br_join_as_fixture(p_tier text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = 'brain_ripple_fixtures') THEN
      RAISE EXCEPTION 'fixture accounts only on a local or CI database' USING ERRCODE = '42501';
    END IF;
    IF br_user() IS NULL OR br_tenant() IS NULL THEN
      RAISE EXCEPTION 'a fixture account joins as the signed-in user' USING ERRCODE = '42501';
    END IF;
    IF p_tier IS NULL OR p_tier NOT IN ('core', 'inner', 'outer', 'guest') THEN
      RAISE EXCEPTION 'unknown tier %', p_tier USING ERRCODE = '22023';
    END IF;
    -- Only a new member: never re-tiers someone who is already in the company.
    IF EXISTS (SELECT FROM "member" m WHERE m."organizationId" = br_tenant() AND m."userId" = br_user()) THEN
      RAISE EXCEPTION 'already a member of this company' USING ERRCODE = '42501';
    END IF;
    INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
      VALUES (gen_random_uuid()::text, br_tenant(), br_user(), 'member', now());
    UPDATE member_tiers SET tier = p_tier WHERE tenant_id = br_tenant() AND user_id = br_user();
  END $$;
REVOKE ALL ON FUNCTION br_join_as_fixture(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_join_as_fixture(text) TO brain_ripple_app;
