-- Before a waiting folder is set up, a core member sees who would read what, and confirms every item that opens it wider
-- than its source did. The answer is kept here as a preview; the folder's first setting is only saved in the transaction
-- that applies one. The app role may only read its own previews: every write is one of the functions below, which take
-- the workspace and the person from br_tenant() and br_user() and never from the caller.

-- ---- Who the source lets in ----------------------------------------------------------------------------------------
-- One sharing list of the source. An account and a group are kept only as a keyed hash of their email (the key is the
-- API's, never the database's). entries: {type: 'user', email_hmac, role}, {type: 'domain', domain},
-- {type: 'group', email_hmac}, {type: 'anyone'}.
CREATE TABLE kb_source_acls (
  tenant_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^kba_[0-9a-f]{32}$'),
  source_id text NOT NULL,
  -- false: the source gave only a part of the list, so it says nothing about who is left out.
  complete boolean NOT NULL,
  entries jsonb NOT NULL CHECK (jsonb_typeof(entries) = 'array'),
  acl_hash text NOT NULL CHECK (acl_hash ~ '^[0-9a-f]{64}$'),
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX kb_source_acls_source ON kb_source_acls (tenant_id, source_id);

CREATE TABLE kb_doc_source_acls (
  tenant_id text NOT NULL,
  doc_id text NOT NULL,
  acl_id text NOT NULL,
  PRIMARY KEY (tenant_id, doc_id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES kb_docs (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, acl_id) REFERENCES kb_source_acls (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX kb_doc_source_acls_acl ON kb_doc_source_acls (tenant_id, acl_id);

-- A list goes with the last document that used it, in the transaction that deletes the document.
CREATE FUNCTION br_kb_source_acls_unused() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    DELETE FROM kb_source_acls a USING (SELECT DISTINCT g.tenant_id, g.acl_id FROM gone g) used
      WHERE a.tenant_id = used.tenant_id AND a.id = used.acl_id
        AND NOT EXISTS (SELECT FROM kb_doc_source_acls d WHERE d.tenant_id = a.tenant_id AND d.acl_id = a.id);
    RETURN NULL;
  END $$;
CREATE TRIGGER kb_doc_source_acls_last AFTER DELETE ON kb_doc_source_acls
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION br_kb_source_acls_unused();

ALTER TABLE kb_source_acls ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_source_acls FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_doc_source_acls ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_doc_source_acls FORCE ROW LEVEL SECURITY;
REVOKE ALL ON kb_source_acls, kb_doc_source_acls FROM PUBLIC;
-- Only the sync writes and reads them, and a list is replaced, never changed. No grant to the app role: an
-- administrator could otherwise add a list that says everybody could see a folder before.
GRANT SELECT, INSERT, DELETE ON kb_source_acls, kb_doc_source_acls TO brain_ripple_knowledge;
CREATE POLICY kb_write ON kb_source_acls FOR ALL TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND br_kb_writer()) WITH CHECK (tenant_id = br_tenant() AND br_kb_writer());
CREATE POLICY kb_write ON kb_doc_source_acls FOR ALL TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND br_kb_writer()) WITH CHECK (tenant_id = br_tenant() AND br_kb_writer());

-- ---- Names that look sensitive -------------------------------------------------------------------------------------
-- The same words for every workspace. No role has a grant, so only a migration changes them, and nobody can ask about
-- the names of a locked folder with words of their own.
CREATE TABLE kb_sensitive_name_words (
  word text PRIMARY KEY CHECK (length(word) BETWEEN 1 AND 40)
);
INSERT INTO kb_sensitive_name_words (word)
  VALUES ('薪資'), ('人事'), ('合約'), ('財報'), ('報價'), ('身分證'), ('存摺');
ALTER TABLE kb_sensitive_name_words ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON kb_sensitive_name_words FROM PUBLIC;

-- ---- Previews ------------------------------------------------------------------------------------------------------
-- folders holds the folder names and the settings asked for. No name of a person, no number of readers or documents.
CREATE TABLE kb_import_previews (
  tenant_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^kip_[0-9a-f]{32}$'),
  source_id text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  version text NOT NULL CHECK (version ~ '^[0-9a-f]{64}$'),
  folders jsonb NOT NULL CHECK (jsonb_typeof(folders) = 'array'),
  required_items text[] NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'void', 'expired')),
  void_reason text CHECK (void_reason IN ('stale', 'tier_changed')),
  decided_at timestamptz,
  -- The transaction that applied it: the first setting of its folders is only saved in that one.
  decided_xid xid8,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources (tenant_id, id) ON DELETE CASCADE,
  CHECK ((status = 'open') = (decided_at IS NULL)),
  CHECK ((status = 'applied') = (decided_xid IS NOT NULL)),
  CHECK ((status = 'void') = (void_reason IS NOT NULL))
);
CREATE INDEX kb_import_previews_closing ON kb_import_previews (coalesce(decided_at, expires_at));

ALTER TABLE kb_import_previews ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_import_previews FORCE ROW LEVEL SECURITY;
REVOKE ALL ON kb_import_previews FROM PUBLIC;
GRANT SELECT ON kb_import_previews TO brain_ripple_app;
CREATE POLICY kb_import_previews_read ON kb_import_previews FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND created_by = br_user() AND br_is_admin());

-- ---- What a preview is made of -------------------------------------------------------------------------------------
-- The documents of one waiting folder in groups that everybody reads or nobody does, with numbers only. Never a title, a
-- path, a file name or an id of a document. Archived and trashed ones count, as they do when the folder is set up.
CREATE FUNCTION br_kb_setup_preview_docs(p_source text, p_folder text)
  RETURNS TABLE (declared_level text, shares jsonb, acl_id text, doc_count bigint, sensitive_count bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT g.declared_level, g.shares, g.acl_id, count(*), count(*) FILTER (WHERE g.sensitive)
      FROM (SELECT d.declared_level,
          coalesce((SELECT jsonb_agg(jsonb_build_object('subject', x.subject, 'subject_id', x.subject_id)
            ORDER BY x.subject, x.subject_id) FROM kb_doc_shares x
            WHERE x.tenant_id = d.tenant_id AND x.doc_id = d.id), '[]'::jsonb) AS shares,
          (SELECT a.acl_id FROM kb_doc_source_acls a WHERE a.tenant_id = d.tenant_id AND a.doc_id = d.id) AS acl_id,
          EXISTS (SELECT FROM kb_sensitive_name_words w WHERE position(lower(w.word) IN lower(
            CASE WHEN starts_with(d.path, s.folder || '/') THEN substr(d.path, length(s.folder) + 2) ELSE d.path END)) > 0)
            AS sensitive
        FROM kb_spaces s JOIN kb_docs d ON d.tenant_id = s.tenant_id AND d.space_id = s.id
        WHERE s.tenant_id = br_tenant() AND s.source_id = p_source AND s.folder = p_folder AND s.awaiting_setup
          AND br_kb_is_core(br_user())) g
      GROUP BY g.declared_level, g.shares, g.acl_id
      ORDER BY g.declared_level, g.shares, g.acl_id $$;

-- The sharing lists of one waiting folder's documents: keyed hashes, domains and numbers. folder_groups counts each group
-- of the folder once; owner_only: nobody but the account that owns it.
CREATE FUNCTION br_kb_setup_preview_acls(p_source text, p_folder text)
  RETURNS TABLE (acl_id text, complete boolean, acl_hash text, users text[], domains text[], group_count bigint,
    link_anyone boolean, owner_only boolean, folder_groups bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH lists AS (
      SELECT a.id, a.complete, a.acl_hash, a.entries FROM kb_source_acls a
        WHERE a.tenant_id = br_tenant() AND br_kb_is_core(br_user()) AND a.id IN (
          SELECT l.acl_id FROM kb_spaces s JOIN kb_docs d ON d.tenant_id = s.tenant_id AND d.space_id = s.id
            JOIN kb_doc_source_acls l ON l.tenant_id = d.tenant_id AND l.doc_id = d.id
            WHERE s.tenant_id = br_tenant() AND s.source_id = p_source AND s.folder = p_folder AND s.awaiting_setup)),
      entries AS (SELECT l.id, e.value AS entry FROM lists l CROSS JOIN LATERAL jsonb_array_elements(l.entries) e)
    SELECT l.id, l.complete, l.acl_hash,
        ARRAY(SELECT DISTINCT e.entry->>'email_hmac' FROM entries e WHERE e.id = l.id AND e.entry->>'type' = 'user' ORDER BY 1),
        ARRAY(SELECT DISTINCT e.entry->>'domain' FROM entries e WHERE e.id = l.id AND e.entry->>'type' = 'domain' ORDER BY 1),
        (SELECT count(DISTINCT e.entry->>'email_hmac') FROM entries e WHERE e.id = l.id AND e.entry->>'type' = 'group'),
        EXISTS (SELECT FROM entries e WHERE e.id = l.id AND e.entry->>'type' = 'anyone'),
        (SELECT count(*) = 1 AND bool_and(e.entry->>'type' = 'user' AND e.entry->>'role' = 'owner') FROM entries e WHERE e.id = l.id),
        (SELECT count(DISTINCT e.entry->>'email_hmac') FROM entries e WHERE e.entry->>'type' = 'group')
      FROM lists l ORDER BY l.id $$;

-- Who is in the channels, units and groups that one waiting folder's shares and its new setting name, as one hash: whether
-- it changed, never who. A channel's level and visibility count too, they decide whether the caller may see its members.
CREATE FUNCTION br_kb_setup_preview_people(p_source text, p_folder text, p_channel text, p_unit text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH shared AS (
      SELECT DISTINCT x.subject, x.subject_id FROM kb_spaces s
        JOIN kb_docs d ON d.tenant_id = s.tenant_id AND d.space_id = s.id
        JOIN kb_doc_shares x ON x.tenant_id = d.tenant_id AND x.doc_id = d.id
        WHERE s.tenant_id = br_tenant() AND s.source_id = p_source AND s.folder = p_folder AND s.awaiting_setup
      UNION SELECT 'channel', p_channel WHERE p_channel IS NOT NULL),
    lines AS (
      SELECT jsonb_build_array('channel', c.id, c.visibility, c.data_level, c.archived)::text AS line
        FROM shared u JOIN channels c ON c.tenant_id = br_tenant() AND c.id = u.subject_id WHERE u.subject = 'channel'
      UNION ALL
      SELECT jsonb_build_array('channel_member', m.channel_id, m.user_id)::text
        FROM shared u JOIN channel_members m ON m.tenant_id = br_tenant() AND m.channel_id = u.subject_id WHERE u.subject = 'channel'
      UNION ALL
      SELECT jsonb_build_array('group_member', m.group_id, m.user_id)::text
        FROM shared u JOIN group_members m ON m.tenant_id = br_tenant() AND m.group_id = u.subject_id WHERE u.subject = 'group'
      UNION ALL
      SELECT jsonb_build_array('unit_member', m.unit_id, m.member_kind, m.member_id)::text
        FROM org_unit_members m WHERE m.tenant_id = br_tenant() AND m.unit_id = p_unit)
    SELECT encode(sha256(convert_to(coalesce(string_agg(l.line, E'\n' ORDER BY l.line), ''), 'UTF8')), 'hex')
      FROM lines l HAVING br_kb_is_core(br_user()) $$;

-- The state of every permission relation of the workspace: the version of each row, which every change of a relation
-- raises in its own transaction. pending: a change has not reached the permission service yet. synced_version is no part
-- of the fingerprint, so a sync that only finishes changes nothing. p_lock is for applying: a change that raised a
-- version and has not committed is waited for, and then seen.
CREATE FUNCTION br_kb_preview_authz_mark(p_lock boolean) RETURNS TABLE (fingerprint text, pending boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_kb_is_core(br_user()) THEN
      RAISE EXCEPTION 'import preview: core tier only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_lock THEN
      PERFORM FROM authz_sync s WHERE s.tenant_id = br_tenant() ORDER BY s.object_type, s.object_id FOR SHARE;
    END IF;
    RETURN QUERY SELECT encode(sha256(convert_to(coalesce(string_agg(
          jsonb_build_array(s.object_type, s.object_id, s.version)::text, E'\n' ORDER BY s.object_type, s.object_id), ''),
          'UTF8')), 'hex'),
        coalesce(bool_or(s.version <> s.synced_version), false)
      FROM authz_sync s WHERE s.tenant_id = br_tenant();
  END $$;

-- ---- Making, applying and closing a preview ------------------------------------------------------------------------
CREATE FUNCTION br_kb_create_import_preview(p_id text, p_source text, p_version text, p_folders jsonb, p_required text[])
  RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_expires timestamptz;
  BEGIN
    IF NOT br_kb_is_core(br_user()) THEN
      RAISE EXCEPTION 'import preview: core tier only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    INSERT INTO kb_import_previews (tenant_id, id, source_id, created_by, version, folders, required_items)
      VALUES (br_tenant(), p_id, p_source, br_user(), p_version, p_folders, p_required)
      RETURNING expires_at INTO v_expires;
    RETURN v_expires;
  END $$;

-- The caller's own preview, locked until the transaction ends. No row: not theirs, or it does not exist.
CREATE FUNCTION br_kb_lock_import_preview(p_source text, p_id text)
  RETURNS TABLE (status text, void_reason text, past_expiry boolean, version text, folders jsonb, required_items text[],
    expires_at timestamptz)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p.status, p.void_reason, p.expires_at <= now(), p.version, p.folders, p.required_items, p.expires_at
        FROM kb_import_previews p
        WHERE p.tenant_id = br_tenant() AND p.source_id = p_source AND p.id = p_id AND p.created_by = br_user()
        FOR UPDATE $$;

-- Then the rows the preview is about, always in this order: its folders by name, the channels and the units that its
-- settings name, plus the channels its documents are shared with. This holds back changes that lock one of those rows,
-- such as deleting a channel or removing the last lead of a project. It does not hold back adding a member; the caller
-- reads the members again after this and compares.
CREATE FUNCTION br_kb_lock_preview_places(p_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_source text; v_folders jsonb;
  BEGIN
    SELECT p.source_id, p.folders INTO v_source, v_folders FROM kb_import_previews p
      WHERE p.tenant_id = br_tenant() AND p.id = p_id AND p.created_by = br_user() AND br_kb_is_core(br_user());
    IF v_source IS NULL THEN RETURN; END IF;
    PERFORM FROM kb_spaces s WHERE s.tenant_id = br_tenant() AND s.source_id = v_source
        AND s.folder IN (SELECT f.value->>'folder' FROM jsonb_array_elements(v_folders) f)
      ORDER BY s.folder FOR UPDATE;
    PERFORM FROM channels c WHERE c.tenant_id = br_tenant() AND c.id IN (
        SELECT f.value->'setting'->>'channel_id' FROM jsonb_array_elements(v_folders) f
        UNION
        SELECT x.subject_id FROM kb_spaces s JOIN kb_docs d ON d.tenant_id = s.tenant_id AND d.space_id = s.id
          JOIN kb_doc_shares x ON x.tenant_id = d.tenant_id AND x.doc_id = d.id AND x.subject = 'channel'
          WHERE s.tenant_id = br_tenant() AND s.source_id = v_source
            AND s.folder IN (SELECT f.value->>'folder' FROM jsonb_array_elements(v_folders) f))
      ORDER BY c.id FOR SHARE;
    PERFORM FROM org_units u WHERE u.tenant_id = br_tenant()
        AND u.id IN (SELECT f.value->'setting'->>'unit_id' FROM jsonb_array_elements(v_folders) f)
      ORDER BY u.id FOR SHARE;
  END $$;

-- Marks the caller's own open preview as applied by this transaction. The last question asked before the folders are
-- saved; false when it is not open any more, is past its time, or the confirmed items are not exactly the ones it needs.
CREATE FUNCTION br_kb_apply_import_preview(p_id text, p_version text, p_confirmed text[]) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE kb_import_previews p SET status = 'applied', decided_at = now(), decided_xid = pg_current_xact_id()
      WHERE p.tenant_id = br_tenant() AND p.id = p_id AND p.created_by = br_user() AND br_kb_is_core(br_user())
        AND p.status = 'open' AND p.expires_at > now() AND p.version = p_version
        AND p.required_items @> p_confirmed AND p_confirmed @> p.required_items;
    RETURN FOUND;
  END $$;

-- Closes the caller's own open preview without applying it. Not only for the core tier: somebody who was moved down
-- after making it still closes it. True when this call closed it.
CREATE FUNCTION br_kb_close_import_preview(p_id text, p_reason text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE kb_import_previews p SET status = CASE WHEN p_reason = 'expired' THEN 'expired' ELSE 'void' END,
        void_reason = nullif(p_reason, 'expired'), decided_at = now()
      WHERE p.tenant_id = br_tenant() AND p.id = p_id AND p.created_by = br_user() AND p.status = 'open';
    RETURN FOUND;
  END $$;

-- Whoever leaves the workspace leaves no preview to apply: if they come back they make a new one.
CREATE FUNCTION br_kb_import_previews_member_left() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE kb_import_previews p SET status = 'void', void_reason = 'tier_changed', decided_at = now()
      WHERE p.tenant_id = OLD."organizationId" AND p.created_by = OLD."userId" AND p.status = 'open';
    RETURN OLD;
  END $$;
CREATE TRIGGER kb_import_previews_member_left AFTER DELETE ON "member"
  FOR EACH ROW EXECUTE FUNCTION br_kb_import_previews_member_left();

-- Closed for 7 days, or never closed and past its time for 7 days: deleted. The audit stays.
CREATE FUNCTION br_kb_import_preview_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT p.tenant_id FROM kb_import_previews p
        WHERE coalesce(p.decided_at, p.expires_at) <= now() - interval '7 days' $$;
CREATE FUNCTION br_kb_delete_closed_import_previews() RETURNS bigint
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ WITH deleted AS (
          DELETE FROM kb_import_previews p WHERE p.tenant_id = br_tenant()
            AND coalesce(p.decided_at, p.expires_at) <= now() - interval '7 days' RETURNING 1)
        SELECT count(*) FROM deleted $$;

-- ---- No first setting without a preview ----------------------------------------------------------------------------
-- For every writer, whatever its role. A folder starts waiting, and stops waiting only in the transaction in which the
-- same person applied a preview that holds it.
CREATE FUNCTION br_kb_spaces_first_setup_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NOT NEW.awaiting_setup THEN
        RAISE EXCEPTION 'a knowledge folder starts waiting for its first setting' USING ERRCODE = 'insufficient_privilege';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.awaiting_setup AND NOT NEW.awaiting_setup AND (
        (NEW.tenant_id, NEW.source_id, NEW.folder) IS DISTINCT FROM (OLD.tenant_id, OLD.source_id, OLD.folder)
        OR NOT EXISTS (SELECT FROM kb_import_previews p
          WHERE p.tenant_id = OLD.tenant_id AND p.source_id = OLD.source_id AND p.status = 'applied'
            AND p.created_by = br_user()
            AND p.decided_xid = pg_current_xact_id()
            AND EXISTS (SELECT FROM jsonb_array_elements(p.folders) f WHERE f.value->>'folder' = OLD.folder))) THEN
      RAISE EXCEPTION 'a first setting needs a preview applied by the same person in the same transaction'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER kb_spaces_first_setup_guard BEFORE INSERT OR UPDATE ON kb_spaces
  FOR EACH ROW EXECUTE FUNCTION br_kb_spaces_first_setup_guard();

REVOKE ALL ON FUNCTION br_kb_source_acls_unused(), br_kb_setup_preview_docs(text, text),
  br_kb_setup_preview_acls(text, text), br_kb_setup_preview_people(text, text, text, text),
  br_kb_preview_authz_mark(boolean), br_kb_create_import_preview(text, text, text, jsonb, text[]),
  br_kb_lock_import_preview(text, text), br_kb_lock_preview_places(text),
  br_kb_apply_import_preview(text, text, text[]), br_kb_close_import_preview(text, text),
  br_kb_import_previews_member_left(), br_kb_import_preview_tenants(), br_kb_delete_closed_import_previews(),
  br_kb_spaces_first_setup_guard()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_setup_preview_docs(text, text), br_kb_setup_preview_acls(text, text),
  br_kb_setup_preview_people(text, text, text, text), br_kb_preview_authz_mark(boolean),
  br_kb_create_import_preview(text, text, text, jsonb, text[]), br_kb_lock_import_preview(text, text),
  br_kb_lock_preview_places(text), br_kb_apply_import_preview(text, text, text[]),
  br_kb_close_import_preview(text, text), br_kb_delete_closed_import_previews()
  TO brain_ripple_app;
GRANT EXECUTE ON FUNCTION br_kb_import_preview_tenants() TO brain_ripple_sync;

