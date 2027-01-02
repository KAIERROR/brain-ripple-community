-- The departed member's export gives the text of the moment they left. Their documents stay in the workspace and the
-- sync goes on writing to them; what it writes later is the workspace's, not theirs. Leaving records which version of
-- each document was the current one, and the export reads that version.

-- This replaces functions of 198 and 199. Run before them, they would put the older ones back: stop instead.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = 'public.kb_docs'::regclass AND a.attname = 'held'
        AND NOT a.attisdropped)
      OR to_regprocedure('public.br_kb_recheck_space(text, text)') IS NULL
      OR to_regprocedure('public.br_departed_export_held(text)') IS NULL THEN
    RAISE EXCEPTION 'migration 198 (level ceiling) must run before 201';
  END IF;
  IF to_regprocedure('public.br_departed_export_check(text)') IS NULL
      OR to_regprocedure('public.br_departed_export_index(text)') IS NULL
      OR to_regprocedure('public.br_departed_export(text, text[])') IS NULL THEN
    RAISE EXCEPTION 'migration 199 (export in parts) must run before 201';
  END IF;
END $$;

-- Nobody leaves or comes back between marking those who left already and the new functions.
LOCK TABLE member_tiers, kb_spaces IN SHARE ROW EXCLUSIVE MODE;

-- The kb_revisions.rev that was current when the owner of the personal folder left. NULL: nobody left, or the document
-- came later.
ALTER TABLE kb_docs ADD COLUMN departed_rev int;

-- Only the functions below set it. The sync writer may write every column of kb_docs, and taking one column out of a
-- grant on the whole table changes nothing, so a trigger refuses, as for dm_messages.files_expired (060).
CREATE FUNCTION br_kb_docs_departed_rev_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) THEN
      RAISE EXCEPTION 'departed_rev is set by leaving and coming back only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_kb_docs_departed_rev_guard() FROM PUBLIC;
CREATE TRIGGER kb_docs_departed_rev_insert BEFORE INSERT ON kb_docs
  FOR EACH ROW WHEN (NEW.departed_rev IS NOT NULL) EXECUTE FUNCTION br_kb_docs_departed_rev_guard();
CREATE TRIGGER kb_docs_departed_rev_update BEFORE UPDATE ON kb_docs
  FOR EACH ROW WHEN (NEW.departed_rev IS DISTINCT FROM OLD.departed_rev) EXECUTE FUNCTION br_kb_docs_departed_rev_guard();

-- ---- People who left before this runs --------------------------------------------------------------------------------
-- What they could read on that day was not recorded. A document is given only when nothing about it can have been above
-- them: public now, public in that version, and that version in this folder. Every other document that was there is
-- held, so the export says how many it leaves out. Documents that came later get no version and are not counted, and a
-- folder that is not frozen has none that old: nothing is older than NULL.
-- The version is the last one made until they left; when none is that old, the first one, and the document is held.
-- 198 sets the mark itself and keeps it in a frozen folder, so its trigger is off for this one statement; the trigger
-- that clears vectors and relations of a held document still runs.
ALTER TABLE kb_docs DISABLE TRIGGER kb_docs_hold_update;
UPDATE kb_docs d
  SET departed_rev = v.rev, held = d.held OR NOT v.given,
      held_since = CASE WHEN d.held OR v.given THEN d.held_since ELSE now() END
  FROM (
    SELECT DISTINCT ON (r.tenant_id, r.doc_id) r.tenant_id, r.doc_id, r.rev,
        r.created_at <= s.frozen_at AND doc.data_level = 'public' AND r.declared_level = 'public'
          AND r.space_id = doc.space_id AS given
      FROM kb_spaces s
      JOIN kb_docs doc ON doc.tenant_id = s.tenant_id AND doc.space_id = s.id AND doc.created_at <= s.frozen_at
      JOIN kb_revisions r ON r.tenant_id = doc.tenant_id AND r.doc_id = doc.id
      ORDER BY r.tenant_id, r.doc_id, CASE WHEN r.created_at <= s.frozen_at THEN -r.rev ELSE r.rev END
  ) v
  WHERE d.tenant_id = v.tenant_id AND d.id = v.doc_id;
ALTER TABLE kb_docs ENABLE TRIGGER kb_docs_hold_update;

-- ---- Leaving and coming back -----------------------------------------------------------------------------------------
-- 198's two functions, which also write and clear the version. Their rights stay as they are, here and below: CREATE OR
-- REPLACE keeps them.
-- The order of the locks is 198's: the tier, the folders, then the documents in id order. A sync holds the folder and
-- an edit holds the document until it commits, so the version is read in a statement of its own after the locks: it is
-- the one that edit or sync made, or the one before it, never half of it. Folders frozen earlier keep their versions.
CREATE OR REPLACE FUNCTION br_kb_freeze_departed_personal_spaces() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_spaces text[];
  BEGIN
    PERFORM FROM member_tiers t WHERE t.tenant_id = NEW.tenant_id AND t.user_id = NEW.user_id FOR UPDATE;
    PERFORM FROM kb_spaces s WHERE s.tenant_id = NEW.tenant_id AND s.kind = 'personal' AND s.owner_id = NEW.user_id
      ORDER BY s.id FOR UPDATE;
    WITH frozen AS (
      UPDATE kb_spaces
        SET frozen_at = NEW.left_at
        WHERE tenant_id = NEW.tenant_id AND kind = 'personal' AND owner_id = NEW.user_id
          AND frozen_at IS NULL
        RETURNING id)
    SELECT array_agg(f.id) INTO v_spaces FROM frozen f;
    PERFORM FROM kb_docs d WHERE d.tenant_id = NEW.tenant_id AND d.space_id = ANY (v_spaces) ORDER BY d.id FOR UPDATE;
    UPDATE kb_docs SET departed_rev = rev WHERE tenant_id = NEW.tenant_id AND space_id = ANY (v_spaces);
    WITH ended AS (DELETE FROM kb_owner_allowances a WHERE a.tenant_id = NEW.tenant_id AND a.owner_id = NEW.user_id
        RETURNING a.space_id)
      INSERT INTO kb_owner_allowance_ends (tenant_id, space_id, reason, doc_count)
        SELECT NEW.tenant_id, e.space_id, 'owner_left', count(*) FROM ended e GROUP BY e.space_id;
    RETURN NEW;
  END $$;

CREATE OR REPLACE FUNCTION br_kb_unfreeze_returned_personal_spaces() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_space text;
  BEGIN
    IF EXISTS (SELECT FROM "member" m WHERE m."organizationId" = OLD.tenant_id AND m."userId" = OLD.user_id) THEN
      PERFORM FROM member_tiers t WHERE t.tenant_id = OLD.tenant_id AND t.user_id = OLD.user_id FOR UPDATE;
      PERFORM FROM kb_spaces s WHERE s.tenant_id = OLD.tenant_id AND s.kind = 'personal' AND s.owner_id = OLD.user_id
        ORDER BY s.id FOR UPDATE;
      UPDATE kb_spaces
        SET frozen_at = NULL
        WHERE tenant_id = OLD.tenant_id AND kind = 'personal' AND owner_id = OLD.user_id AND frozen_at IS NOT NULL;
      FOR v_space IN SELECT s.id FROM kb_spaces s WHERE s.tenant_id = OLD.tenant_id AND s.kind = 'personal'
          AND s.owner_id = OLD.user_id ORDER BY s.id LOOP
        PERFORM br_kb_recheck_space(OLD.tenant_id, v_space);
        UPDATE kb_docs SET departed_rev = NULL
          WHERE tenant_id = OLD.tenant_id AND space_id = v_space AND departed_rev IS NOT NULL;
      END LOOP;
    END IF;
    RETURN OLD;
  END $$;

-- ---- The export ------------------------------------------------------------------------------------------------------
-- 199's two functions, and 198's count. Path, title, text, level and time all come from the version of the moment they
-- left; a document without one came later, and the join leaves it out. What the mark says now still counts: a document
-- that rose above them after they left is not given either. Only a personal folder is ever frozen (102's check).
CREATE OR REPLACE FUNCTION br_departed_export_index(p_tenant text) RETURNS TABLE (id text, path text, bytes int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_departed_export_check(p_tenant);
    RETURN QUERY
      SELECT doc.id, r.path, octet_length(r.title) + octet_length(r.body)
        FROM kb_docs doc JOIN kb_spaces s ON s.tenant_id = doc.tenant_id AND s.id = doc.space_id
        JOIN kb_revisions r ON r.tenant_id = doc.tenant_id AND r.doc_id = doc.id AND r.rev = doc.departed_rev
        WHERE doc.tenant_id = p_tenant AND s.owner_id = br_user()
          AND s.frozen_at IS NOT NULL
          AND NOT s.awaiting_setup
          AND NOT doc.held
        ORDER BY r.path, doc.id;
  END $$;

CREATE OR REPLACE FUNCTION br_departed_export(p_tenant text, p_ids text[])
  RETURNS TABLE (path text, title text, body text, frontmatter jsonb, updated_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_departed_export_check(p_tenant);
    RETURN QUERY
      SELECT r.path, r.title, r.body,
          jsonb_build_object('title', r.title, 'classification', r.declared_level), r.created_at
        FROM kb_docs doc JOIN kb_spaces s ON s.tenant_id = doc.tenant_id AND s.id = doc.space_id
        JOIN kb_revisions r ON r.tenant_id = doc.tenant_id AND r.doc_id = doc.id AND r.rev = doc.departed_rev
        WHERE doc.tenant_id = p_tenant AND doc.id = ANY (p_ids) AND s.owner_id = br_user()
          AND s.frozen_at IS NOT NULL
          AND NOT s.awaiting_setup
          AND NOT doc.held
        ORDER BY r.path, doc.id;
  END $$;

-- How many documents they had when they left are kept back. One that came later is held too, and is not theirs to know.
CREATE OR REPLACE FUNCTION br_departed_export_held(p_tenant text) RETURNS int
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_departed_export_check(p_tenant);
    RETURN (SELECT count(*)::int
      FROM kb_docs doc JOIN kb_spaces s ON s.tenant_id = doc.tenant_id AND s.id = doc.space_id
      WHERE doc.tenant_id = p_tenant AND s.owner_id = br_user()
        AND s.frozen_at IS NOT NULL
        AND NOT s.awaiting_setup
        AND doc.departed_rev IS NOT NULL
        AND doc.held);
  END $$;

