
-- ---- (1) br_may_invite ---------------------------------------------------------------------------------------------
-- May someone of tier p_inviter_tier invite into p_tier? An unknown or missing tier may not.
CREATE FUNCTION br_may_invite(p_inviter_tier text, p_tier text) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_inviter_tier IS NOT NULL AND br_invite_needs(p_tier) IS NOT NULL
    AND br_tier_rank(p_inviter_tier) > 0
    AND br_tier_rank(p_inviter_tier) >= br_tier_rank(br_invite_needs(p_tier)) $$;
REVOKE ALL ON FUNCTION br_may_invite(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_may_invite(text, text) TO brain_ripple_app;

-- The API's accept check (auth.ts, before better-auth accepts): the invitee, not yet a member, cannot read the
-- inviter's member_tiers row (014 tier_read). SECURITY DEFINER, and it answers only for an invitation of the session's
-- company addressed to the signed-in user's verified email; anything else is false. Only a yes or no comes back.
CREATE FUNCTION br_invitation_inviter_may_invite(p_id text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce((SELECT br_may_invite(t.tier, i.tier) FROM "invitation" i
      JOIN "user" u ON u.id = br_user() AND u."emailVerified" AND lower(u.email) = lower(i.email)
      LEFT JOIN member_tiers t ON t.tenant_id = i."organizationId" AND t.user_id = i."inviterId"
      WHERE i.id = p_id AND i."organizationId" = br_tenant()), false) $$;
REVOKE ALL ON FUNCTION br_invitation_inviter_may_invite(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_invitation_inviter_may_invite(text) TO brain_ripple_app;

-- ---- (2) br_apply_invitation ---------------------------------------------------------------------------------------
-- 078's body; the "still a member" check is now "the inviter's tier now may invite into this tier" (no member_tiers
-- row: no tier, refused as before).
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
    IF NOT br_may_invite((SELECT t.tier FROM member_tiers t WHERE t.tenant_id = invited."organizationId"
        AND t.user_id = invited."inviterId"), invited.tier) THEN
      RAISE EXCEPTION 'the inviter can no longer invite into %', invited.tier USING ERRCODE = '42501';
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

-- ---- (3) cancel what the inviter can no longer make ----------------------------------------------------------------
-- SECURITY DEFINER: the tier change or removal may be made by someone other than the inviter (an admin, or the
-- removal functions), and 078's br_invitation_guard lets only the inviter or a core member cancel; the table owner
-- passes it. It changes only pending invitations of this row's person in this row's company, and only to canceled.
CREATE FUNCTION br_cancel_inviter_invitations() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'DELETE' THEN
      UPDATE "invitation" i SET status = 'canceled'
        WHERE i."organizationId" = OLD.tenant_id AND i."inviterId" = OLD.user_id AND i.status = 'pending';
      RETURN OLD;
    END IF;
    IF br_tier_rank(NEW.tier) < br_tier_rank(OLD.tier) THEN
      UPDATE "invitation" i SET status = 'canceled'
        WHERE i."organizationId" = NEW.tenant_id AND i."inviterId" = NEW.user_id AND i.status = 'pending'
          AND NOT br_may_invite(NEW.tier, i.tier);
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_cancel_inviter_invitations() FROM PUBLIC;
CREATE TRIGGER member_tiers_cancel_inviter_invitations AFTER UPDATE OF tier OR DELETE ON member_tiers
  FOR EACH ROW EXECUTE FUNCTION br_cancel_inviter_invitations();
