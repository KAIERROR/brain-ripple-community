ALTER TABLE kb_spaces
  ADD COLUMN max_level text CHECK (max_level IN ('public', 'internal', 'confidential', 'secret'));

ALTER TABLE kb_docs
  ADD COLUMN trashed_at timestamptz,
  ADD COLUMN trashed_by text,
  ADD CONSTRAINT kb_docs_trash_actor_check CHECK ((trashed_at IS NULL) = (trashed_by IS NULL));

ALTER TABLE kb_revisions
  DROP CONSTRAINT kb_revisions_origin_check,
  DROP CONSTRAINT kb_revisions_check,
  DROP CONSTRAINT kb_revisions_check1,
  ADD CONSTRAINT kb_revisions_origin_check CHECK (
    origin IN ('sync', 'import', 'edit', 'restore', 'rename', 'move', 'archive', 'unarchive', 'trash', 'untrash')
  ),
  ADD CONSTRAINT kb_revisions_author_check CHECK (
    (origin NOT IN ('sync', 'import')) = (author_id IS NOT NULL)
  ),
  ADD CONSTRAINT kb_revisions_git_commit_check CHECK (
    origin NOT IN ('sync', 'import') OR commit IS NOT NULL
  ),
  ADD COLUMN operation_id text CHECK (operation_id ~ '^kbo_[0-9a-f]{24}$');


CREATE FUNCTION br_kb_can_manage(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce((SELECT br_kb_can_read(p_tenant, p_doc) AND src.canonical = 'postgres'
        AND ((sp.kind = 'personal' AND sp.owner_id = br_user())
             OR (sp.kind <> 'personal' AND coalesce(br_kb_tier_rank((SELECT t.tier FROM member_tiers t
                   WHERE t.tenant_id = p_tenant AND t.user_id = br_user())), 0) >= 1))
      FROM kb_docs d
      JOIN kb_sources src ON src.tenant_id = d.tenant_id AND src.id = d.source_id
      JOIN kb_spaces sp ON sp.tenant_id = d.tenant_id AND sp.id = d.space_id
      WHERE d.tenant_id = p_tenant AND d.id = p_doc AND p_tenant = br_tenant() AND br_user() IS NOT NULL), false) $$;
REVOKE ALL ON FUNCTION br_kb_can_manage(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_manage(text, text) TO brain_ripple_app;

-- Editing (text, move, rename, archive, trash) now also needs the document out of the trash.
CREATE OR REPLACE FUNCTION br_kb_can_edit(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce((SELECT br_kb_can_manage(p_tenant, p_doc) AND NOT d.archived AND d.trashed_at IS NULL
      FROM kb_docs d WHERE d.tenant_id = p_tenant AND d.id = p_doc), false) $$;

-- The highest level a space takes. kb_spaces.classification stays the floor (it raises a document's level);
-- A project takes its current data level as the ceiling. A custom max_level can only lower it.
CREATE FUNCTION br_kb_space_ceiling(p_tenant text, p_space text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT CASE WHEN sp.kind = 'unit' THEN
      CASE WHEN sp.max_level IS NOT NULL AND br_kb_level_rank(sp.max_level) < br_kb_level_rank(u.data_level)
        THEN sp.max_level ELSE u.data_level END
    ELSE coalesce(sp.max_level, CASE sp.kind
        WHEN 'channel' THEN 'confidential'
        WHEN 'tenant' THEN 'secret'
        ELSE (SELECT CASE t.tier WHEN 'core' THEN 'secret' WHEN 'inner' THEN 'confidential'
                                 WHEN 'outer' THEN 'internal' ELSE 'public' END
                FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = sp.owner_id) END) END
      FROM kb_spaces sp
      LEFT JOIN org_units u ON u.tenant_id = sp.tenant_id AND u.id = sp.unit_id AND u.kind = 'project'
      WHERE sp.tenant_id = p_tenant AND sp.id = p_space AND p_tenant = br_tenant() $$;
REVOKE ALL ON FUNCTION br_kb_space_ceiling(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_space_ceiling(text, text) TO brain_ripple_app;

-- Keep the project-only binding from 081 and reject a setting above the project's current level.
CREATE OR REPLACE FUNCTION br_kb_space_project_only() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE project_level text;
  BEGIN
    IF NEW.unit_id IS NOT NULL THEN
      SELECT u.data_level INTO project_level FROM org_units u
        WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.unit_id AND u.kind = 'project'
        FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'a knowledge space is bound to a project, never to a department' USING ERRCODE = '23514';
      END IF;
      IF br_kb_level_rank(coalesce(NEW.classification, 'public')) > br_kb_level_rank(project_level)
         OR br_kb_level_rank(coalesce(NEW.max_level, 'public')) > br_kb_level_rank(project_level) THEN
        RAISE EXCEPTION 'knowledge space setting is above the project level'
          USING ERRCODE = '23514', CONSTRAINT = 'kb_spaces_project_level';
      END IF;
    END IF;
    RETURN NEW;
  END $$;
DROP TRIGGER kb_spaces_project_only ON kb_spaces;
CREATE TRIGGER kb_spaces_project_only BEFORE INSERT OR UPDATE OF unit_id, kind, max_level, classification ON kb_spaces
  FOR EACH ROW EXECUTE FUNCTION br_kb_space_project_only();

CREATE FUNCTION br_kb_can_add(p_tenant text, p_space text, p_level text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT coalesce(br_kb_tier_rank((SELECT t.tier FROM member_tiers t
                  WHERE t.tenant_id = p_tenant AND t.user_id = br_user())), 0) AS rank)
    SELECT coalesce((SELECT src.canonical = 'postgres'
        AND CASE sp.kind
              WHEN 'personal' THEN sp.owner_id = br_user()
              WHEN 'channel' THEN me.rank >= 1 AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                                    AND m.channel_id = sp.channel_id AND m.user_id = br_user())
              WHEN 'unit' THEN me.rank >= 1 AND br_unit_open(p_tenant, sp.unit_id)
                AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant AND m.unit_id = sp.unit_id
                  AND m.member_kind = 'user' AND m.member_id = br_user())
              ELSE me.rank >= 1 END
        AND me.rank >= br_kb_level_rank(p_level)
        AND br_kb_level_rank(p_level) <= br_kb_level_rank(br_kb_space_ceiling(p_tenant, p_space))
      FROM kb_spaces sp
      JOIN kb_sources src ON src.tenant_id = sp.tenant_id AND src.id = sp.source_id
      CROSS JOIN me
      WHERE sp.tenant_id = p_tenant AND sp.id = p_space AND p_tenant = br_tenant() AND br_user() IS NOT NULL), false) $$;
REVOKE ALL ON FUNCTION br_kb_can_add(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_add(text, text, text) TO brain_ripple_app;

CREATE FUNCTION br_kb_can_place(p_tenant text, p_doc text, p_space text, p_level text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = p_tenant AND d.tenant_id = br_tenant() AND d.id = p_doc
        AND d.space_id = p_space AND d.data_level = p_level)
      OR br_kb_can_add(p_tenant, p_space, p_level) $$;
REVOKE ALL ON FUNCTION br_kb_can_place(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_place(text, text, text, text) TO brain_ripple_app;

CREATE OR REPLACE FUNCTION br_kb_can_read(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc)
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

DROP POLICY kb_read_app ON kb_docs;
CREATE POLICY kb_read_app ON kb_docs FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_kb_can_read(tenant_id, id)
    AND (trashed_at IS NULL OR br_kb_can_manage(tenant_id, id)));

GRANT UPDATE (path, space_id, data_level, archived, trashed_at, trashed_by, rev, updated_at) ON kb_docs
  TO brain_ripple_app;
CREATE POLICY kb_organize_app ON kb_docs FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_kb_can_manage(tenant_id, id))
  WITH CHECK (tenant_id = br_tenant() AND br_kb_can_place(tenant_id, id, space_id, data_level)
    AND trashed_by IS NOT DISTINCT FROM CASE WHEN trashed_at IS NULL THEN NULL ELSE br_user() END);

-- Permissive UPDATE policies are ORed, so kb_edit_app (094) alone would pass a row whose space or level changed,
-- and kb_organize_app alone would pass a text edit of an archived document. This trigger holds each change to its
-- own rule, comparing the old and the new row (a policy sees only one of them). Only brain_ripple_app writes as a
-- person (withKb's brain_ripple_knowledge role passes only the sync writer's shape).
CREATE FUNCTION br_kb_docs_organize_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_space kb_spaces%ROWTYPE;
    v_folder text;
  BEGIN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.source_id IS DISTINCT FROM OLD.source_id
       OR NEW.share IS DISTINCT FROM OLD.share OR NEW.declared_level IS DISTINCT FROM OLD.declared_level THEN
      RAISE EXCEPTION 'kb_docs: tenant, source, share and declared level are the sync''s' USING ERRCODE = '42501';
    END IF;
    -- Anything but leaving the archive or the trash needs the edit right on the document as it was.
    IF (NEW.title, NEW.body, NEW.headings, NEW.path, NEW.space_id, NEW.data_level)
         IS DISTINCT FROM (OLD.title, OLD.body, OLD.headings, OLD.path, OLD.space_id, OLD.data_level)
       OR (NEW.archived AND NOT OLD.archived) OR (NEW.trashed_at IS NOT NULL AND OLD.trashed_at IS NULL) THEN
      IF NOT br_kb_can_edit(OLD.tenant_id, OLD.id) THEN
        RAISE EXCEPTION 'kb_docs: needs the edit right on this document' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF NEW.space_id IS DISTINCT FROM OLD.space_id OR NEW.data_level IS DISTINCT FROM OLD.data_level
       OR NEW.path IS DISTINCT FROM OLD.path THEN
      SELECT * INTO v_space FROM kb_spaces WHERE tenant_id = NEW.tenant_id AND id = NEW.space_id;
      v_folder := CASE WHEN position('/' in NEW.path) > 0 THEN split_part(NEW.path, '/', 1) ELSE '' END;
      IF v_space.id IS NULL OR v_space.source_id <> NEW.source_id OR v_folder <> v_space.folder THEN
        RAISE EXCEPTION 'kb_docs: the path''s first folder must be the space''s folder' USING ERRCODE = '23514';
      END IF;
      -- The level is computed as the sync does: max(declared, the space's floor). Nobody types it in.
      IF NEW.data_level IS DISTINCT FROM (SELECT l FROM unnest(array['public', 'internal', 'confidential', 'secret'])
           WITH ORDINALITY AS x(l, n)
           WHERE n = greatest(br_kb_level_rank(NEW.declared_level), br_kb_level_rank(coalesce(v_space.classification, 'public'))) + 1) THEN
        RAISE EXCEPTION 'kb_docs: data_level is max(declared, space classification)' USING ERRCODE = '23514';
      END IF;
      -- A rename keeps the space and the level: it needs the edit right (above), not the add right (see br_kb_can_place),
      -- so a reader the document is shared with outside its channel, or a document above its space's ceiling, renames.
      IF (NEW.space_id <> OLD.space_id OR NEW.data_level <> OLD.data_level)
         AND NOT br_kb_can_add(NEW.tenant_id, NEW.space_id, NEW.data_level) THEN
        RAISE EXCEPTION 'kb_docs: cannot add this level to that space' USING ERRCODE = '42501';
      END IF;
      IF NEW.space_id IS DISTINCT FROM OLD.space_id AND v_space.kind = 'personal'
         AND (SELECT s.kind FROM kb_spaces s WHERE s.tenant_id = OLD.tenant_id AND s.id = OLD.space_id) <> 'personal' THEN
        RAISE EXCEPTION 'kb_docs: a company document does not move into a personal space' USING ERRCODE = '42501';
      END IF;
    END IF;
    -- The trash time is the database's and who trashed it is the caller, whatever was sent: kb_organize_app's
    -- WITH CHECK on trashed_by alone would not hold, since kb_edit_app's check passes the same row.
    IF NEW.trashed_at IS NULL THEN
      NEW.trashed_by := NULL;
    ELSIF OLD.trashed_at IS NULL THEN
      NEW.trashed_at := clock_timestamp();
      NEW.trashed_by := br_user();
    ELSE
      NEW.trashed_at := OLD.trashed_at;
      NEW.trashed_by := OLD.trashed_by;
    END IF;
    RETURN NEW;
  END $$;
-- A trigger function: nobody calls it directly (EXECUTE is checked only when the trigger is created, by the owner).
REVOKE ALL ON FUNCTION br_kb_docs_organize_guard() FROM PUBLIC;
-- Only the person's role: the knowledge sync writer and maintenance roles keep their own rules (kb_write policies).
-- WHEN runs as the updating role, before the definer function takes over.
CREATE TRIGGER kb_docs_organize_guard BEFORE UPDATE ON kb_docs
  FOR EACH ROW WHEN (current_user = 'brain_ripple_app') EXECUTE FUNCTION br_kb_docs_organize_guard();

-- Versions of an organize change are signed by the caller like an edit; leaving the archive or the trash needs the
-- manage right only (the edit right is false while the document is archived or trashed).
DROP POLICY kb_edit_app ON kb_revisions;
CREATE POLICY kb_edit_app ON kb_revisions FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND author_id = br_user() AND author_name IS NULL AND commit IS NULL
    AND ((origin IN ('edit', 'restore', 'rename', 'move', 'archive', 'trash') AND br_kb_can_edit(tenant_id, doc_id))
      OR (origin IN ('unarchive', 'untrash') AND br_kb_can_manage(tenant_id, doc_id))));

CREATE FUNCTION br_kb_move_revision_space() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE kb_revisions r SET space_id = NEW.space_id
      WHERE r.tenant_id = NEW.tenant_id AND r.doc_id = NEW.id AND r.rev = NEW.rev AND r.origin = 'move'
        AND r.body = NEW.body AND r.title = NEW.title;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_kb_move_revision_space() FROM PUBLIC;
CREATE TRIGGER kb_docs_move_revision_space AFTER UPDATE OF space_id ON kb_docs
  FOR EACH ROW WHEN (NEW.space_id IS DISTINCT FROM OLD.space_id AND NEW.rev = OLD.rev + 1)
  EXECUTE FUNCTION br_kb_move_revision_space();

CREATE FUNCTION br_kb_can_purge(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce((SELECT br_kb_can_manage(p_tenant, p_doc)
        AND (sp.kind = 'personal' OR (SELECT t.tier FROM member_tiers t
               WHERE t.tenant_id = p_tenant AND t.user_id = br_user()) = 'core')
      FROM kb_docs d
      JOIN kb_spaces sp ON sp.tenant_id = d.tenant_id AND sp.id = d.space_id
      WHERE d.tenant_id = p_tenant AND d.id = p_doc AND p_tenant = br_tenant() AND br_user() IS NOT NULL), false) $$;
REVOKE ALL ON FUNCTION br_kb_can_purge(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_purge(text, text) TO brain_ripple_app;

-- The only way a person deletes a document. The app role has no DELETE on kb_docs and none on kb_revisions (094),
-- so this definer does it, checking everything itself from br_tenant() and br_user(): the purge right above and that
-- the document is in the trash, under the row's lock. The caller writes the audit record (kb.doc_purged) in the same
-- transaction before calling this, so a failed delete takes the record back with it. Revisions, outgoing links,
-- vectors and shares go by their ON DELETE CASCADE; links from other documents keep their row as a broken link
-- (to_doc_id NULL, as when the target was trashed). message_object_refs (096) and the audit records keep the deleted
-- id, which is random and never reused; a message shows such a reference as hidden. The kb_doc object is
-- marked pending in the same transaction; its sync finds no document and clears the OpenFGA tuples.
-- Returns false (nothing deleted) when a check fails.
CREATE FUNCTION br_kb_purge(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_trashed timestamptz;
  BEGIN
    IF br_user() IS NULL OR br_tenant() IS NULL OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'not this session''s workspace' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT d.trashed_at INTO v_trashed FROM kb_docs d
      WHERE d.tenant_id = p_tenant AND d.id = p_doc FOR UPDATE;
    IF NOT FOUND OR v_trashed IS NULL OR NOT br_kb_can_purge(p_tenant, p_doc) THEN
      RETURN false;
    END IF;
    UPDATE kb_links SET to_doc_id = NULL WHERE tenant_id = p_tenant AND to_doc_id = p_doc;
    DELETE FROM kb_docs WHERE tenant_id = p_tenant AND id = p_doc;
    PERFORM br_authz_mark_pending(p_tenant, 'kb_doc', p_doc);
    RETURN true;
  END $$;
REVOKE ALL ON FUNCTION br_kb_purge(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_purge(text, text) TO brain_ripple_app;

-- ---- @ of a document (096) -----------------------------------------------------------------------------------
-- kb_read_app lets whoever may manage a trashed document still see it, for the trash list only. An @ is not that list:
-- nobody can @ a trashed document, its old @ show as hidden (refs.ts asks trashed_at too), and it is never shared.
CREATE OR REPLACE FUNCTION br_ref_object_readable(p_tenant text, p_type text, p_object text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE p_type
      WHEN 'work' THEN EXISTS (SELECT FROM work_items w WHERE w.tenant_id = p_tenant AND w.id = p_object
        AND br_work_level_readable(w.data_level))
      WHEN 'decision' THEN EXISTS (SELECT FROM decisions d WHERE d.tenant_id = p_tenant AND d.id = p_object)
      WHEN 'doc' THEN EXISTS (SELECT FROM kb_docs k WHERE k.tenant_id = p_tenant AND k.id = p_object AND k.trashed_at IS NULL)
      ELSE false END $$;

-- br_kb_can_read for someone else than the caller: the same pending rule as above, and a trashed document is readable to no
-- one, so br_kb_share_check names nobody for it and br_kb_share_on_mention shares nothing.
CREATE OR REPLACE FUNCTION br_kb_user_can_read(p_tenant text, p_doc text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_user
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc AND d.trashed_at IS NULL)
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
