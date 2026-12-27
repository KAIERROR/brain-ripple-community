-- Each person has a total for the document versions they made, besides the 24 hours and the workspace total of 163. A
-- sync's versions have no author and count toward the workspace total only, as before. Deleting a document for good
-- removes its versions (kb_revisions cascades) and so makes room in this total; the trash does not.
--
-- The core tier can see who uses the room and whether as files or as versions (br_storage_usage).

-- Only the owner changes it, like the other two limits; there is no setting for it yet.
ALTER TABLE attachment_limits ADD COLUMN member_document_bytes bigint NOT NULL DEFAULT 1073741824
  CHECK (member_document_bytes > 0);

CREATE INDEX kb_revisions_author_usage ON kb_revisions (tenant_id, author_id) INCLUDE (size) WHERE author_id IS NOT NULL;

-- As in 184, and the version's author over their own total is refused too (BR003). The trash still passes when only
-- room is missing: deleting for good, which makes room, starts there.
CREATE OR REPLACE FUNCTION br_document_limit() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_refused text; v_versions bigint;
  BEGIN
    INSERT INTO attachment_upload_locks AS l (tenant_id) VALUES (NEW.tenant_id)
      ON CONFLICT (tenant_id) DO UPDATE SET taken_at = clock_timestamp();
    INSERT INTO attachment_uploads (tenant_id, owner_id, bytes) VALUES (NEW.tenant_id, NEW.author_id, NEW.size);
    DELETE FROM attachment_uploads u WHERE u.tenant_id = NEW.tenant_id AND u.uploaded_at <= now() - interval '25 hours';
    v_refused := br_attachment_refusal(NEW.tenant_id, NEW.author_id, 0);
    IF v_refused IS NULL THEN
      -- The version is already in the table, so it is in the sum.
      SELECT coalesce(sum(k.size), 0) INTO v_versions FROM kb_revisions k
        WHERE k.tenant_id = NEW.tenant_id AND k.author_id = NEW.author_id;
      IF v_versions > (SELECT l.member_document_bytes FROM attachment_limits l) THEN v_refused := 'versions'; END IF;
    END IF;
    -- The trash only, only for a document that is not in it yet, and only with the text the document has now. The
    -- version is written before the document changes, so kb_docs still has the state before the trash.
    IF v_refused IN ('workspace', 'versions') AND NEW.origin = 'trash' AND EXISTS (SELECT FROM kb_docs d
        WHERE d.tenant_id = NEW.tenant_id AND d.id = NEW.doc_id
          AND d.trashed_at IS NULL
          AND d.path = NEW.path AND d.title = NEW.title AND d.body = NEW.body) THEN
      v_refused := NULL;
    END IF;
    IF v_refused = 'member' THEN RAISE EXCEPTION 'member upload limit reached' USING ERRCODE = 'BR001';
    ELSIF v_refused = 'workspace' THEN RAISE EXCEPTION 'workspace attachment limit reached' USING ERRCODE = 'BR002';
    ELSIF v_refused = 'versions' THEN RAISE EXCEPTION 'member document limit reached' USING ERRCODE = 'BR003'; END IF;
    RETURN NULL;
  END $$;

-- Who uses the workspace's room, for the core tier of the caller's own company: bytes of files (task, DM and channel
-- files, by who uploaded them) and of document versions (by who made them; NULL for syncs and imports). Ids and
-- numbers only: no file names, titles or text.
CREATE FUNCTION br_storage_usage() RETURNS TABLE (user_id text, file_bytes bigint, version_bytes bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT coalesce(br_is_admin(), false) THEN RAISE EXCEPTION 'core tier required' USING ERRCODE = '42501'; END IF;
    -- An owner that cannot bypass row security would see only some rows and answer too little, silently.
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'storage usage: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT u.who, sum(u.files)::bigint, sum(u.versions)::bigint FROM (
      SELECT a.owner_id AS who, a.size::bigint AS files, 0::bigint AS versions FROM attachments a
        WHERE a.tenant_id = br_tenant()
      UNION ALL SELECT d.owner_id, d.size::bigint, 0::bigint FROM dm_files d WHERE d.tenant_id = br_tenant()
      UNION ALL SELECT c.owner_id, c.size::bigint, 0::bigint FROM channel_files c WHERE c.tenant_id = br_tenant()
      UNION ALL SELECT k.author_id, 0::bigint, k.size::bigint FROM kb_revisions k WHERE k.tenant_id = br_tenant()) u
      GROUP BY u.who;
  END $$;
REVOKE ALL ON FUNCTION br_storage_usage() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_storage_usage() TO brain_ripple_app;

