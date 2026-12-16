
CREATE OR REPLACE FUNCTION br_attachment_sweep_tenants(p_retention_days integer) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT a.tenant_id FROM attachments a WHERE a.task_id IS NULL AND a.created_at < now() - interval '24 hours'
    UNION
    SELECT a.tenant_id FROM attachments a JOIN agent_tasks t ON t.tenant_id = a.tenant_id AND t.id = a.task_id
    WHERE p_retention_days >= 1 AND coalesce(t.finished_at,
      least(t.updated_at, t.created_at + make_interval(days => p_retention_days))) < now() - make_interval(days => p_retention_days) $$;

CREATE OR REPLACE FUNCTION br_purge_attachments(p_retention_days integer)
  RETURNS TABLE (reason text, owner_id text, files bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tenant() IS NULL OR br_tenant() = '' THEN
      RAISE EXCEPTION 'attachment sweep needs a tenant' USING ERRCODE = '42501';
    END IF;
    IF p_retention_days IS NOT NULL AND p_retention_days < 1 THEN
      RAISE EXCEPTION 'attachment retention must be at least 1 day' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY WITH gone AS (
      DELETE FROM attachments a WHERE a.tenant_id = br_tenant() AND a.task_id IS NULL
        AND a.created_at < now() - interval '24 hours'
      RETURNING a.owner_id)
      SELECT 'unsent_expired'::text, g.owner_id, count(*) FROM gone g GROUP BY g.owner_id;
    IF p_retention_days IS NOT NULL THEN
      RETURN QUERY WITH gone AS (
        DELETE FROM attachments a USING agent_tasks t
        WHERE a.tenant_id = br_tenant() AND t.tenant_id = a.tenant_id AND t.id = a.task_id
          AND coalesce(t.finished_at,
      least(t.updated_at, t.created_at + make_interval(days => p_retention_days))) < now() - make_interval(days => p_retention_days)
        RETURNING a.owner_id)
        SELECT 'retention'::text, g.owner_id, count(*) FROM gone g GROUP BY g.owner_id;
    END IF;
  END $$;

DROP FUNCTION br_purge_member_attachments(text);
CREATE FUNCTION br_purge_member_attachments(p_user text) RETURNS TABLE (files bigint, kept bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_is_admin() THEN
      RAISE EXCEPTION 'member file purge denied' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY WITH gone AS (
      DELETE FROM attachments a WHERE a.tenant_id = br_tenant() AND a.owner_id = p_user AND a.task_id IS NULL
      RETURNING 1)
      SELECT (SELECT count(*) FROM gone),
        (SELECT count(*) FROM attachments a WHERE a.tenant_id = br_tenant() AND a.owner_id = p_user
          AND a.task_id IS NOT NULL);
  END $$;
REVOKE ALL ON FUNCTION br_purge_member_attachments(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_purge_member_attachments(text) TO brain_ripple_app;
