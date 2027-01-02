-- 208's br_storage_usage, with one change: files are those in channels. Files in direct messages, with a person (dm_files)
-- or with an agent (attachments), are in no row and in no number, and a person who uploaded only those has no row. The
-- limits of 163 and 184 count them as before.
CREATE OR REPLACE FUNCTION br_storage_usage() RETURNS TABLE (user_id text, file_bytes bigint, version_bytes bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT coalesce(br_is_admin(), false) THEN RAISE EXCEPTION 'core tier required' USING ERRCODE = '42501'; END IF;
    -- An owner that cannot bypass row security would see only some rows and answer too little, silently.
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'storage usage: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT u.who, sum(u.files)::bigint, sum(u.versions)::bigint FROM (
      SELECT c.owner_id AS who, c.size::bigint AS files, 0::bigint AS versions FROM channel_files c
        WHERE c.tenant_id = br_tenant()
      UNION ALL SELECT k.author_id, 0::bigint, k.size::bigint FROM kb_revisions k WHERE k.tenant_id = br_tenant()) u
      GROUP BY u.who;
  END $$;

