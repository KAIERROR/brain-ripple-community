-- Whether the caller is in the channel and it has an owner other than them; for anyone else, false. A policy on
-- channel_members cannot read channel_members itself (Postgres stops it as recursion), so this reads it as a definer,
-- like br_channel_role.
CREATE FUNCTION br_channel_has_other_owner(p_tenant text, p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL
        AND EXISTS (SELECT FROM channel_members s WHERE s.tenant_id = p_tenant AND s.channel_id = p_channel
          AND s.user_id = br_user())
        AND EXISTS (SELECT FROM channel_members o
        WHERE o.tenant_id = p_tenant AND o.channel_id = p_channel
          AND o.role = 'owner' AND o.user_id <> br_user()) $$;
REVOKE ALL ON FUNCTION br_channel_has_other_owner(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_channel_has_other_owner(text,text) TO brain_ripple_app;
-- A plain channel (no department or project behind it) loses a member row in two ways: the person leaves on their own,
-- or the channel's owner takes a plain member out. An owner row goes only when the person leaves and another owner
-- stays, so a channel always keeps one. Unit channels keep their own rule (081 unit_channel_member_remove): their
-- members change through the department or project.
CREATE POLICY channel_member_leave ON channel_members FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = channel_members.tenant_id
    AND c.id = channel_members.channel_id AND c.unit_id IS NULL) AND (
      (user_id = br_user() AND (role = 'member' OR br_channel_has_other_owner(tenant_id, channel_id)))
      OR (role = 'member' AND br_channel_role(tenant_id, channel_id) = 'owner')));

