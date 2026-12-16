
-- A message may be files only (body ''); the API refuses one with neither text nor files (as dm_messages, 042).
-- 047 required text on a live message; a files-only one has none, so text-or-files is checked at commit instead
-- (messages_not_empty below).
ALTER TABLE messages
  DROP CONSTRAINT messages_tombstone,
  ADD CONSTRAINT messages_tombstone CHECK ((deleted_at IS NULL) = (deleted_by IS NULL)
    AND (deleted_at IS NULL OR body = ''));

CREATE TABLE channel_files (
  id text NOT NULL CHECK (id ~ '^att_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL,
  channel_id text NOT NULL,
  owner_id text NOT NULL,
  -- NULL until sent; set once, by the sender, to one of their own live messages in this channel.
  message_id text,
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 200),
  mime_type text NOT NULL CHECK (mime_type IN ('text/plain', 'text/markdown', 'application/pdf', 'image/png',
    'image/jpeg', 'image/gif', 'image/webp')),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 10485760),
  content bytea NOT NULL CHECK (octet_length(content) = size),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX channel_files_message ON channel_files (tenant_id, message_id) WHERE message_id IS NOT NULL;
-- br_purge_channel_files (below) deletes unsent files after 24 hours.
CREATE INDEX channel_files_unsent ON channel_files (tenant_id, owner_id, created_at) WHERE message_id IS NULL;

ALTER TABLE channel_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_files FORCE ROW LEVEL SECURITY;
REVOKE ALL ON channel_files FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON channel_files TO brain_ripple_app;
GRANT UPDATE (message_id) ON channel_files TO brain_ripple_app;

CREATE POLICY channel_file_read ON channel_files FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_can_read_channel(tenant_id, channel_id) AND (
    (message_id IS NULL AND owner_id = br_user())
    OR EXISTS (SELECT FROM messages m WHERE m.tenant_id = channel_files.tenant_id AND m.id = channel_files.message_id
      AND m.deleted_at IS NULL)));
CREATE POLICY channel_file_upload ON channel_files FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND message_id IS NULL
    AND br_channel_role(tenant_id, channel_id) IS NOT NULL);
-- Attach once, to the uploader's own live message in the same channel.
CREATE POLICY channel_file_attach ON channel_files FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user() AND message_id IS NULL
    AND br_channel_role(tenant_id, channel_id) IS NOT NULL)
  WITH CHECK (tenant_id = br_tenant() AND owner_id = br_user() AND br_channel_role(tenant_id, channel_id) IS NOT NULL
    AND EXISTS (SELECT FROM messages m WHERE m.tenant_id = channel_files.tenant_id AND m.id = channel_files.message_id
      AND m.channel_id = channel_files.channel_id AND m.author_id = br_user() AND m.deleted_at IS NULL));
-- The uploader deletes an unsent file. Sent files go only with their message (trigger) or channel.
CREATE POLICY channel_file_delete ON channel_files FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND owner_id = br_user() AND message_id IS NULL);

-- A message that becomes a tombstone loses its files in the same transaction, whoever removed it (the core member
-- who removes it is usually not the uploader, so this runs as the table owner).
CREATE FUNCTION br_message_files_gone() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    DELETE FROM channel_files WHERE tenant_id = NEW.tenant_id AND message_id = NEW.id;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_message_files_gone() FROM PUBLIC;
CREATE TRIGGER messages_files_gone AFTER UPDATE OF deleted_at ON messages
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION br_message_files_gone();

CREATE FUNCTION br_message_not_empty() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF EXISTS (SELECT FROM messages m WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.id
        AND m.deleted_at IS NULL AND m.body = '')
      AND NOT EXISTS (SELECT FROM channel_files f WHERE f.tenant_id = NEW.tenant_id AND f.message_id = NEW.id) THEN
      RAISE EXCEPTION 'a message needs text or files' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_message_not_empty() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER messages_not_empty AFTER INSERT OR UPDATE OF body, deleted_at ON messages
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION br_message_not_empty();

CREATE FUNCTION br_channel_file_sweep_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT f.tenant_id FROM channel_files f WHERE f.message_id IS NULL
    AND f.created_at <= now() - interval '24 hours' $$;
REVOKE ALL ON FUNCTION br_channel_file_sweep_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_channel_file_sweep_tenants() TO brain_ripple_app;

CREATE FUNCTION br_purge_channel_files() RETURNS bigint
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE unsent bigint;
  BEGIN
    IF br_tenant() IS NULL OR br_tenant() = '' THEN
      RAISE EXCEPTION 'channel file sweep needs a tenant' USING ERRCODE = '42501';
    END IF;
    -- Same as 062: an owner that cannot bypass row security would see no files and delete nothing, silently.
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'channel file sweep: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
    WITH gone AS (
      DELETE FROM channel_files f WHERE f.tenant_id = br_tenant() AND f.message_id IS NULL
        AND f.created_at <= now() - interval '24 hours' RETURNING 1)
      SELECT count(*) INTO unsent FROM gone;
    RETURN unsent;
  END $$;
REVOKE ALL ON FUNCTION br_purge_channel_files() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_purge_channel_files() TO brain_ripple_app;
