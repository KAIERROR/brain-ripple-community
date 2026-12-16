
-- ---- (1) one rule ---------------------------------------------------------------------------------------------------
-- 078's body; only the tier ladder check changed. The trigger invitation_guard stays as it is.
CREATE OR REPLACE FUNCTION br_invitation_guard() RETURNS trigger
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
      IF NOT public.br_may_invite(public.br_tier(), NEW.tier) THEN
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

-- ---- (2) the 5-second cleanup ----------------------------------------------------------------------------------------
-- The companies with such invitations: for the sweep's own role only, as every list of companies since 077.
CREATE FUNCTION br_stale_invitation_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT i."organizationId" FROM "invitation" i
      LEFT JOIN member_tiers t ON t.tenant_id = i."organizationId" AND t.user_id = i."inviterId"
    WHERE i.status = 'pending' AND i.tier <> 'core' AND NOT br_may_invite(t.tier, i.tier) $$;
-- SECURITY DEFINER: the sweep has no signed-in user, whom 078's guard asks for. Only the session's company, and only
-- invitations nobody can accept any more (116's br_apply_invitation asks the same question).
CREATE FUNCTION br_cancel_stale_invitations() RETURNS SETOF text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE "invitation" i SET status = 'canceled'
    WHERE i."organizationId" = br_tenant() AND br_tenant() IS NOT NULL AND i.status = 'pending' AND i.tier <> 'core'
      AND NOT br_may_invite((SELECT t.tier FROM member_tiers t
        WHERE t.tenant_id = i."organizationId" AND t.user_id = i."inviterId"), i.tier)
    RETURNING i.id $$;
REVOKE ALL ON FUNCTION br_stale_invitation_tenants(), br_cancel_stale_invitations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stale_invitation_tenants() TO brain_ripple_sync;
GRANT EXECUTE ON FUNCTION br_cancel_stale_invitations() TO brain_ripple_app;
