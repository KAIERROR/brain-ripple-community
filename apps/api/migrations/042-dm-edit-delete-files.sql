
ALTER TABLE dm_messages
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by text CHECK (deleted_by IN ('author', 'admin')),
  -- A message may be files only (body ''); the API refuses a message with neither text nor files.
  DROP CONSTRAINT dm_messages_body_check,
  ADD CONSTRAINT dm_messages_body_length CHECK (length(body) <= 10000),
  ADD CONSTRAINT dm_messages_tombstone CHECK ((deleted_at IS NULL) = (deleted_by IS NULL)
    AND (deleted_at IS NULL OR body = ''));

-- Only the author edits or deletes, and only while still in the DM. Column grants keep author, DM and order fixed.
GRANT UPDATE (body, edited_at, deleted_at, deleted_by) ON dm_messages TO brain_ripple_app;
CREATE POLICY dm_message_author_change ON dm_messages FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND author_id = br_user() AND br_is_dm_member(tenant_id, dm_id))
  WITH CHECK (tenant_id = br_tenant() AND author_id = br_user() AND br_is_dm_member(tenant_id, dm_id));

CREATE FUNCTION br_dm_tombstone_final() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF OLD.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'a deleted DM message cannot change' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER dm_messages_tombstone_final BEFORE UPDATE ON dm_messages
  FOR EACH ROW EXECUTE FUNCTION br_dm_tombstone_final();

CREATE TABLE dm_files (
  id text NOT NULL CHECK (id ~ '^att_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL,
  dm_id text NOT NULL,
  owner_id text NOT NULL,
  -- NULL until sent; set once, by the sender, to one of their own messages in this DM.
  message_id text,
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 200),
  mime_type text NOT NULL,
  size integer NOT NULL CHECK (size BETWEEN 1 AND 10485760),
  content bytea NOT NULL CHECK (octet_length(content) = size),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, dm_id) REFERENCES dm_conversations (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES dm_messages (tenant_id, id)
);
CREATE INDEX dm_files_message ON dm_files (tenant_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX dm_files_unsent ON dm_files (tenant_id, owner_id, created_at) WHERE message_id IS NULL;

ALTER TABLE dm_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE dm_files FORCE ROW LEVEL SECURITY;
REVOKE ALL ON dm_files FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON dm_files TO brain_ripple_app;
GRANT UPDATE (message_id) ON dm_files TO brain_ripple_app;

CREATE POLICY dm_file_read ON dm_files FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_dm_member(tenant_id, dm_id) AND (
    (message_id IS NULL AND owner_id = br_user())
    OR EXISTS (SELECT FROM dm_messages m WHERE m.tenant_id = dm_files.tenant_id AND m.id = dm_files.message_id
      AND m.deleted_at IS NULL)));
CREATE POLICY dm_file_upload ON dm_files FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND message_id IS NULL AND br_is_dm_member(tenant_id, dm_id));
-- Attach once, to the uploader's own message in the same DM.
CREATE POLICY dm_file_attach ON dm_files FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user() AND message_id IS NULL AND br_is_dm_member(tenant_id, dm_id))
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND br_is_dm_member(tenant_id, dm_id)
    AND EXISTS (SELECT FROM dm_messages m WHERE m.tenant_id = dm_files.tenant_id AND m.id = dm_files.message_id
      AND m.dm_id = dm_files.dm_id AND m.author_id = br_user() AND m.deleted_at IS NULL));
-- The uploader deletes an unsent file, or the files of a message they delete.
CREATE POLICY dm_file_delete ON dm_files FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user() AND br_is_dm_member(tenant_id, dm_id));
