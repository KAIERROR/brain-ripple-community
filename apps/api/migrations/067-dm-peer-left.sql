
-- Whether the other person of this DM still has a member row in the workspace. Definer: the app role reads "member"
-- only through its own policies, and never member_departures. Answers for the caller's own DMs only (false
-- otherwise, so it reveals nothing about another DM).
CREATE FUNCTION br_dm_peer_present(p_tenant text, p_dm text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM dm_conversations d
        JOIN "member" m ON m."organizationId" = d.tenant_id
          AND m."userId" = CASE WHEN d.user_a = br_user() THEN d.user_b ELSE d.user_a END
        WHERE d.tenant_id = p_tenant AND d.id = p_dm AND p_tenant = br_tenant() AND br_user() IN (d.user_a, d.user_b)) $$;
REVOKE ALL ON FUNCTION br_dm_peer_present(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dm_peer_present(text, text) TO brain_ripple_app;

-- A new message (004).
DROP POLICY dm_message_post ON dm_messages;
CREATE POLICY dm_message_post ON dm_messages FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND author_id = br_user() AND br_is_dm_member(tenant_id, dm_id)
    AND br_dm_peer_present(tenant_id, dm_id));

-- Edit and delete are both an UPDATE (042): an edit keeps deleted_at NULL and needs the other person; turning the
-- message into a tombstone (delete) does not.
DROP POLICY dm_message_author_change ON dm_messages;
CREATE POLICY dm_message_author_change ON dm_messages FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND author_id = br_user() AND br_is_dm_member(tenant_id, dm_id))
  WITH CHECK (tenant_id = br_tenant() AND author_id = br_user() AND br_is_dm_member(tenant_id, dm_id)
    AND (deleted_at IS NOT NULL OR br_dm_peer_present(tenant_id, dm_id)));

-- Files: uploading and attaching need the other person; deleting one's own (unsent, or with a deleted message) does not.
DROP POLICY dm_file_upload ON dm_files;
CREATE POLICY dm_file_upload ON dm_files FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND message_id IS NULL AND br_is_dm_member(tenant_id, dm_id)
    AND br_dm_peer_present(tenant_id, dm_id));
DROP POLICY dm_file_attach ON dm_files;
CREATE POLICY dm_file_attach ON dm_files FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user() AND message_id IS NULL AND br_is_dm_member(tenant_id, dm_id))
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND br_is_dm_member(tenant_id, dm_id)
    AND br_dm_peer_present(tenant_id, dm_id)
    AND EXISTS (SELECT FROM dm_messages m WHERE m.tenant_id = dm_files.tenant_id AND m.id = dm_files.message_id
      AND m.dm_id = dm_files.dm_id AND m.author_id = br_user() AND m.deleted_at IS NULL));
