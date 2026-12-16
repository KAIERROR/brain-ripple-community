-- Limits on uploaded files: how much one member uploads in 24 hours, and how much a workspace keeps. Files on agent
-- tasks (attachments), in direct messages (dm_files) and in channels (channel_files) count together.
-- What counts is the rows that exist: a deleted or removed file gives its bytes back, whatever deleted it.
-- A workspace that is already over a limit keeps its files; only new uploads are refused.

-- One row for the whole deployment, written by `db:migrate` from ATTACHMENT_MEMBER_DAILY_MIB and
-- ATTACHMENT_WORKSPACE_MIB (apps/api/src/attachment-limits.ts). Only the owner reads or writes it.
CREATE TABLE attachment_limits (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  member_daily_bytes bigint NOT NULL DEFAULT 524288000 CHECK (member_daily_bytes > 0),
  workspace_bytes bigint NOT NULL DEFAULT 10737418240 CHECK (workspace_bytes > 0)
);
INSERT INTO attachment_limits DEFAULT VALUES;
ALTER TABLE attachment_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON attachment_limits FROM PUBLIC;

-- The row an upload holds from its check to its commit, one per workspace. It holds no usage: the sums read the files.
CREATE TABLE attachment_upload_locks (
  tenant_id text PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  taken_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE attachment_upload_locks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON attachment_upload_locks FROM PUBLIC;

-- The sums below read only these indexes, never the stored bytes.
CREATE INDEX attachments_usage ON attachments (tenant_id, owner_id, created_at) INCLUDE (size);
CREATE INDEX dm_files_usage ON dm_files (tenant_id, owner_id, created_at) INCLUDE (size);
CREATE INDEX channel_files_usage ON channel_files (tenant_id, owner_id, created_at) INCLUDE (size);

-- The upload time decides what counts in the 24 hours, so it is always the database's own clock.
REVOKE INSERT ON attachments, dm_files, channel_files FROM brain_ripple_app;
GRANT INSERT (id, tenant_id, owner_id, agent_id, name, mime_type, size, data_level, content, task_id)
  ON attachments TO brain_ripple_app;
GRANT INSERT (id, tenant_id, dm_id, owner_id, message_id, name, mime_type, size, content) ON dm_files TO brain_ripple_app;
GRANT INSERT (id, tenant_id, channel_id, owner_id, message_id, name, mime_type, size, content)
  ON channel_files TO brain_ripple_app;

-- Which limit `p_more` further bytes would pass: 'member', 'workspace' or NULL (they fit; exactly full fits).
-- Internal: no role but the owner runs it, and no amount leaves it.
CREATE FUNCTION br_attachment_refusal(p_tenant text, p_owner text, p_more bigint) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_limits attachment_limits%ROWTYPE; v_member bigint; v_workspace bigint;
  BEGIN
    -- An owner that cannot bypass row security would see no files and let everything through, silently.
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'attachment limits: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO STRICT v_limits FROM attachment_limits;
    SELECT coalesce(sum(u.size), 0) INTO v_member FROM (
      SELECT a.size FROM attachments a WHERE a.tenant_id = p_tenant AND a.owner_id = p_owner
        AND a.created_at > now() - interval '24 hours'
      UNION ALL SELECT d.size FROM dm_files d WHERE d.tenant_id = p_tenant AND d.owner_id = p_owner
        AND d.created_at > now() - interval '24 hours'
      UNION ALL SELECT c.size FROM channel_files c WHERE c.tenant_id = p_tenant AND c.owner_id = p_owner
        AND c.created_at > now() - interval '24 hours') u;
    IF v_member + p_more > v_limits.member_daily_bytes THEN RETURN 'member'; END IF;
    SELECT coalesce(sum(u.size), 0) INTO v_workspace FROM (
      SELECT a.size FROM attachments a WHERE a.tenant_id = p_tenant
      UNION ALL SELECT d.size FROM dm_files d WHERE d.tenant_id = p_tenant
      UNION ALL SELECT c.size FROM channel_files c WHERE c.tenant_id = p_tenant) u;
    IF v_workspace + p_more > v_limits.workspace_bytes THEN RETURN 'workspace'; END IF;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_attachment_refusal(text, text, bigint) FROM PUBLIC;

-- The API asks this before it stores a file, for the signed-in person only. No lock: the trigger below decides.
CREATE FUNCTION br_attachment_room(p_bytes bigint) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tenant() IS NULL OR br_user() IS NULL THEN
      RAISE EXCEPTION 'attachment limits need a signed-in person' USING ERRCODE = '42501';
    END IF;
    IF p_bytes IS NULL OR p_bytes < 1 THEN
      RAISE EXCEPTION 'attachment limits need a file size' USING ERRCODE = '22023';
    END IF;
    RETURN br_attachment_refusal(br_tenant(), br_user(), p_bytes);
  END $$;
REVOKE ALL ON FUNCTION br_attachment_room(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_attachment_room(bigint) TO brain_ripple_app;

-- Every stored file, whoever inserts it. AFTER: the bytes are already written, so the workspace's row is held only for
-- the sums and the rest of the transaction. An upload takes this row first and the audit chain's lock after it; nothing
-- that holds the audit lock waits for this row. Deletes do not take it: they only make room.
-- The row is really updated, so a transaction with an older snapshot (REPEATABLE READ) fails instead of summing it.
CREATE FUNCTION br_attachment_limit() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_refused text;
  BEGIN
    INSERT INTO attachment_upload_locks AS l (tenant_id) VALUES (NEW.tenant_id)
      ON CONFLICT (tenant_id) DO UPDATE SET taken_at = clock_timestamp();
    v_refused := br_attachment_refusal(NEW.tenant_id, NEW.owner_id, 0);
    -- The API answers with these codes (apps/api/src/attachment-limits.ts).
    IF v_refused = 'member' THEN
      RAISE EXCEPTION 'member upload limit reached' USING ERRCODE = 'BR001';
    ELSIF v_refused = 'workspace' THEN
      RAISE EXCEPTION 'workspace attachment limit reached' USING ERRCODE = 'BR002';
    END IF;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_attachment_limit() FROM PUBLIC;
CREATE TRIGGER attachments_limit AFTER INSERT ON attachments FOR EACH ROW EXECUTE FUNCTION br_attachment_limit();
CREATE TRIGGER dm_files_limit AFTER INSERT ON dm_files FOR EACH ROW EXECUTE FUNCTION br_attachment_limit();
CREATE TRIGGER channel_files_limit AFTER INSERT ON channel_files FOR EACH ROW EXECUTE FUNCTION br_attachment_limit();

-- The two configured limits, not any usage: the API compares them with its own settings when it starts.
CREATE FUNCTION br_attachment_limit_settings() RETURNS TABLE (member_daily_bytes bigint, workspace_bytes bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT l.member_daily_bytes, l.workspace_bytes FROM attachment_limits l $$;
REVOKE ALL ON FUNCTION br_attachment_limit_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_attachment_limit_settings() TO brain_ripple_app;
