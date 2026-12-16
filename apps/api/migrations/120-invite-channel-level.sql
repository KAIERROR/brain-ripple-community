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
            AND br_channel_member_level_ok(br_tenant(), c.id, br_user(), false)
        ON CONFLICT DO NOTHING RETURNING cm.channel_id;
  END $$;

CREATE OR REPLACE FUNCTION br_channel_member_level_ok(p_tenant text, p_channel text, p_user text, p_exception boolean)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(p_tenant = br_tenant() AND br_user() IS NOT NULL
        AND (p_user = br_user() OR br_channel_role(p_tenant, p_channel) = 'owner' OR br_is_workspace_admin()
          OR EXISTS (SELECT FROM channels u WHERE u.tenant_id = p_tenant AND u.id = p_channel AND u.unit_id IS NOT NULL
            AND br_unit_manager(p_tenant, u.unit_id)))
        AND EXISTS (SELECT FROM channels c
        WHERE c.tenant_id = p_tenant AND c.id = p_channel AND CASE WHEN p_exception THEN br_is_workspace_admin()
          ELSE br_data_level_rank(c.data_level) <= coalesce(br_data_level_rank(br_tier_max_level(
            (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_user))), 0) END), false) $$;
