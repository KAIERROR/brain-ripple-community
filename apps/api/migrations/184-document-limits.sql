-- Document versions count toward the limits of 163: each one is a full copy of the document that is kept for good.
--
-- One with an author (a save, a restore, a rename and every document it rewrites, a move, archiving, the trash, a
-- copy shared with the company) counts toward that person's 24 hours and the workspace total. One from a sync or an
-- import has no author and counts toward the total only, whoever started it. Deleting a document gives its size back
-- to the total, never to the 24 hours. Nothing here removes an old version to make room.
--
-- A full workspace still lets a document go to the trash: deleting it for good, which makes room, starts there. That
-- version counts like any other, and the person's 24 hours can still refuse it.

-- Bytes of the text a version keeps. The database works it out, so no caller can leave it out or set it.
ALTER TABLE kb_revisions ADD COLUMN size integer NOT NULL
  GENERATED ALWAYS AS (octet_length(path) + octet_length(title) + octet_length(body)) STORED;
CREATE INDEX kb_revisions_usage ON kb_revisions (tenant_id) INCLUDE (size);

-- As in 163, with document versions in the workspace total. Without an owner (a sync) only the total can refuse.
CREATE OR REPLACE FUNCTION br_attachment_refusal(p_tenant text, p_owner text, p_more bigint) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_limits attachment_limits%ROWTYPE; v_member bigint; v_workspace bigint;
  BEGIN
    -- An owner that cannot bypass row security would see no files and let everything through, silently.
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'attachment limits: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO STRICT v_limits FROM attachment_limits;
    SELECT coalesce(sum(u.bytes), 0) INTO v_member FROM attachment_uploads u
      WHERE u.tenant_id = p_tenant AND u.owner_id = p_owner AND u.uploaded_at > now() - interval '24 hours';
    IF v_member + p_more > v_limits.member_daily_bytes THEN RETURN 'member'; END IF;
    SELECT coalesce(sum(u.size), 0) INTO v_workspace FROM (
      SELECT a.size FROM attachments a WHERE a.tenant_id = p_tenant
      UNION ALL SELECT d.size FROM dm_files d WHERE d.tenant_id = p_tenant
      UNION ALL SELECT c.size FROM channel_files c WHERE c.tenant_id = p_tenant
      UNION ALL SELECT k.size FROM kb_revisions k WHERE k.tenant_id = p_tenant) u;
    IF v_workspace + p_more > v_limits.workspace_bytes THEN RETURN 'workspace'; END IF;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_attachment_refusal(text, text, bigint) FROM PUBLIC;

-- A version somebody made: the workspace takes one at a time, together with uploads (the lock of 163), so two that
-- fit only one by one cannot both pass. The version is already in the table, so it is in the total.
CREATE FUNCTION br_document_limit() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_refused text;
  BEGIN
    INSERT INTO attachment_upload_locks AS l (tenant_id) VALUES (NEW.tenant_id)
      ON CONFLICT (tenant_id) DO UPDATE SET taken_at = clock_timestamp();
    INSERT INTO attachment_uploads (tenant_id, owner_id, bytes) VALUES (NEW.tenant_id, NEW.author_id, NEW.size);
    DELETE FROM attachment_uploads u WHERE u.tenant_id = NEW.tenant_id AND u.uploaded_at <= now() - interval '25 hours';
    v_refused := br_attachment_refusal(NEW.tenant_id, NEW.author_id, 0);
    -- The trash only, only for a document that is not in it yet, and only with the text the document has now. The
    -- version is written before the document changes, so kb_docs still has the state before the trash.
    IF v_refused = 'workspace' AND NEW.origin = 'trash' AND EXISTS (SELECT FROM kb_docs d
        WHERE d.tenant_id = NEW.tenant_id AND d.id = NEW.doc_id
          AND d.trashed_at IS NULL
          AND d.path = NEW.path AND d.title = NEW.title AND d.body = NEW.body) THEN
      v_refused := NULL;
    END IF;
    IF v_refused = 'member' THEN RAISE EXCEPTION 'member upload limit reached' USING ERRCODE = 'BR001';
    ELSIF v_refused = 'workspace' THEN RAISE EXCEPTION 'workspace attachment limit reached' USING ERRCODE = 'BR002'; END IF;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_document_limit() FROM PUBLIC;
CREATE TRIGGER kb_revisions_limit AFTER INSERT ON kb_revisions
  FOR EACH ROW WHEN (NEW.author_id IS NOT NULL) EXECUTE FUNCTION br_document_limit();

-- A sync or an import is checked once, when it is recorded as done: by then every version it adds and every document
-- it removes is in the total. A refusal undoes all of it. One that adds no version passes in a full workspace too.
CREATE FUNCTION br_synced_document_limit() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    -- created_at defaults to the start of the transaction, so this finds the versions this run wrote.
    IF NOT EXISTS (SELECT FROM kb_revisions k JOIN kb_docs d ON d.tenant_id = k.tenant_id AND d.id = k.doc_id
      WHERE k.tenant_id = NEW.tenant_id AND d.source_id = NEW.source_id AND k.author_id IS NULL
        AND k.created_at = now()) THEN RETURN NULL; END IF;
    INSERT INTO attachment_upload_locks AS l (tenant_id) VALUES (NEW.tenant_id)
      ON CONFLICT (tenant_id) DO UPDATE SET taken_at = clock_timestamp();
    IF br_attachment_refusal(NEW.tenant_id, NULL, 0) IS NOT NULL THEN
      RAISE EXCEPTION 'workspace attachment limit reached' USING ERRCODE = 'BR002';
    END IF;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_synced_document_limit() FROM PUBLIC;
CREATE TRIGGER kb_sync_runs_limit AFTER UPDATE OF status ON kb_sync_runs
  FOR EACH ROW WHEN (NEW.status = 'succeeded' AND OLD.status IS DISTINCT FROM 'succeeded')
  EXECUTE FUNCTION br_synced_document_limit();

-- Versions of the last 24 hours count from the start.
INSERT INTO attachment_uploads (tenant_id, owner_id, bytes, uploaded_at)
  SELECT tenant_id, author_id, size, created_at FROM kb_revisions
  WHERE author_id IS NOT NULL AND size > 0 AND created_at > now() - interval '24 hours';

-- Why a sync or an import stopped: the workspace has no room for what it brings.
ALTER TABLE kb_sync_runs DROP CONSTRAINT kb_sync_runs_error_kind_check;
ALTER TABLE kb_sync_runs ADD CONSTRAINT kb_sync_runs_error_kind_check
  CHECK (error_kind IN ('auth', 'not_found', 'network', 'too_large', 'other', 'import_incomplete', 'import_empty',
    'above_owner_level', 'import_above_owner_level', 'workspace_full'));
ALTER TABLE kb_sources DROP CONSTRAINT kb_sources_last_error_check;
ALTER TABLE kb_sources ADD CONSTRAINT kb_sources_last_error_check
  CHECK (last_error IN ('auth', 'not_found', 'network', 'too_large', 'other', 'import_incomplete', 'import_empty',
    'above_owner_level', 'import_above_owner_level', 'workspace_full'));

