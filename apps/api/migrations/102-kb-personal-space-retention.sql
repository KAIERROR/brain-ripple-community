ALTER TABLE kb_spaces ADD COLUMN frozen_at timestamptz;
ALTER TABLE kb_spaces ADD CONSTRAINT kb_spaces_personal_freeze
  CHECK (frozen_at IS NULL OR kind = 'personal');

-- br_remove_member_rows already revokes personal-space shares and queues their authorization updates.
-- Its departure write also covers voluntary leaving and runs in the same transaction.
CREATE FUNCTION br_kb_freeze_departed_personal_spaces() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE kb_spaces
      SET frozen_at = NEW.left_at
      WHERE tenant_id = NEW.tenant_id AND kind = 'personal' AND owner_id = NEW.user_id
        AND frozen_at IS NULL;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_kb_freeze_departed_personal_spaces() FROM PUBLIC;

CREATE TRIGGER kb_freeze_departed_personal_spaces
  AFTER INSERT OR UPDATE OF left_at ON member_departures
  FOR EACH ROW EXECUTE FUNCTION br_kb_freeze_departed_personal_spaces();

-- The three read rules again, each word for word the latest one before it plus "the space is not frozen":
-- br_kb_can_read and br_kb_user_can_read from 098, br_kb_can_see_space from 084. Change one there and it must change here.
CREATE OR REPLACE FUNCTION br_kb_can_read(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc AND s.frozen_at IS NULL)
    SELECT coalesce((SELECT
      ((d.kind = 'personal' AND d.owner_id = br_user())
      OR ((
            d.kind = 'tenant'
            OR (d.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                  AND m.channel_id = d.channel_id AND m.user_id = br_user()))
            OR (d.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant
                  AND m.unit_id = d.unit_id AND m.member_kind = 'user' AND m.member_id = br_user()))
            OR EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = p_tenant AND x.doc_id = d.id AND (
                 (x.subject = 'user' AND x.subject_id = br_user())
                 OR (x.subject = 'group' AND EXISTS (SELECT FROM group_members g WHERE g.tenant_id = p_tenant
                       AND g.group_id = x.subject_id AND g.user_id = br_user()))
                 OR (x.subject = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                       AND m.channel_id = x.subject_id AND m.user_id = br_user())))))
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(d.data_level))))
      AND NOT EXISTS (SELECT FROM authz_sync a WHERE a.tenant_id = p_tenant AND a.object_type = 'kb_doc'
            AND a.object_id = d.id AND a.synced_version < a.version)
      FROM d, me), false) $$;

CREATE OR REPLACE FUNCTION br_kb_user_can_read(p_tenant text, p_doc text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_user
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc AND d.trashed_at IS NULL
                  AND s.frozen_at IS NULL)
    SELECT coalesce((SELECT
      ((d.kind = 'personal' AND d.owner_id = p_user)
      OR ((
            d.kind = 'tenant'
            OR (d.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                  AND m.channel_id = d.channel_id AND m.user_id = p_user))
            OR (d.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant
                  AND m.unit_id = d.unit_id AND m.member_kind = 'user' AND m.member_id = p_user))
            OR EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = p_tenant AND x.doc_id = d.id AND (
                 (x.subject = 'user' AND x.subject_id = p_user)
                 OR (x.subject = 'group' AND EXISTS (SELECT FROM group_members g WHERE g.tenant_id = p_tenant
                       AND g.group_id = x.subject_id AND g.user_id = p_user))
                 OR (x.subject = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                       AND m.channel_id = x.subject_id AND m.user_id = p_user)))))
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(d.data_level))))
      AND NOT EXISTS (SELECT FROM authz_sync a WHERE a.tenant_id = p_tenant AND a.object_type = 'kb_doc'
            AND a.object_id = d.id AND a.synced_version < a.version)
      FROM d, me), false) $$;

CREATE OR REPLACE FUNCTION br_kb_can_see_space(p_tenant text, p_space text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         s AS (SELECT s.kind, s.channel_id, s.owner_id, s.unit_id, coalesce(s.classification, 'public') AS level
                 FROM kb_spaces s WHERE s.tenant_id = p_tenant AND s.id = p_space AND s.frozen_at IS NULL)
    SELECT coalesce((SELECT
      (s.kind = 'personal' AND s.owner_id = br_user())
      OR ((s.kind = 'tenant'
            OR (s.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                  AND m.channel_id = s.channel_id AND m.user_id = br_user()))
            OR (s.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant
                  AND m.unit_id = s.unit_id AND m.member_kind = 'user' AND m.member_id = br_user())))
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(s.level)))
      FROM s, me), false) $$;

-- Coming back before the purge (br_apply_invitation drops the departure row in the same transaction as the new
-- member row): the personal space opens again; the shares removed on leaving stay removed. The DM file sweep
-- (br_purge_departed_dm_files) also drops departure rows, but only of people who are not members, so it opens nothing.
CREATE FUNCTION br_kb_unfreeze_returned_personal_spaces() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF EXISTS (SELECT FROM "member" m WHERE m."organizationId" = OLD.tenant_id AND m."userId" = OLD.user_id) THEN
      UPDATE kb_spaces
        SET frozen_at = NULL
        WHERE tenant_id = OLD.tenant_id AND kind = 'personal' AND owner_id = OLD.user_id AND frozen_at IS NOT NULL;
    END IF;
    RETURN OLD;
  END $$;
REVOKE ALL ON FUNCTION br_kb_unfreeze_returned_personal_spaces() FROM PUBLIC;

CREATE TRIGGER kb_unfreeze_returned_personal_spaces
  AFTER DELETE ON member_departures
  FOR EACH ROW EXECUTE FUNCTION br_kb_unfreeze_returned_personal_spaces();

CREATE FUNCTION br_kb_personal_space_keep() RETURNS interval
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$ SELECT interval '30 days' $$;
GRANT EXECUTE ON FUNCTION br_kb_personal_space_keep() TO brain_ripple_app;

CREATE FUNCTION br_kb_personal_space_export_grace() RETURNS interval
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$ SELECT interval '14 days' $$;
GRANT EXECUTE ON FUNCTION br_kb_personal_space_export_grace() TO brain_ripple_app;

CREATE FUNCTION br_kb_personal_space_purge_after() RETURNS interval
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_kb_personal_space_export_grace() + br_kb_personal_space_keep() $$;
GRANT EXECUTE ON FUNCTION br_kb_personal_space_purge_after() TO brain_ripple_app;

CREATE FUNCTION br_kb_personal_purge_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT s.tenant_id FROM kb_spaces s
        WHERE s.kind = 'personal' AND s.frozen_at <= now() - br_kb_personal_space_purge_after()
          AND EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = s.tenant_id AND d.space_id = s.id) $$;
REVOKE ALL ON FUNCTION br_kb_personal_purge_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_personal_purge_tenants() TO brain_ripple_sync;

-- Fails loudly instead of quietly doing nothing (as 060's sweep): kb_docs has FORCE RLS with knowledge-role policies
-- only, so an owner that cannot bypass row security would see no documents and report nothing due.
CREATE FUNCTION br_kb_personal_purge_check() RETURNS void
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tenant() IS NULL OR br_tenant() = '' THEN
      RAISE EXCEPTION 'personal space purge needs a tenant' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'personal space purge: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
  END $$;
REVOKE ALL ON FUNCTION br_kb_personal_purge_check() FROM PUBLIC;

CREATE FUNCTION br_kb_due_personal_spaces() RETURNS TABLE (space_id text, doc_count bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_kb_personal_purge_check();
    RETURN QUERY
      WITH due AS (
        SELECT s.tenant_id, s.id FROM kb_spaces s
          WHERE s.tenant_id = br_tenant() AND s.kind = 'personal'
            AND s.frozen_at <= now() - br_kb_personal_space_purge_after()
            AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = s.tenant_id AND m."userId" = s.owner_id)
          FOR UPDATE OF s)
      SELECT due.id, count(d.id) FROM due
        JOIN kb_docs d ON d.tenant_id = due.tenant_id AND d.space_id = due.id
        GROUP BY due.id ORDER BY due.id;
  END $$;
REVOKE ALL ON FUNCTION br_kb_due_personal_spaces() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_due_personal_spaces() TO brain_ripple_app;

-- Empties one due space: its documents go (shares, links, revisions and vectors cascade); links from elsewhere to
-- them stay unresolved, as when a sync deletes a document. The space row stays frozen, so a GitHub sync that brings
-- the files back cannot open them. Refuses unless kb.personal_space_purged for this space was written earlier in
-- this transaction. Returns the deleted ids for the OpenFGA push.
CREATE FUNCTION br_kb_purge_personal_space(p_space text) RETURNS TABLE (doc_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_kb_personal_purge_check();
    IF NOT EXISTS (SELECT FROM audit_records a WHERE a.tenant_id = br_tenant() AND a.action = 'kb.personal_space_purged'
        AND a.metadata->>'space_id' = p_space AND a.xmin = pg_current_xact_id()::xid) THEN
      RAISE EXCEPTION 'personal space purge: write kb.personal_space_purged first' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY DELETE FROM kb_docs d USING kb_spaces s
      WHERE d.tenant_id = br_tenant() AND d.space_id = p_space AND s.tenant_id = d.tenant_id AND s.id = d.space_id
        AND s.kind = 'personal' AND s.frozen_at <= now() - br_kb_personal_space_purge_after()
        AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = s.tenant_id AND m."userId" = s.owner_id)
      RETURNING d.id;
  END $$;
REVOKE ALL ON FUNCTION br_kb_purge_personal_space(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_purge_personal_space(text) TO brain_ripple_app;

CREATE FUNCTION br_kb_frozen_personal_spaces() RETURNS TABLE (owner_id text, doc_count bigint, purge_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_kb_is_core(br_user()) THEN
      RAISE EXCEPTION 'frozen personal spaces: core tier only' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT s.owner_id, sum((SELECT count(*) FROM kb_docs d WHERE d.tenant_id = s.tenant_id AND d.space_id = s.id))::bigint,
          min(s.frozen_at) + br_kb_personal_space_purge_after()
        FROM kb_spaces s
        WHERE s.tenant_id = br_tenant() AND s.kind = 'personal' AND s.frozen_at IS NOT NULL
        GROUP BY s.owner_id
        HAVING min(s.frozen_at) > now() - br_kb_personal_space_purge_after()
          OR bool_or(EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = s.tenant_id AND d.space_id = s.id))
        ORDER BY 3, 1 LIMIT 500;
  END $$;
REVOKE ALL ON FUNCTION br_kb_frozen_personal_spaces() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_frozen_personal_spaces() TO brain_ripple_app;
