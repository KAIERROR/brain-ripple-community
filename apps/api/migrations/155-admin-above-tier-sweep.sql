-- People who are in a channel above their tier since before channels checked the tier. The workspace admin lists them and
-- decides each one: out of the channel, or kept as an exception. Nothing is removed by itself.

-- ---- (1) the rows ---------------------------------------------------------------------------------------------------
CREATE FUNCTION br_admin_channel_rows_above_tier()
  RETURNS TABLE (channel_id text, channel_name text, in_unit boolean, data_level text, member_id text, member_tier text,
    member_role text, owner_ids text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT c.id, CASE WHEN br_can_read_channel(c.tenant_id, c.id) THEN c.name END, c.unit_id IS NOT NULL,
        c.data_level, m.user_id, t.tier, m.role,
        coalesce((SELECT array_agg(o.user_id ORDER BY o.user_id) FROM channel_members o WHERE o.tenant_id = c.tenant_id
          AND o.channel_id = c.id AND o.role = 'owner'), ARRAY[]::text[])
      FROM channel_members m
      JOIN channels c ON c.tenant_id = m.tenant_id AND c.id = m.channel_id
      JOIN member_tiers t ON t.tenant_id = m.tenant_id AND t.user_id = m.user_id
      WHERE br_tenant() IS NOT NULL AND br_user() IS NOT NULL AND br_is_workspace_admin()
        AND m.tenant_id = br_tenant() AND NOT m.exception
        AND br_data_level_rank(c.data_level) > coalesce(br_data_level_rank(br_tier_max_level(t.tier)), 0)
      ORDER BY c.id, m.user_id $$;
REVOKE ALL ON FUNCTION br_admin_channel_rows_above_tier() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_admin_channel_rows_above_tier() TO brain_ripple_app;

-- ---- (2) one decision -----------------------------------------------------------------------------------------------
-- Returns the row as it was (the name only when the admin reads the channel), plus notice_name: the channel's name for
-- the notice to its other owners, who read it. The API never returns notice_name to the admin.
CREATE FUNCTION br_admin_resolve_channel_row(p_channel text, p_user text, p_keep boolean)
  RETURNS TABLE (channel_id text, channel_name text, in_unit boolean, data_level text, member_id text, member_tier text,
    member_role text, owner_ids text[], notice_name text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF br_tenant() IS NULL OR br_user() IS NULL OR NOT br_is_workspace_admin() THEN
    RETURN;
  END IF;
  -- Lock the row first, so the check below reads it as it is now and nobody changes it before this transaction ends.
  PERFORM FROM channel_members m WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel AND m.user_id = p_user
    FOR UPDATE;
  RETURN QUERY SELECT r.channel_id, r.channel_name, r.in_unit, r.data_level, r.member_id, r.member_tier, r.member_role,
      r.owner_ids, c.name
    FROM br_admin_channel_rows_above_tier() r
    JOIN channels c ON c.tenant_id = br_tenant() AND c.id = r.channel_id
    WHERE r.channel_id = p_channel AND r.member_id = p_user;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF p_keep THEN
    UPDATE channel_members m SET exception = true
      WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel AND m.user_id = p_user;
  ELSE
    DELETE FROM channel_members m WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel AND m.user_id = p_user;
  END IF;
END $$;
REVOKE ALL ON FUNCTION br_admin_resolve_channel_row(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_admin_resolve_channel_row(text, text, boolean) TO brain_ripple_app;

