-- A plain channel (no department or project behind it) loses a member row in two ways: the person leaves on their own,
-- or the channel's owner takes a plain member out. An owner row goes only when the person leaves and another owner
-- stays, so a channel always keeps one. Unit channels keep their own rule (081 unit_channel_member_remove): their
-- members change through the department or project.
CREATE POLICY channel_member_leave ON channel_members FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = channel_members.tenant_id
    AND c.id = channel_members.channel_id AND c.unit_id IS NULL) AND (
      (user_id = br_user() AND (role = 'member' OR EXISTS (SELECT FROM channel_members o
        WHERE o.tenant_id = channel_members.tenant_id AND o.channel_id = channel_members.channel_id
          AND o.role = 'owner' AND o.user_id <> channel_members.user_id)))
      OR (role = 'member' AND br_channel_role(tenant_id, channel_id) = 'owner')));
