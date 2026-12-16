
-- The keep time of a sent DM file: 365 days after it was sent. contracts chat.ts dmFileKeepDays says the same; an
-- integration test checks they match.
CREATE FUNCTION br_dm_file_keep() RETURNS interval
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$ SELECT interval '365 days' $$;
GRANT EXECUTE ON FUNCTION br_dm_file_keep() TO brain_ripple_app;

CREATE FUNCTION br_count_expired_dm_files(p_message_ids text[]) RETURNS void
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE dm_messages m SET files_expired = least(5, m.files_expired + p.n)
    FROM (SELECT id, count(*)::integer AS n FROM unnest(p_message_ids) AS id WHERE id IS NOT NULL GROUP BY id) p
    WHERE m.tenant_id = br_tenant() AND m.id = p.id AND m.deleted_at IS NULL $$;
REVOKE ALL ON FUNCTION br_count_expired_dm_files(text[]) FROM PUBLIC;

-- 060's departed sweep (with cd16827's owner check), now counting through the shared function. Same signature,
-- grants and rules.
CREATE OR REPLACE FUNCTION br_purge_departed_dm_files() RETURNS TABLE (people bigint, files bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE due text[]; messages text[];
  BEGIN
    IF br_tenant() IS NULL OR br_tenant() = '' THEN
      RAISE EXCEPTION 'departed DM file sweep needs a tenant' USING ERRCODE = '42501';
    END IF;
    -- 060: fail instead of silently dropping departures when the owner cannot bypass row security.
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'departed DM file sweep: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
    WITH gone AS (
      DELETE FROM member_departures d WHERE d.tenant_id = br_tenant() AND d.left_at <= now() - br_departed_dm_file_keep()
        AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = d.tenant_id AND m."userId" = d.user_id)
      RETURNING d.user_id)
      SELECT coalesce(array_agg(user_id), '{}') INTO due FROM gone;
    WITH removed AS (
      DELETE FROM dm_files f WHERE f.tenant_id = br_tenant() AND f.owner_id = ANY (due) RETURNING f.message_id)
      SELECT coalesce(array_agg(message_id), '{}') INTO messages FROM removed;
    PERFORM br_count_expired_dm_files(messages);
    RETURN QUERY SELECT cardinality(due)::bigint, cardinality(messages)::bigint;
  END $$;

-- Workspaces with a DM file due: unsent for 24 hours, or sent br_dm_file_keep() ago.
CREATE FUNCTION br_dm_file_sweep_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT f.tenant_id FROM dm_files f WHERE f.message_id IS NULL AND f.created_at <= now() - interval '24 hours'
    UNION
    SELECT f.tenant_id FROM dm_files f JOIN dm_messages m ON m.tenant_id = f.tenant_id AND m.id = f.message_id
    WHERE m.created_at <= now() - br_dm_file_keep() $$;
REVOKE ALL ON FUNCTION br_dm_file_sweep_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dm_file_sweep_tenants() TO brain_ripple_app;

CREATE FUNCTION br_purge_dm_files() RETURNS TABLE (reason text, files bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE unsent bigint; messages text[];
  BEGIN
    IF br_tenant() IS NULL OR br_tenant() = '' THEN
      RAISE EXCEPTION 'DM file sweep needs a tenant' USING ERRCODE = '42501';
    END IF;
    -- Same as 060: an owner that cannot bypass row security would see no files and delete nothing, silently.
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'DM file sweep: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
    WITH gone AS (
      DELETE FROM dm_files f WHERE f.tenant_id = br_tenant() AND f.message_id IS NULL
        AND f.created_at <= now() - interval '24 hours' RETURNING 1)
      SELECT count(*) INTO unsent FROM gone;
    WITH removed AS (
      DELETE FROM dm_files f USING dm_messages m
        WHERE f.tenant_id = br_tenant() AND m.tenant_id = f.tenant_id AND m.id = f.message_id
          AND m.created_at <= now() - br_dm_file_keep()
        RETURNING f.message_id)
      SELECT coalesce(array_agg(message_id), '{}') INTO messages FROM removed;
    PERFORM br_count_expired_dm_files(messages);
    RETURN QUERY VALUES ('unsent_expired'::text, unsent), ('retention'::text, cardinality(messages)::bigint);
  END $$;
REVOKE ALL ON FUNCTION br_purge_dm_files() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_purge_dm_files() TO brain_ripple_app;
