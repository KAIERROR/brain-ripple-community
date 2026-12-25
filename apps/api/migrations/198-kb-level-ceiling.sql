-- A document above its space's level ceiling is held: it stays in the database as the source declares it, and nobody
-- reads it until it fits. The database sets the mark; no caller does.
-- In a personal space one thing is weighed against that: the workspace admin who hands a folder of notes to its owner may
-- confirm that it holds more than the owner's tier reads. What was in it then stays readable to that owner alone, until
-- the document, its space, its owner or the owner's tier changes (kb_owner_allowances below).
-- No tier and no folder setting changes between marking what is there and the triggers below.
LOCK TABLE member_tiers, kb_spaces IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE kb_docs
  ADD COLUMN held boolean NOT NULL DEFAULT false,
  -- The transaction time of the change to held, so that transaction can record what it held.
  ADD COLUMN held_since timestamptz,
  -- Set when a document is released: its vectors went when it was held, and the API indexes it again.
  ADD COLUMN index_due_at timestamptz;
CREATE INDEX kb_docs_held ON kb_docs (tenant_id, held_since) WHERE held;
CREATE INDEX kb_docs_index_due ON kb_docs (tenant_id, source_id) WHERE index_due_at IS NOT NULL;

-- ---- The ceiling -----------------------------------------------------------------------------------------------------
-- One rule for every path. The ceiling is 180's br_kb_space_ceiling, unchanged: for a project and a personal space the
-- lower of the space's own setting and the project's level or what the owner may read. No ceiling (a unit folder without
-- its project, an owner who is not a member) is NULL. Internal: the tenant is the row's, not the session's.
CREATE FUNCTION br_kb_space_level_limit(p_tenant text, p_space text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT CASE WHEN sp.kind IN ('unit', 'personal') THEN
      CASE WHEN sp.max_level IS NOT NULL AND br_kb_level_rank(sp.max_level) < br_kb_level_rank(cap.level)
        THEN sp.max_level ELSE cap.level END
    ELSE coalesce(sp.max_level, CASE sp.kind WHEN 'channel' THEN 'confidential' WHEN 'tenant' THEN 'secret' END) END
      FROM kb_spaces sp
      LEFT JOIN LATERAL (
        SELECT u.data_level AS level FROM org_units u
          WHERE sp.kind = 'unit' AND u.tenant_id = sp.tenant_id AND u.id = sp.unit_id AND u.kind = 'project'
        UNION ALL
        SELECT CASE t.tier WHEN 'core' THEN 'secret' WHEN 'inner' THEN 'confidential' WHEN 'outer' THEN 'internal'
                 ELSE 'public' END
          FROM member_tiers t WHERE sp.kind = 'personal' AND t.tenant_id = sp.tenant_id AND t.user_id = sp.owner_id
      ) cap ON true
      WHERE sp.tenant_id = p_tenant AND sp.id = p_space $$;

CREATE OR REPLACE FUNCTION br_kb_space_ceiling(p_tenant text, p_space text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_kb_space_level_limit(p_tenant, p_space) WHERE p_tenant = br_tenant() $$;

-- The highest level a document has in its space: its own now, or that of a version made there. The owner of a personal
-- space opens those versions whatever their level (094), and they keep it when the document's own is lowered.
CREATE FUNCTION br_kb_kept_rank(p_tenant text, p_space text, p_doc text, p_level text) RETURNS int
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT greatest(br_kb_level_rank(p_level), (SELECT max(br_kb_level_rank(r.declared_level)) FROM kb_revisions r
          WHERE r.tenant_id = p_tenant AND r.doc_id = p_doc AND r.space_id = p_space)) $$;

-- The documents that the owner of a personal space reads although they are above the owner's tier, because the workspace
-- admin confirmed it when the folder was handed over. A row is about one document in one space for one owner, up to the
-- level it had then. br_kb_allow_owner below is the only thing that writes one, and a row that no longer fits is deleted
-- in the transaction that makes it so; nothing brings it back. No role has a right on either table.
CREATE TABLE kb_owner_allowances (
  tenant_id text NOT NULL,
  doc_id text NOT NULL,
  space_id text NOT NULL,
  owner_id text NOT NULL,
  level text NOT NULL CHECK (level IN ('public', 'internal', 'confidential', 'secret')),
  allowed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, doc_id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES kb_docs (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX kb_owner_allowances_space ON kb_owner_allowances (tenant_id, space_id);
-- What a transaction ended, for its audit rows: how many, where and why. Never which documents.
CREATE TABLE kb_owner_allowance_ends (
  tenant_id text NOT NULL,
  space_id text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('level_raised', 'space_changed', 'owner_changed', 'owner_tier_lowered', 'owner_left')),
  doc_count int NOT NULL,
  ended_xid xid8 NOT NULL DEFAULT pg_current_xact_id()
);
CREATE INDEX kb_owner_allowance_ends_xid ON kb_owner_allowance_ends (tenant_id, ended_xid);
ALTER TABLE kb_owner_allowances ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_owner_allowances FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_owner_allowance_ends ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_owner_allowance_ends FORCE ROW LEVEL SECURITY;
REVOKE ALL ON kb_owner_allowances, kb_owner_allowance_ends FROM PUBLIC;

-- Whether a document of this level may not be read in this space. A space without a ceiling takes no level at all. In a
-- personal space the owner's tier has to be enough for every version made there, unless the document is allowed; a lower
-- setting of the space itself always counts.
CREATE FUNCTION br_kb_above_limit(p_tenant text, p_space text, p_doc text, p_level text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce((SELECT CASE
        WHEN sp.kind <> 'personal' THEN
          coalesce(br_kb_level_rank(p_level) > br_kb_level_rank(br_kb_space_level_limit(p_tenant, p_space)), true)
        WHEN t.tier IS NULL THEN true
        WHEN br_kb_level_rank(p_level) > br_kb_level_rank(sp.max_level) THEN true
        WHEN br_kb_kept_rank(p_tenant, p_space, p_doc, p_level) <= br_kb_tier_rank(t.tier) THEN false
        ELSE NOT EXISTS (SELECT FROM kb_owner_allowances a WHERE a.tenant_id = p_tenant AND a.doc_id = p_doc
          AND a.space_id = p_space AND a.owner_id = sp.owner_id) END
      FROM kb_spaces sp
      LEFT JOIN member_tiers t ON t.tenant_id = sp.tenant_id AND t.user_id = sp.owner_id
      WHERE sp.tenant_id = p_tenant AND sp.id = p_space), true) $$;
REVOKE ALL ON FUNCTION br_kb_space_level_limit(text, text), br_kb_space_ceiling(text, text),
  br_kb_kept_rank(text, text, text, text), br_kb_above_limit(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_space_ceiling(text, text) TO brain_ripple_app;

-- ---- Documents already above a ceiling when this runs ----------------------------------------------------------------
-- Before the triggers below exist. What an admin confirmed before this is not known here, so nothing is allowed: such a
-- document is held until it fits. The spaces of people who have left are skipped: they have no tier any more, so every
-- document of theirs would be held and their export would lose it.
UPDATE kb_docs d SET held = true, held_since = now()
  FROM kb_spaces s
  WHERE s.tenant_id = d.tenant_id AND s.id = d.space_id AND s.frozen_at IS NULL
    AND br_kb_above_limit(d.tenant_id, d.space_id, d.id, d.data_level);
DELETE FROM kb_chunks c USING kb_docs d WHERE d.tenant_id = c.tenant_id AND d.id = c.doc_id AND d.held;
INSERT INTO authz_sync (tenant_id, object_type, object_id)
  SELECT d.tenant_id, 'kb_doc', d.id FROM kb_docs d WHERE d.held
  ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET version = authz_sync.version + 1, updated_at = now();

-- ---- Setting the mark ------------------------------------------------------------------------------------------------
-- Every write of a level, a space or the mark itself computes the mark again. The space is locked in a statement of its
-- own, so the next one reads what a concurrent change of the space or of its owner's tier left.
-- The space of someone who left keeps its marks as they were on that day; what a sync adds or raises there is held.
-- A document that goes above the level it was allowed at, or to another space, is not allowed any more, there or back.
CREATE FUNCTION br_kb_docs_hold() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_frozen boolean;
  BEGIN
    PERFORM FROM kb_spaces s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.space_id FOR SHARE;
    SELECT s.frozen_at IS NOT NULL INTO v_frozen FROM kb_spaces s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.space_id;
    IF TG_OP = 'UPDATE' THEN
      WITH ended AS (DELETE FROM kb_owner_allowances a WHERE a.tenant_id = NEW.tenant_id AND a.doc_id = NEW.id
          AND (a.space_id <> NEW.space_id OR br_kb_level_rank(NEW.data_level) > br_kb_level_rank(a.level))
        RETURNING a.space_id)
        INSERT INTO kb_owner_allowance_ends (tenant_id, space_id, reason, doc_count)
          SELECT NEW.tenant_id, e.space_id, CASE WHEN e.space_id <> NEW.space_id THEN 'space_changed' ELSE 'level_raised' END, 1
            FROM ended e;
    END IF;
    IF NOT coalesce(v_frozen, false) THEN
      NEW.held := br_kb_above_limit(NEW.tenant_id, NEW.space_id, NEW.id, NEW.data_level);
    ELSIF TG_OP = 'INSERT' THEN
      NEW.held := true;
    ELSE
      NEW.held := OLD.held OR NEW.space_id IS DISTINCT FROM OLD.space_id
        OR br_kb_level_rank(NEW.data_level) > br_kb_level_rank(OLD.data_level);
    END IF;
    IF TG_OP = 'INSERT' THEN
      NEW.held_since := CASE WHEN NEW.held THEN now() END;
      NEW.index_due_at := NULL;
    ELSIF NEW.held IS DISTINCT FROM OLD.held THEN
      NEW.held_since := CASE WHEN NEW.held THEN now() END;
      NEW.index_due_at := CASE WHEN NOT NEW.held THEN clock_timestamp() END;
    END IF;
    RETURN NEW;
  END $$;

-- A held document has no vectors, and OpenFGA drops its relations (br_authz_kb_doc below). Until that is confirmed the
-- read rules call the document pending, in both directions.
CREATE FUNCTION br_kb_docs_held_changed() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NEW.held THEN
      DELETE FROM kb_chunks WHERE tenant_id = NEW.tenant_id AND doc_id = NEW.id;
    END IF;
    INSERT INTO authz_sync (tenant_id, object_type, object_id) VALUES (NEW.tenant_id, 'kb_doc', NEW.id)
      ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET version = authz_sync.version + 1, updated_at = now();
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_kb_docs_hold(), br_kb_docs_held_changed() FROM PUBLIC;

CREATE TRIGGER kb_docs_hold_insert BEFORE INSERT ON kb_docs FOR EACH ROW EXECUTE FUNCTION br_kb_docs_hold();
CREATE TRIGGER kb_docs_hold_update BEFORE UPDATE ON kb_docs
  FOR EACH ROW WHEN (NEW.held IS DISTINCT FROM OLD.held OR NEW.space_id IS DISTINCT FROM OLD.space_id
    OR NEW.data_level IS DISTINCT FROM OLD.data_level)
  EXECUTE FUNCTION br_kb_docs_hold();
-- Not UPDATE OF held: the mark is set by the trigger above, whatever columns the statement names.
CREATE TRIGGER kb_docs_held_insert AFTER INSERT ON kb_docs
  FOR EACH ROW WHEN (NEW.held) EXECUTE FUNCTION br_kb_docs_held_changed();
CREATE TRIGGER kb_docs_held_update AFTER UPDATE ON kb_docs
  FOR EACH ROW WHEN (NEW.held IS DISTINCT FROM OLD.held) EXECUTE FUNCTION br_kb_docs_held_changed();

-- ---- When the ceiling itself changes ---------------------------------------------------------------------------------
-- Marks every document of one space again, both ways. Locks the space, then its documents in id order (as a rename
-- does), and computes in a later statement. A frozen space is left as it is.
CREATE FUNCTION br_kb_recheck_space(p_tenant text, p_space text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM FROM kb_spaces s WHERE s.tenant_id = p_tenant AND s.id = p_space FOR UPDATE;
    PERFORM FROM kb_docs d WHERE d.tenant_id = p_tenant AND d.space_id = p_space ORDER BY d.id FOR UPDATE;
    UPDATE kb_docs d SET held = NOT d.held
      FROM kb_spaces s
      WHERE d.tenant_id = p_tenant AND d.space_id = p_space AND s.tenant_id = d.tenant_id AND s.id = d.space_id
        AND s.frozen_at IS NULL AND d.held IS DISTINCT FROM br_kb_above_limit(d.tenant_id, d.space_id, d.id, d.data_level);
  END $$;
REVOKE ALL ON FUNCTION br_kb_recheck_space(text, text) FROM PUBLIC;

-- For the settings page, which writes as the sync writer. Answers the ceiling it used, for the folder's own level.
CREATE FUNCTION br_kb_recheck_held(p_space text) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tenant() IS NULL OR NOT br_kb_writer() THEN
      RAISE EXCEPTION 'only the knowledge writer marks a space again' USING ERRCODE = '42501';
    END IF;
    PERFORM br_kb_recheck_space(br_tenant(), p_space);
    RETURN br_kb_space_level_limit(br_tenant(), p_space);
  END $$;

-- Before a personal space is locked for its settings: a change of its new owner's tier waits for this transaction, then
-- finds the space. The order is the same everywhere: a person's tier, then their spaces in id order, then documents.
CREATE FUNCTION br_kb_lock_owner_tier(p_user text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tenant() IS NULL OR NOT br_kb_writer() THEN
      RAISE EXCEPTION 'only the knowledge writer locks an owner' USING ERRCODE = '42501';
    END IF;
    PERFORM FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = p_user FOR SHARE;
  END $$;
REVOKE ALL ON FUNCTION br_kb_recheck_held(text), br_kb_lock_owner_tier(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_recheck_held(text), br_kb_lock_owner_tier(text) TO brain_ripple_knowledge;

-- ---- What the workspace admin confirms -------------------------------------------------------------------------------
-- Allows the owner of a personal space the documents that are in it now and above the owner's tier, archived and trashed
-- ones too. It asks everything itself: the caller is the workspace admin, the owner is a member with a tier, and the
-- admin applied, in this very transaction, a preview that hands this folder to this person and says that it holds more
-- than they may read. The levels are read here, from the documents and their versions; the caller gives none. Locks as
-- everywhere: the owner's tier, the space, its documents in id order. Marking them again is the caller's next step.
CREATE FUNCTION br_kb_allow_owner(p_space text) RETURNS int
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_owner text;
    v_tier text;
    v_space record;
    v_count int;
  BEGIN
    IF br_tenant() IS NULL OR NOT br_is_workspace_admin() OR NOT br_kb_is_core(br_user()) THEN
      RAISE EXCEPTION 'only the workspace admin allows an owner more than their tier' USING ERRCODE = '42501';
    END IF;
    SELECT s.owner_id INTO v_owner FROM kb_spaces s WHERE s.tenant_id = br_tenant() AND s.id = p_space;
    PERFORM FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = v_owner FOR SHARE;
    PERFORM FROM kb_spaces s WHERE s.tenant_id = br_tenant() AND s.id = p_space FOR UPDATE;
    SELECT s.source_id, s.folder, s.owner_id INTO v_space FROM kb_spaces s
      WHERE s.tenant_id = br_tenant() AND s.id = p_space AND s.kind = 'personal' AND s.owner_id = v_owner
        AND s.frozen_at IS NULL AND NOT s.awaiting_setup;
    SELECT t.tier INTO v_tier FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = v_space.owner_id
      AND EXISTS (SELECT FROM "member" m WHERE m."organizationId" = t.tenant_id AND m."userId" = t.user_id);
    IF v_tier IS NULL OR NOT EXISTS (
        SELECT FROM kb_import_previews p CROSS JOIN LATERAL jsonb_array_elements(p.folders) f
          WHERE p.tenant_id = br_tenant() AND p.source_id = v_space.source_id AND p.status = 'applied'
            AND p.created_by = br_user() AND p.decided_xid = pg_current_xact_id()
            AND f.value->>'folder' = v_space.folder AND f.value->'setting'->>'kind' = 'personal'
            AND f.value->'setting'->>'owner_id' = v_space.owner_id
            AND f.value->'setting'->'confirm_above_owner' = 'true'::jsonb) THEN
      RAISE EXCEPTION 'nothing was confirmed for the owner of this space' USING ERRCODE = '42501';
    END IF;
    PERFORM FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.space_id = p_space ORDER BY d.id FOR UPDATE;
    INSERT INTO kb_owner_allowances (tenant_id, doc_id, space_id, owner_id, level)
      SELECT d.tenant_id, d.id, d.space_id, v_space.owner_id,
          (ARRAY['public', 'internal', 'confidential', 'secret'])[k.rank + 1]
        FROM kb_docs d
        CROSS JOIN LATERAL (SELECT br_kb_kept_rank(d.tenant_id, d.space_id, d.id, d.data_level) AS rank) k
        WHERE d.tenant_id = br_tenant() AND d.space_id = p_space AND k.rank > br_kb_tier_rank(v_tier);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  END $$;
REVOKE ALL ON FUNCTION br_kb_allow_owner(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_allow_owner(text) TO brain_ripple_app;

-- A space that gets another owner, or stops being personal, allows nothing any more. Before the new setting is confirmed:
-- the change of the space comes first, and what is confirmed for the new owner is written after it.
CREATE FUNCTION br_kb_space_owner_changed() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    WITH ended AS (DELETE FROM kb_owner_allowances a WHERE a.tenant_id = NEW.tenant_id AND a.space_id = NEW.id RETURNING 1)
      INSERT INTO kb_owner_allowance_ends (tenant_id, space_id, reason, doc_count)
        SELECT NEW.tenant_id, NEW.id, 'owner_changed', count(*) FROM ended HAVING count(*) > 0;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_kb_space_owner_changed() FROM PUBLIC;
CREATE TRIGGER kb_spaces_owner_changed AFTER UPDATE ON kb_spaces
  FOR EACH ROW WHEN (NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.kind IS DISTINCT FROM OLD.kind)
  EXECUTE FUNCTION br_kb_space_owner_changed();

-- A tier change marks the person's own spaces again in the same transaction, up and down. Every statement that sets the
-- tier counts, also to the value it has: a person who returns gets the row with the default tier first. Not on DELETE:
-- a person who leaves keeps their export as it was. A lower tier ends everything this person was allowed, also what the
-- new tier still reads, before the documents are marked; no later tier brings it back.
CREATE FUNCTION br_kb_owner_tier_changed() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_space text;
  BEGIN
    PERFORM FROM kb_spaces s WHERE s.tenant_id = NEW.tenant_id AND s.kind = 'personal' AND s.owner_id = NEW.user_id
      ORDER BY s.id FOR UPDATE;
    IF br_kb_tier_rank(NEW.tier) < br_kb_tier_rank(OLD.tier) THEN
      WITH ended AS (DELETE FROM kb_owner_allowances a WHERE a.tenant_id = NEW.tenant_id AND a.owner_id = NEW.user_id
          RETURNING a.space_id)
        INSERT INTO kb_owner_allowance_ends (tenant_id, space_id, reason, doc_count)
          SELECT NEW.tenant_id, e.space_id, 'owner_tier_lowered', count(*) FROM ended e GROUP BY e.space_id;
    END IF;
    FOR v_space IN SELECT s.id FROM kb_spaces s WHERE s.tenant_id = NEW.tenant_id AND s.kind = 'personal'
        AND s.owner_id = NEW.user_id ORDER BY s.id LOOP
      PERFORM br_kb_recheck_space(NEW.tenant_id, v_space);
    END LOOP;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_kb_owner_tier_changed() FROM PUBLIC;
CREATE TRIGGER member_tiers_recheck_spaces AFTER UPDATE OF tier ON member_tiers
  FOR EACH ROW EXECUTE FUNCTION br_kb_owner_tier_changed();

-- 102's two triggers, in the lock order above. Leaving changes no mark, but ends what the person was allowed: who comes
-- back reads what their tier then reads.
CREATE OR REPLACE FUNCTION br_kb_freeze_departed_personal_spaces() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM FROM member_tiers t WHERE t.tenant_id = NEW.tenant_id AND t.user_id = NEW.user_id FOR UPDATE;
    PERFORM FROM kb_spaces s WHERE s.tenant_id = NEW.tenant_id AND s.kind = 'personal' AND s.owner_id = NEW.user_id
      ORDER BY s.id FOR UPDATE;
    UPDATE kb_spaces
      SET frozen_at = NEW.left_at
      WHERE tenant_id = NEW.tenant_id AND kind = 'personal' AND owner_id = NEW.user_id
        AND frozen_at IS NULL;
    WITH ended AS (DELETE FROM kb_owner_allowances a WHERE a.tenant_id = NEW.tenant_id AND a.owner_id = NEW.user_id
        RETURNING a.space_id)
      INSERT INTO kb_owner_allowance_ends (tenant_id, space_id, reason, doc_count)
        SELECT NEW.tenant_id, e.space_id, 'owner_left', count(*) FROM ended e GROUP BY e.space_id;
    RETURN NEW;
  END $$;

-- Coming back with a lower tier is a tier change too: the spaces are marked again once they are no longer frozen.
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
      END LOOP;
    END IF;
    RETURN OLD;
  END $$;
REVOKE ALL ON FUNCTION br_kb_freeze_departed_personal_spaces(), br_kb_unfreeze_returned_personal_spaces() FROM PUBLIC;

-- ---- Nobody reads a held document ------------------------------------------------------------------------------------
-- The read rules, word for word 142's plus "the document is not held"; the API and the database must answer alike. The
-- rules for old versions, vectors, links, mentions and the edit, organize and purge rights all ask one of the two.
CREATE OR REPLACE FUNCTION br_kb_can_read(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc AND s.frozen_at IS NULL
                  AND NOT s.awaiting_setup AND NOT d.held)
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
                  AND s.frozen_at IS NULL AND NOT s.awaiting_setup AND NOT d.held)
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

-- A held document is not there for OpenFGA: the sync then deletes every relation it had.
CREATE OR REPLACE FUNCTION br_authz_kb_doc(p_doc text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('space_id', d.space_id, 'level', d.data_level,
          'shares', coalesce((SELECT jsonb_agg(jsonb_build_object('subject', x.subject, 'subject_id', x.subject_id)
            ORDER BY x.subject, x.subject_id) FROM kb_doc_shares x WHERE x.tenant_id = d.tenant_id AND x.doc_id = d.id
              AND NOT EXISTS (SELECT FROM kb_spaces s WHERE s.tenant_id = d.tenant_id AND s.id = d.space_id
                AND s.awaiting_setup)), '[]'::jsonb))
        FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc AND NOT d.held $$;
REVOKE ALL ON FUNCTION br_kb_can_read(text, text), br_kb_user_can_read(text, text, text), br_authz_kb_doc(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_read(text, text) TO brain_ripple_app, brain_ripple_knowledge;
GRANT EXECUTE ON FUNCTION br_authz_kb_doc(text) TO brain_ripple_sync;

-- 158's, with three changes: a held original is not a document of the caller's space; an original that only its owner is
-- allowed to read is not shared at any level; and a held copy is out of use, so a new share never puts text into it,
-- forced or not. The answers are ones this function already had, and none of them says why.
CREATE OR REPLACE FUNCTION br_kb_share_to_company(p_tenant text, p_doc text, p_space text, p_level text,
    p_expected int DEFAULT NULL, p_force boolean DEFAULT false)
  RETURNS TABLE (copy_id text, copy_rev int, copy_level text, created boolean, changed boolean, copy_path text,
    copy_source text, original_path text, original_body text, conflict boolean, modified_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_user text := br_user();
    v_tier text;
    v_src record;
    v_dst record;
    v_channel text;
    v_level text;
    v_decl text := p_level;
    v_copy record;
    v_id text;
    v_name text;
    v_stem text;
    v_path text;
    v_n int := 1;
    v_shared_rev int;
  BEGIN
    IF v_user IS NULL OR br_tenant() IS NULL OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'not the caller''s workspace' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_level IS NULL OR p_level NOT IN ('public', 'internal', 'confidential', 'secret') THEN
      RAISE EXCEPTION 'unknown data level' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT t.tier INTO v_tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = v_user;
    IF coalesce(br_kb_tier_rank(v_tier), 0) < 1 THEN
      RAISE EXCEPTION 'this tier does not share to the company' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT s.channel_id INTO v_channel FROM kb_spaces s WHERE s.tenant_id = p_tenant AND s.id = p_space;
    IF v_channel IS NOT NULL THEN
      PERFORM FROM channels c WHERE c.tenant_id = p_tenant AND c.id = v_channel FOR SHARE OF c;
    END IF;
    PERFORM FROM kb_spaces s WHERE s.tenant_id = p_tenant AND s.id = p_space FOR SHARE OF s;
    -- (1) The caller's own document. Locked, so two shares of the same original line up.
    SELECT d.id, d.path, d.title, d.body, d.headings, d.rev INTO v_src
      FROM kb_docs d
      JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
      JOIN kb_sources so ON so.tenant_id = d.tenant_id AND so.id = d.source_id
     WHERE d.tenant_id = p_tenant AND d.id = p_doc
       AND s.kind = 'personal' AND s.owner_id = v_user AND so.canonical = 'postgres'
       AND d.trashed_at IS NULL AND NOT d.held
     FOR UPDATE OF d;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not a document of your personal space' USING ERRCODE = 'no_data_found';
    END IF;
    IF EXISTS (SELECT FROM kb_owner_allowances a WHERE a.tenant_id = p_tenant AND a.doc_id = p_doc) THEN
      RAISE EXCEPTION 'this document is not shared to the company' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- (2) Where to: the facts the copy is written with. Who may share here, and at what level, is (3)'s question.
    -- The space and its channel were locked in (0): a reclassification in another transaction is held until it
    -- commits, so a new copy is never made at the old floor or above a lowered channel level.
    SELECT s.id, s.source_id, s.folder, s.kind, s.channel_id, coalesce(s.classification, 'public') AS floor,
           so.imported_commit INTO v_dst
      FROM kb_spaces s
      JOIN kb_sources so ON so.tenant_id = s.tenant_id AND so.id = s.source_id
     WHERE s.tenant_id = p_tenant AND s.id = p_space;
    IF FOUND AND v_dst.channel_id IS DISTINCT FROM v_channel THEN
      RAISE EXCEPTION 'the space moved to another channel; try again' USING ERRCODE = 'serialization_failure';
    END IF;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not a company space you may add to' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- (3) The copy's level: at least the space's floor and the level the copy this original already has in this
    -- space. br_kb_can_share_to then says whether this person may share here at that level, the one rule the list
    -- uses too; it reads their tier, the space and the channel again, now that the locks are held. The copy row itself
    -- is locked (FOR UPDATE): another transaction that raises it (a space reclassification) is held until it commits,
    -- so a lower level is never written.
    v_level := CASE WHEN br_kb_tier_rank(br_kb_level_tier(p_level)) >= br_kb_tier_rank(br_kb_level_tier(v_dst.floor))
                    THEN p_level ELSE v_dst.floor END;
    SELECT d.id, d.rev, d.path, d.title, d.body, d.data_level, d.declared_level,
           d.archived OR d.trashed_at IS NOT NULL OR d.held AS out_of_use INTO v_copy FROM kb_docs d
     WHERE d.tenant_id = p_tenant AND d.origin_doc_id = p_doc AND d.space_id = p_space FOR UPDATE OF d;
    IF FOUND THEN
      IF v_copy.out_of_use THEN
        RAISE EXCEPTION 'the copy is archived or in the trash' USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF br_kb_tier_rank(br_kb_level_tier(v_copy.data_level)) > br_kb_tier_rank(br_kb_level_tier(v_level)) THEN
        v_level := v_copy.data_level;
      END IF;
      IF br_kb_tier_rank(br_kb_level_tier(v_copy.declared_level)) > br_kb_tier_rank(br_kb_level_tier(v_decl)) THEN
        v_decl := v_copy.declared_level;
      END IF;
    END IF;
    IF NOT br_kb_can_share_to(p_space, v_level) THEN
      RAISE EXCEPTION 'not a company space you may add to at this level' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- (4) A second share to the same space updates the copy it made before.
    IF FOUND THEN
      IF v_copy.title = v_src.title AND v_copy.body = v_src.body THEN
        IF v_level IS DISTINCT FROM v_copy.data_level OR v_decl IS DISTINCT FROM v_copy.declared_level THEN
          UPDATE kb_docs SET declared_level = v_decl, data_level = v_level, origin_revision_id = v_src.rev,
                 shared_by = v_user, shared_at = now(), updated_at = now()
           WHERE tenant_id = p_tenant AND id = v_copy.id;
          PERFORM br_authz_mark_pending(p_tenant, 'kb_doc', v_copy.id);
          RETURN QUERY SELECT v_copy.id, v_copy.rev, v_level, false, true, v_copy.path, v_dst.source_id,
            v_src.path, v_src.body, false, NULL::timestamptz;
          RETURN;
        END IF;
        UPDATE kb_docs SET origin_revision_id = v_src.rev WHERE tenant_id = p_tenant AND id = v_copy.id;
        RETURN QUERY SELECT v_copy.id, v_copy.rev, v_copy.data_level, false, false, v_copy.path, v_dst.source_id,
          v_src.path, v_src.body, false, NULL::timestamptz;
        RETURN;
      END IF;
      SELECT max(r.rev) INTO v_shared_rev FROM kb_revisions r
       WHERE r.tenant_id = p_tenant AND r.doc_id = v_copy.id AND r.origin = 'share';
      IF (p_expected IS NOT NULL AND p_expected <> v_copy.rev)
         OR (v_copy.rev IS DISTINCT FROM v_shared_rev AND NOT (coalesce(p_force, false) AND p_expected IS NOT NULL)) THEN
        RETURN QUERY SELECT v_copy.id, v_copy.rev, v_copy.data_level, false, false, v_copy.path, v_dst.source_id,
          v_src.path, v_src.body, true, (SELECT r.authored_at FROM kb_revisions r
            WHERE r.tenant_id = p_tenant AND r.doc_id = v_copy.id AND r.rev = v_copy.rev);
        RETURN;
      END IF;
      UPDATE kb_docs SET title = v_src.title, body = v_src.body, headings = v_src.headings, declared_level = v_decl,
             data_level = v_level, rev = v_copy.rev + 1, origin_revision_id = v_src.rev, shared_by = v_user,
             shared_at = now(), updated_at = now()
       WHERE tenant_id = p_tenant AND id = v_copy.id;
      INSERT INTO kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
        SELECT p_tenant, d.id, d.rev, d.path, d.title, d.body, 'share', v_user, now()
          FROM kb_docs d WHERE d.tenant_id = p_tenant AND d.id = v_copy.id;
      DELETE FROM kb_chunks WHERE tenant_id = p_tenant AND doc_id = v_copy.id;
      PERFORM br_authz_mark_pending(p_tenant, 'kb_doc', v_copy.id);
      RETURN QUERY SELECT v_copy.id, v_copy.rev + 1, v_level, false, true, v_copy.path, v_dst.source_id,
        v_src.path, v_src.body, false, NULL::timestamptz;
      RETURN;
    END IF;
    -- A new copy in the space's folder, under the original's file name; a taken name gets ' (2)', ' (3)', ...
    v_name := substr(v_src.path, length(v_src.path) - strpos(reverse(v_src.path), '/') + 2);
    IF strpos(v_src.path, '/') = 0 THEN v_name := v_src.path; END IF;
    v_stem := regexp_replace(v_name, '\.md$', '', 'i');
    LOOP
      v_path := CASE WHEN v_dst.folder = '' THEN '' ELSE v_dst.folder || '/' END
                || CASE WHEN v_n = 1 THEN v_name ELSE v_stem || ' (' || v_n || ').md' END;
      EXIT WHEN NOT EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = p_tenant AND d.source_id = v_dst.source_id
                              AND d.path = v_path);
      v_n := v_n + 1;
      IF v_n > 100 THEN
        RAISE EXCEPTION 'too many documents with this name' USING ERRCODE = 'unique_violation';
      END IF;
    END LOOP;
    v_id := 'kbd_' || replace(gen_random_uuid()::text, '-', '');
    INSERT INTO kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, archived,
        headings, share, commit, rev, origin_doc_id, origin_revision_id, shared_by, shared_at)
      VALUES (v_id, p_tenant, v_dst.source_id, p_space, v_path, v_src.title, v_src.body, p_level, v_level, false,
        v_src.headings, '[]'::jsonb, v_dst.imported_commit, 1, p_doc, v_src.rev, v_user, now());
    INSERT INTO kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
      VALUES (p_tenant, v_id, 1, v_path, v_src.title, v_src.body, 'share', v_user, now());
    IF v_dst.folder <> '' THEN
      INSERT INTO kb_folders (id, tenant_id, source_id, space_id, path)
        VALUES ('kbf_' || substr(md5(p_tenant || '/' || v_dst.source_id || '/' || v_dst.folder), 1, 24), p_tenant,
          v_dst.source_id, p_space, v_dst.folder)
        ON CONFLICT DO NOTHING;
    END IF;
    PERFORM br_authz_mark_pending(p_tenant, 'kb_doc', v_id);
    RETURN QUERY SELECT v_id, 1, v_level, true, true, v_path, v_dst.source_id, v_src.path, v_src.body, false, NULL::timestamptz;
  END $$;
REVOKE ALL ON FUNCTION br_kb_share_to_company(text, text, text, text, int, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_share_to_company(text, text, text, text, int, boolean) TO brain_ripple_app;

-- 115's, without the held documents; how many there are is told beside it, and nothing else about them.
CREATE OR REPLACE FUNCTION br_departed_export(p_tenant text)
  RETURNS TABLE (path text, title text, body text, frontmatter jsonb, updated_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NULL OR NOT EXISTS (
        SELECT FROM member_departures d
          WHERE d.tenant_id = p_tenant AND d.user_id = br_user()
            AND d.left_at > now() - br_kb_personal_space_export_grace()
            AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = d.tenant_id AND m."userId" = d.user_id)) THEN
      RAISE EXCEPTION 'departed export: not within an export grace' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT doc.path, doc.title, doc.body,
          jsonb_build_object('title', doc.title, 'classification', doc.declared_level), doc.updated_at
        FROM kb_docs doc JOIN kb_spaces s ON s.tenant_id = doc.tenant_id AND s.id = doc.space_id
        WHERE doc.tenant_id = p_tenant AND s.kind = 'personal' AND s.owner_id = br_user()
          AND NOT doc.held
        ORDER BY doc.path
        LIMIT 5000;
  END $$;
REVOKE ALL ON FUNCTION br_departed_export(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_departed_export(text) TO brain_ripple_app;

CREATE FUNCTION br_departed_export_held(p_tenant text) RETURNS int
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NULL OR NOT EXISTS (
        SELECT FROM member_departures d
          WHERE d.tenant_id = p_tenant AND d.user_id = br_user()
            AND d.left_at > now() - br_kb_personal_space_export_grace()
            AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = d.tenant_id AND m."userId" = d.user_id)) THEN
      RAISE EXCEPTION 'departed export: not within an export grace' USING ERRCODE = '42501';
    END IF;
    RETURN (SELECT count(*)::int FROM kb_docs doc JOIN kb_spaces s ON s.tenant_id = doc.tenant_id AND s.id = doc.space_id
        WHERE doc.tenant_id = p_tenant AND s.kind = 'personal' AND s.owner_id = br_user() AND doc.held);
  END $$;
REVOKE ALL ON FUNCTION br_departed_export_held(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_departed_export_held(text) TO brain_ripple_app;

-- ---- Who is told what ------------------------------------------------------------------------------------------------
-- The core tier: how many documents each folder holds back. For a personal folder also their levels, so the owner's
-- tier can be judged; never a path or a title. Folders still to be set up and frozen ones are not listed.
CREATE FUNCTION br_kb_held_counts() RETURNS TABLE (source_id text, folder text, personal boolean, data_level text, doc_count int)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT s.source_id, s.folder, s.kind = 'personal', CASE WHEN s.kind = 'personal' THEN d.data_level END, count(*)::int
      FROM kb_docs d JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
      WHERE d.tenant_id = br_tenant() AND d.held AND d.trashed_at IS NULL AND br_kb_is_core(br_user())
        AND s.frozen_at IS NULL AND NOT s.awaiting_setup
      GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 4 $$;

-- The paths, only in folders the caller reads anyway: without the mark they would read these documents.
CREATE FUNCTION br_kb_held_paths() RETURNS TABLE (source_id text, folder text, path text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT s.source_id, s.folder, d.path
      FROM kb_docs d JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
      WHERE d.tenant_id = br_tenant() AND d.held AND d.trashed_at IS NULL AND br_kb_is_core(br_user())
        AND s.kind <> 'personal' AND br_kb_can_see_space(s.tenant_id, s.id)
      ORDER BY 1, 3 $$;

-- The owner of a personal space: how many of their documents, by level. Not which ones.
CREATE FUNCTION br_kb_own_held() RETURNS TABLE (data_level text, doc_count int)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT d.data_level, count(*)::int
      FROM kb_docs d JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
      WHERE d.tenant_id = br_tenant() AND d.held AND d.trashed_at IS NULL AND s.kind = 'personal'
        AND s.owner_id = br_user() AND s.frozen_at IS NULL AND NOT s.awaiting_setup
        AND EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = d.tenant_id AND t.user_id = br_user())
      GROUP BY 1 ORDER BY 1 $$;

-- What this transaction has just held, for its audit rows: ids and levels only.
CREATE FUNCTION br_kb_newly_held() RETURNS TABLE (doc_id text, space_id text, data_level text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT d.id, d.space_id, d.data_level FROM kb_docs d
      WHERE d.tenant_id = br_tenant() AND d.held AND d.held_since = now() ORDER BY d.id $$;

-- What this transaction has just ended, once: it is deleted here as it is told.
CREATE FUNCTION br_kb_newly_ended_allowances() RETURNS TABLE (space_id text, reason text, doc_count int)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH told AS (DELETE FROM kb_owner_allowance_ends e
      WHERE e.tenant_id = br_tenant() AND e.ended_xid = pg_current_xact_id() RETURNING e.space_id, e.reason, e.doc_count)
    SELECT t.space_id, t.reason, sum(t.doc_count)::int FROM told t GROUP BY 1, 2 ORDER BY 1, 2 $$;
REVOKE ALL ON FUNCTION br_kb_held_counts(), br_kb_held_paths(), br_kb_own_held(), br_kb_newly_held(),
  br_kb_newly_ended_allowances() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_held_counts(), br_kb_held_paths(), br_kb_own_held(), br_kb_newly_held(),
  br_kb_newly_ended_allowances() TO brain_ripple_app;

