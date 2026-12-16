
-- ---- (1) exception rows --------------------------------------------------------------------------------------------
ALTER TABLE channel_members ADD COLUMN exception boolean NOT NULL DEFAULT false;

-- ---- (2) leave the channels a lowered tier no longer reads -----------------------------------------------------------
-- The rows of p_user in p_tenant whose channel is above what p_tier reads, exception rows left out. No grant: the
-- trigger and br_tier_lowered_channels (both SECURITY DEFINER) call it.
CREATE FUNCTION br_channel_rows_above_tier(p_tenant text, p_user text, p_tier text) RETURNS TABLE (channel_id text)
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT m.channel_id FROM channel_members m
      JOIN channels c ON c.tenant_id = m.tenant_id AND c.id = m.channel_id
      WHERE m.tenant_id = p_tenant AND m.user_id = p_user AND NOT m.exception
        AND br_data_level_rank(c.data_level) > coalesce(br_data_level_rank(br_tier_max_level(p_tier)), 0) $$;
REVOKE ALL ON FUNCTION br_channel_rows_above_tier(text, text, text) FROM PUBLIC;

-- For the API, before it lowers p_user to p_tier: the channels they will leave, each with whom to tell (its other
-- owners, else the workspace admin). Only in the caller's company, for one of its members, and only for a core member
-- (who changes tiers) or the system (no signed-in user: the confirmation sweep); anyone else gets no rows.
CREATE FUNCTION br_tier_lowered_channels(p_user text, p_tier text)
  RETURNS TABLE (channel_id text, channel_name text, in_unit boolean, notify_ids text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT c.id, c.name, c.unit_id IS NOT NULL, coalesce(
          (SELECT array_agg(o.user_id ORDER BY o.user_id) FROM channel_members o WHERE o.tenant_id = c.tenant_id
            AND o.channel_id = c.id AND o.role = 'owner' AND o.user_id <> p_user),
          (SELECT ARRAY[s.admin_user_id] FROM tenant_settings s WHERE s.tenant_id = c.tenant_id
            AND s.admin_user_id IS NOT NULL AND s.admin_user_id <> p_user),
          ARRAY[]::text[])
      FROM br_channel_rows_above_tier(br_tenant(), p_user, p_tier) r
      JOIN channels c ON c.tenant_id = br_tenant() AND c.id = r.channel_id
      WHERE br_tenant() IS NOT NULL AND (br_user() IS NULL OR br_tier() = 'core')
        AND EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = p_user)
      ORDER BY c.id $$;
REVOKE ALL ON FUNCTION br_tier_lowered_channels(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_tier_lowered_channels(text, text) TO brain_ripple_app;

-- 116's body, with the channel rows added to the lowered branch.
CREATE OR REPLACE FUNCTION br_cancel_inviter_invitations() RETURNS trigger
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
      DELETE FROM channel_members m
        WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.user_id
          AND m.channel_id IN (SELECT r.channel_id FROM br_channel_rows_above_tier(NEW.tenant_id, NEW.user_id, NEW.tier) r);
    END IF;
    RETURN NEW;
  END $$;

-- ---- (3) the creator reads their channel only while their tier reads its level -------------------------------------
CREATE OR REPLACE FUNCTION br_can_read_channel(p_tenant text, p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tier() IS NOT NULL AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant
        AND c.id = p_channel AND p_tenant = br_tenant()
        AND ((c.visibility = 'public' AND br_tier() <> 'guest')
          OR (c.created_by = br_user() AND c.unit_id IS NULL
            AND br_data_level_rank(c.data_level) <= coalesce(br_data_level_rank(br_tier_max_level(br_tier())), 0))
          OR EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id
            AND m.user_id = br_user()))) $$;

-- ---- (4) who may be added ------------------------------------------------------------------------------------------
-- May p_user be put into p_channel? A plain row (p_exception false): their tier reads the channel's level. An exception
-- row: the caller is the workspace admin, in a unit channel too. Same company only; a missing channel or tier is false.
-- Only a yes or no.
CREATE FUNCTION br_channel_member_level_ok(p_tenant text, p_channel text, p_user text, p_exception boolean)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(p_tenant = br_tenant() AND EXISTS (SELECT FROM channels c
        WHERE c.tenant_id = p_tenant AND c.id = p_channel AND CASE
          WHEN p_exception THEN br_is_workspace_admin()
          ELSE br_data_level_rank(c.data_level) <= coalesce(br_data_level_rank(br_tier_max_level(
            (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_user))), 0) END), false) $$;
REVOKE ALL ON FUNCTION br_channel_member_level_ok(text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_channel_member_level_ok(text, text, text, boolean) TO brain_ripple_app;

CREATE POLICY member_add_level ON channel_members AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_channel_member_level_ok(tenant_id, channel_id, user_id, exception));

CREATE FUNCTION br_admin_add_channel_exception(p_channel text, p_user text)
  RETURNS TABLE (member_role text, member_joined_at timestamptz, inserted boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF br_tenant() IS NULL OR br_user() IS NULL OR NOT br_is_workspace_admin()
    OR NOT EXISTS (SELECT FROM channels c WHERE c.tenant_id = br_tenant() AND c.id = p_channel AND c.unit_id IS NULL)
    OR NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = br_tenant() AND m."userId" = p_user) THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT m.role::text, m.joined_at, false FROM channel_members m
    WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel AND m.user_id = p_user;
  IF FOUND OR br_channel_member_level_ok(br_tenant(), p_channel, p_user, false) THEN
    RETURN;
  END IF;
  RETURN QUERY INSERT INTO channel_members AS m (tenant_id, channel_id, user_id, role, exception)
    VALUES (br_tenant(), p_channel, p_user, 'member', true) RETURNING m.role::text, m.joined_at, true;
END $$;
REVOKE ALL ON FUNCTION br_admin_add_channel_exception(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_admin_add_channel_exception(text, text) TO brain_ripple_app;
