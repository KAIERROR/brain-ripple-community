-- An archived channel can be read but takes no new message, whoever posts it: a member, an Agent or a schedule.

-- Restrictive: it holds together with every policy that allows an insert. The API numbers a message only in a channel
-- that is not archived; this holds without it.
CREATE POLICY message_post_not_archived ON messages AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND NOT EXISTS (SELECT FROM channels c
    WHERE c.tenant_id = messages.tenant_id AND c.id = messages.channel_id AND c.archived));
