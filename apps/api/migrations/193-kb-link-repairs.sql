-- Links between documents are worked out again after their text changes. A document that keeps failing is counted here,
-- and one that a rename or a move had to pass over is listed here until its text is right. Neither table holds a title,
-- a path, a text or a message of an error: only ids, versions, counts, codes and the hash of an old file name. No role may
-- write them: every write is one of the functions below, and those read the versions, the renames and the failed documents
-- from the database.
-- Order of locks, for every caller: the source, the documents by id, kb_link_attempts, kb_link_repairs.

-- ---- Failures in a row ---------------------------------------------------------------------------------------------
-- One row per document and kind of work, for the version it was tried with. A row of another version than kb_docs.rev
-- counts as none. mark: 'batch' and 'single' were started and are not finished; 'alone' waits to be tried by itself,
-- because the work stopped in the middle of a batch with it. The documents of a source that wait alone go before its
-- next batch, so a document that stops the process does not take the others with it twice.
CREATE TABLE kb_link_attempts (
  tenant_id text NOT NULL,
  doc_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('link', 'index')),
  rev integer NOT NULL CHECK (rev >= 1),
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 3),
  mark text CHECK (mark IN ('batch', 'single', 'alone')),
  error_code text CHECK (error_code IN ('interrupted', 'timeout', 'parse_failed', 'write_failed')),
  next_try_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, doc_id, kind),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES kb_docs (tenant_id, id) ON DELETE CASCADE,
  CHECK ((failures = 0) = (error_code IS NULL)),
  CHECK ((failures IN (1, 2)) = (next_try_at IS NOT NULL))
);

-- ---- Documents passed over -----------------------------------------------------------------------------------------
-- One row per document and rename of a target, so the name its text still has stays known through several renames.
-- target_rev_before is empty when the version with the old name cannot be read, and so is old_name_hash
-- (br_kb_link_name_hash). The hash finds the link of the old name among the links of the document after the target and its
-- versions are gone; it is neither changed nor emptied then, and goes with the row. target_id has no foreign key: the
-- text still names a target that is gone. created_at also tells the rows of one document apart that a person has seen
-- from those that came later, so it is in whole milliseconds, which a caller gives back unchanged, and grows with every row.
CREATE TABLE kb_link_repairs (
  tenant_id text NOT NULL,
  source_id text NOT NULL,
  doc_id text NOT NULL,
  target_id text NOT NULL,
  target_rev_before integer,
  old_name_hash text CHECK (old_name_hash ~ '^[0-9a-f]{64}$'),
  target_rev_after integer NOT NULL,
  status text NOT NULL CHECK (status IN ('retryable', 'name_reused', 'target_gone', 'unconfirmed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, doc_id, target_id, target_rev_after),
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, doc_id) REFERENCES kb_docs (tenant_id, id) ON DELETE CASCADE,
  CHECK ((target_rev_before IS NULL) = (old_name_hash IS NULL))
);
CREATE INDEX kb_link_repairs_source ON kb_link_repairs (tenant_id, source_id);
CREATE INDEX kb_link_repairs_target ON kb_link_repairs (tenant_id, target_id);

-- ---- Who reads the rows --------------------------------------------------------------------------------------------
-- The documents of a folder shared with the whole company are repaired by the core; everywhere else br_kb_can_manage
-- says it all, and in a personal space that is its owner and nobody else.
CREATE FUNCTION br_kb_link_place(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN EXISTS (SELECT FROM kb_docs d JOIN kb_spaces sp ON sp.tenant_id = d.tenant_id AND sp.id = d.space_id
      WHERE d.tenant_id = p_tenant AND d.id = p_doc AND p_tenant = br_tenant()
        AND (sp.kind <> 'tenant' OR br_kb_is_core(br_user())));
  END $$;
REVOKE ALL ON FUNCTION br_kb_link_place(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_link_place(text, text) TO brain_ripple_app, brain_ripple_knowledge;
GRANT EXECUTE ON FUNCTION br_kb_can_manage(text, text) TO brain_ripple_knowledge;

ALTER TABLE kb_link_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_link_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_link_repairs ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_link_repairs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON kb_link_attempts, kb_link_repairs FROM PUBLIC;
-- The target is not granted, nor the status and the times, which would tell a deleted one from one that this person may
-- not read: br_kb_link_details decides about them. Nor is the hash, with which a name could be guessed; no function gives
-- it out. The failures say nothing about any target.
GRANT SELECT (tenant_id, doc_id, kind, rev, failures, error_code, next_try_at, updated_at) ON kb_link_attempts
  TO brain_ripple_app, brain_ripple_knowledge;
GRANT SELECT (tenant_id, source_id, doc_id) ON kb_link_repairs
  TO brain_ripple_app, brain_ripple_knowledge;
-- The policies of kb_docs show a manager what is in the trash, so each of these leaves it out itself.
CREATE POLICY kb_read_app ON kb_link_attempts FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_kb_can_manage(tenant_id, doc_id) AND br_kb_link_place(tenant_id, doc_id)
    AND EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = kb_link_attempts.tenant_id AND d.id = kb_link_attempts.doc_id
      AND d.trashed_at IS NULL));
CREATE POLICY kb_read_app ON kb_link_repairs FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_kb_can_manage(tenant_id, doc_id) AND br_kb_link_place(tenant_id, doc_id)
    AND EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = kb_link_repairs.tenant_id AND d.id = kb_link_repairs.doc_id
      AND d.trashed_at IS NULL));
CREATE POLICY kb_read ON kb_link_attempts FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND (br_kb_writer()
      OR (br_kb_can_manage(tenant_id, doc_id) AND br_kb_link_place(tenant_id, doc_id)))
    AND EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = kb_link_attempts.tenant_id AND d.id = kb_link_attempts.doc_id
      AND d.trashed_at IS NULL));
CREATE POLICY kb_read ON kb_link_repairs FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND (br_kb_writer()
      OR (br_kb_can_manage(tenant_id, doc_id) AND br_kb_link_place(tenant_id, doc_id)))
    AND EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = kb_link_repairs.tenant_id AND d.id = kb_link_repairs.doc_id
      AND d.trashed_at IS NULL));

-- ---- One runner ----------------------------------------------------------------------------------------------------
-- The background work has one runner in the whole database: the connection that holds this advisory lock. A process
-- that ends loses its connection and with it the lock, so whoever gets it next knows that every mark was left behind.
-- The lock is made of two numbers, and no other lock of the API has 193 as the first one.
CREATE FUNCTION br_kb_link_runner() RETURNS boolean LANGUAGE sql VOLATILE
  AS $$ SELECT EXISTS (SELECT FROM pg_locks l WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.granted
    AND l.database = (SELECT b.oid FROM pg_database b WHERE b.datname = current_database())
    AND l.classid = 193 AND l.objid = 1 AND l.objsubid = 2) $$;

-- False when another connection is the runner. Asking again keeps one lock, so one release gives it back.
CREATE FUNCTION br_kb_link_runner_take() RETURNS boolean LANGUAGE plpgsql VOLATILE
  AS $$ BEGIN
    IF NOT br_kb_writer() THEN
      RAISE EXCEPTION 'link runner: the sync writer only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN br_kb_link_runner() OR pg_try_advisory_lock(193, 1);
  END $$;

CREATE FUNCTION br_kb_link_runner_release() RETURNS void LANGUAGE plpgsql VOLATILE
  AS $$ BEGIN
    IF br_kb_link_runner() THEN
      PERFORM pg_advisory_unlock(193, 1);
    END IF;
  END $$;

CREATE FUNCTION br_kb_link_runner_check() RETURNS void LANGUAGE plpgsql VOLATILE
  AS $$ BEGIN
    IF NOT br_kb_writer() THEN
      RAISE EXCEPTION 'link runner: the sync writer only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT br_kb_link_runner() THEN
      RAISE EXCEPTION 'link runner: another connection may be at work'
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END $$;

-- ---- Locks and names -----------------------------------------------------------------------------------------------
-- The lock on a source that every write here holds first. It waits for another one and for a change of the source, not
-- for a new document in it.
CREATE FUNCTION br_kb_link_lock_source(p_tenant text, p_source text) RETURNS boolean LANGUAGE plpgsql VOLATILE
  AS $$ BEGIN
    PERFORM FROM kb_sources s WHERE s.tenant_id = p_tenant AND s.id = p_source FOR NO KEY UPDATE;
    RETURN FOUND;
  END $$;

-- The same for callers that go on to lock documents: a rename, a move, a rebuild. Returns the source, or nothing for a
-- document this person does not manage, whether it exists or not.
CREATE FUNCTION br_kb_link_lock(p_doc text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_source text;
  BEGIN
    IF NOT (br_kb_writer() OR br_kb_can_manage(br_tenant(), p_doc)) THEN
      RETURN NULL;
    END IF;
    SELECT d.source_id INTO v_source FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc;
    IF v_source IS NULL OR NOT br_kb_link_lock_source(br_tenant(), v_source) THEN
      RETURN NULL;
    END IF;
    RETURN v_source;
  END $$;

-- The key kb_links.target_key has for this file: the name without its folders and .md, in lower case as the API does.
CREATE FUNCTION br_kb_link_key(p_path text) RETURNS text LANGUAGE sql IMMUTABLE
  AS $$ SELECT lower(regexp_replace(regexp_replace(p_path, '^.*/', ''), '\.md$', '', 'i') COLLATE "und-x-icu") $$;

-- The key a target had in one of its versions; nothing when that version is not there.
CREATE FUNCTION br_kb_link_key_at(p_tenant text, p_target text, p_rev integer) RETURNS text LANGUAGE sql STABLE
  AS $$ SELECT br_kb_link_key(v.path) FROM kb_revisions v
    WHERE v.tenant_id = p_tenant AND v.doc_id = p_target AND v.rev = p_rev $$;

-- What kb_link_repairs keeps of an old key. The four values go in as a JSON array, so no two sets of them look the same,
-- and one name has another hash in every document and for every target. Nothing when the key is not known.
CREATE FUNCTION br_kb_link_name_hash(p_tenant text, p_doc text, p_target text, p_key text) RETURNS text
  LANGUAGE sql STABLE STRICT
  AS $$ SELECT encode(sha256(convert_to(jsonb_build_array(p_tenant, p_doc, p_target, p_key)::text, 'UTF8')), 'hex') $$;

CREATE FUNCTION br_kb_link_key_taken(p_tenant text, p_source text, p_key text, p_target text) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT EXISTS (SELECT FROM kb_docs o WHERE o.tenant_id = p_tenant AND o.source_id = p_source
    AND o.id <> p_target AND br_kb_link_key(o.path) = p_key) $$;

-- Whether this person may read a document that has the key now, so telling them that it is taken gives nothing away.
CREATE FUNCTION br_kb_link_key_taken_openly(p_tenant text, p_source text, p_key text, p_target text) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT EXISTS (SELECT FROM kb_docs o WHERE o.tenant_id = p_tenant AND o.source_id = p_source
    AND o.id <> p_target AND br_kb_link_key(o.path) = p_key AND o.trashed_at IS NULL
    AND br_kb_can_read(o.tenant_id, o.id)) $$;

-- ---- Work of the runner --------------------------------------------------------------------------------------------
-- Counts one failure of the version that was tried. Nothing for a document that has another version by now, that is
-- gone or whose links are up to date. p_waits: how long to wait after the first and after the second one.
CREATE FUNCTION br_kb_link_count(p_doc text, p_kind text, p_rev integer, p_error text, p_waits interval[])
  RETURNS integer LANGUAGE plpgsql VOLATILE
  AS $$ DECLARE
    v_source text;
    v_failures integer;
  BEGIN
    IF p_waits[1] IS NULL OR p_waits[2] IS NULL THEN
      RAISE EXCEPTION 'link failure: p_waits needs two times' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT d.source_id INTO v_source FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc;
    PERFORM br_kb_link_lock_source(br_tenant(), v_source);
    PERFORM FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc FOR SHARE;
    IF NOT EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc AND d.rev = p_rev
        AND (p_kind <> 'link' OR d.links_rev < d.rev)) THEN
      RETURN NULL;
    END IF;
    SELECT least(a.failures + 1, 3) INTO v_failures FROM kb_link_attempts a
      WHERE a.tenant_id = br_tenant() AND a.doc_id = p_doc AND a.kind = p_kind AND a.rev = p_rev;
    v_failures := coalesce(v_failures, 1);
    INSERT INTO kb_link_attempts AS a (tenant_id, doc_id, kind, rev, failures, error_code, next_try_at)
      VALUES (br_tenant(), p_doc, p_kind, p_rev, v_failures, p_error,
        CASE WHEN v_failures < 3 THEN now() + p_waits[v_failures] END)
      ON CONFLICT (tenant_id, doc_id, kind) DO UPDATE SET rev = EXCLUDED.rev, failures = EXCLUDED.failures,
        error_code = EXCLUDED.error_code, next_try_at = EXCLUDED.next_try_at, updated_at = now(),
        mark = CASE WHEN a.mark = 'single' THEN 'alone' ELSE a.mark END;
    RETURN v_failures;
  END $$;

-- What to work on next, marked as started: commit before the work begins. One document that waits alone goes first,
-- whatever the caller asked for; otherwise the asked ones of this source that may be tried now, as one batch. A
-- document whose links caught up since the caller looked is left out.
CREATE FUNCTION br_kb_link_begin(p_source text, p_kind text, p_docs text[]) RETURNS TABLE (doc text, single boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_alone text;
  BEGIN
    PERFORM br_kb_link_runner_check();
    IF NOT br_kb_link_lock_source(br_tenant(), p_source) THEN
      RETURN;
    END IF;
    IF EXISTS (SELECT FROM kb_link_attempts a JOIN kb_docs d ON d.tenant_id = a.tenant_id AND d.id = a.doc_id
        WHERE a.tenant_id = br_tenant() AND d.source_id = p_source AND a.kind = p_kind
          AND a.mark IN ('batch', 'single')) THEN
      RAISE EXCEPTION 'link work: something started before is not finished'
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    SELECT a.doc_id INTO v_alone FROM kb_link_attempts a
      JOIN kb_docs d ON d.tenant_id = a.tenant_id AND d.id = a.doc_id
      WHERE a.tenant_id = br_tenant() AND d.source_id = p_source AND a.kind = p_kind AND a.mark = 'alone'
        AND d.trashed_at IS NULL AND (p_kind <> 'link' OR d.links_rev < d.rev)
        AND (a.rev <> d.rev OR (a.failures < 3 AND (a.next_try_at IS NULL OR a.next_try_at <= now())))
      ORDER BY a.doc_id LIMIT 1;
    PERFORM FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.source_id = p_source
        AND d.id = ANY (CASE WHEN v_alone IS NULL THEN p_docs ELSE ARRAY[v_alone] END)
      ORDER BY d.id FOR KEY SHARE;
    RETURN QUERY INSERT INTO kb_link_attempts AS a (tenant_id, doc_id, kind, rev, mark)
      SELECT d.tenant_id, d.id, p_kind, d.rev, CASE WHEN v_alone IS NULL THEN 'batch' ELSE 'single' END
        FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.source_id = p_source
          AND d.id = ANY (CASE WHEN v_alone IS NULL THEN p_docs ELSE ARRAY[v_alone] END)
          AND (p_kind <> 'link' OR d.links_rev < d.rev)
          AND (v_alone IS NOT NULL OR NOT EXISTS (SELECT FROM kb_link_attempts t WHERE t.tenant_id = d.tenant_id
            AND t.doc_id = d.id AND t.kind = p_kind
            AND (t.mark = 'alone' OR (t.rev = d.rev AND (t.failures = 3 OR t.next_try_at > now())))))
        ORDER BY d.id
      ON CONFLICT (tenant_id, doc_id, kind) DO UPDATE SET mark = EXCLUDED.mark, rev = EXCLUDED.rev, updated_at = now(),
        failures = CASE WHEN a.rev = EXCLUDED.rev THEN a.failures ELSE 0 END,
        error_code = CASE WHEN a.rev = EXCLUDED.rev THEN a.error_code END,
        next_try_at = CASE WHEN a.rev = EXCLUDED.rev THEN a.next_try_at END
      RETURNING a.doc_id, a.mark = 'single';
  END $$;

-- The work stopped by itself: a finished batch, or a normal stop. Counts nothing. A document that was tried alone and
-- is still behind waits alone again.
CREATE FUNCTION br_kb_link_end(p_source text, p_kind text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_kb_link_runner_check();
    PERFORM br_kb_link_lock_source(br_tenant(), p_source);
    DELETE FROM kb_link_attempts a USING kb_docs d WHERE d.tenant_id = a.tenant_id AND d.id = a.doc_id
      AND a.tenant_id = br_tenant() AND d.source_id = p_source AND a.kind = p_kind
      AND a.mark = 'batch' AND a.failures = 0;
    UPDATE kb_link_attempts a SET mark = CASE WHEN a.mark = 'single' THEN 'alone' END, updated_at = now()
      FROM kb_docs d WHERE d.tenant_id = a.tenant_id AND d.id = a.doc_id AND a.tenant_id = br_tenant()
        AND d.source_id = p_source AND a.kind = p_kind AND a.mark IN ('batch', 'single');
  END $$;

-- What a process that is gone left behind. A batch counts for nobody: its documents are tried alone from now on. A
-- document that was alone counts as one failure.
CREATE FUNCTION br_kb_link_recover(p_source text, p_kind text, p_waits interval[]) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_single record;
  BEGIN
    PERFORM br_kb_link_runner_check();
    PERFORM br_kb_link_lock_source(br_tenant(), p_source);
    FOR v_single IN SELECT a.doc_id, a.rev FROM kb_link_attempts a
        JOIN kb_docs d ON d.tenant_id = a.tenant_id AND d.id = a.doc_id
        WHERE a.tenant_id = br_tenant() AND d.source_id = p_source AND a.kind = p_kind AND a.mark = 'single' LOOP
      PERFORM br_kb_link_count(v_single.doc_id, p_kind, v_single.rev, 'interrupted', p_waits);
    END LOOP;
    UPDATE kb_link_attempts a SET mark = 'alone', updated_at = now() FROM kb_docs d
      WHERE d.tenant_id = a.tenant_id AND d.id = a.doc_id AND a.tenant_id = br_tenant() AND d.source_id = p_source
        AND a.kind = p_kind AND a.mark IN ('batch', 'single');
  END $$;

-- One document failed for a reason of its own. Not for one that was only locked, nor for a batch that stopped. Returns
-- how many failures in a row that makes, or nothing when it did not count.
CREATE FUNCTION br_kb_link_failed(p_doc text, p_kind text, p_rev integer, p_error text, p_waits interval[])
  RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_kb_link_runner_check();
    RETURN br_kb_link_count(p_doc, p_kind, p_rev, p_error, p_waits);
  END $$;

-- The links caught up with the text, whoever did it: nothing failed any more. The repairs stay.
CREATE FUNCTION br_kb_link_caught_up() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    DELETE FROM kb_link_attempts a WHERE a.tenant_id = NEW.tenant_id AND a.doc_id = NEW.id AND a.kind = 'link';
    RETURN NULL;
  END $$;
CREATE TRIGGER kb_docs_links_caught_up AFTER UPDATE OF links_rev ON kb_docs FOR EACH ROW
  WHEN (NEW.links_rev >= NEW.rev AND NEW.links_rev IS DISTINCT FROM OLD.links_rev)
  EXECUTE FUNCTION br_kb_link_caught_up();

-- ---- Repairs -------------------------------------------------------------------------------------------------------
-- For the transaction that has just renamed or moved p_target, after it changed the documents that link there. Lists
-- the documents of the source that failed three times and may still have the old name in their text; one that has an
-- escaped character (%20) may have it in another spelling, so it is listed too. A Greek sigma has another small letter
-- at the end of a word, and in a text the name may be followed by .md, so both count as one. The rename itself is read
-- from the versions: this transaction has to have written the current one, signed by this person. Says nothing about
-- what it listed.
CREATE FUNCTION br_kb_link_passed_over(p_target text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_source text;
    v_rev integer;
    v_new text;
    v_old text;
    v_status text;
  BEGIN
    SELECT d.source_id INTO v_source FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_target;
    PERFORM br_kb_link_lock_source(br_tenant(), v_source);
    SELECT d.rev, br_kb_link_key(d.path) INTO v_rev, v_new FROM kb_docs d
      JOIN kb_revisions v ON v.tenant_id = d.tenant_id AND v.doc_id = d.id AND v.rev = d.rev
      WHERE d.tenant_id = br_tenant() AND d.id = p_target AND v.origin IN ('rename', 'move')
        AND v.author_id = br_user() AND v.created_at = now();
    IF v_rev IS NULL THEN
      RAISE EXCEPTION 'link repairs: rename the document first' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_old := br_kb_link_key_at(br_tenant(), p_target, v_rev - 1);
    -- Links name a file without its folder, so a move that keeps the name leaves every text right.
    IF v_old = v_new THEN
      RETURN;
    END IF;
    v_status := CASE WHEN v_old IS NULL THEN 'unconfirmed'
      WHEN br_kb_link_key_taken(br_tenant(), v_source, v_old, p_target) THEN 'name_reused' ELSE 'retryable' END;
    -- The time is taken here, with the lock on the source, and not when the transaction began: a rename that had to wait
    -- must not look older than what a person saw meanwhile. Should the clock go back, the rows still go after those of the
    -- document that are there.
    INSERT INTO kb_link_repairs (tenant_id, source_id, doc_id, target_id, target_rev_before, old_name_hash,
        target_rev_after, status, created_at)
      SELECT d.tenant_id, d.source_id, d.id, p_target, CASE WHEN v_old IS NOT NULL THEN v_rev - 1 END,
          br_kb_link_name_hash(d.tenant_id, d.id, p_target, v_old), v_rev, v_status,
          greatest(date_trunc('milliseconds', clock_timestamp()), (SELECT max(r.created_at) + interval '1 millisecond'
            FROM kb_link_repairs r WHERE r.tenant_id = d.tenant_id AND r.doc_id = d.id))
        FROM kb_link_attempts a JOIN kb_docs d ON d.tenant_id = a.tenant_id AND d.id = a.doc_id
        WHERE a.tenant_id = br_tenant() AND d.source_id = v_source AND d.id <> p_target
          AND a.kind = 'link' AND a.failures = 3 AND a.rev = d.rev AND d.links_rev < d.rev
          AND (v_old IS NULL OR d.body ~ '%[0-9A-Fa-f]{2}'
            OR strpos(translate(lower(d.body COLLATE "und-x-icu"), 'ς', 'σ'), translate(v_old, 'ς', 'σ')) > 0)
        ORDER BY d.id
      ON CONFLICT DO NOTHING;
  END $$;

-- Takes the repairs of a document off the list that its present text no longer needs: the link is right, or its author
-- took it out. Nothing while its links are behind its text. The old name is looked for among the links of this document
-- by its hash, so that works for a target that is gone as well. Where the old name was not known from the start, a link
-- that finds a document may find the wrong one, so the repair stays for a person until the text has no link at all. That is
-- read from the text: kb_links has only [[links]] and Markdown links to a .md file, not a target without .md, a reference,
-- HTML or an address. For the runner and for who may retry; reading a document is no reason.
CREATE FUNCTION br_kb_link_settle(p_doc text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_source text := br_kb_link_lock(p_doc);
    v_row record;
    v_key text;
    v_open boolean;
  BEGIN
    IF v_source IS NULL THEN
      RETURN;
    END IF;
    PERFORM FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc FOR SHARE;
    IF br_kb_writer() THEN
      PERFORM br_kb_link_runner_check();
    ELSIF NOT (br_kb_can_edit(br_tenant(), p_doc) AND br_kb_link_place(br_tenant(), p_doc)) THEN
      RETURN;
    END IF;
    IF NOT EXISTS (SELECT FROM kb_docs d
        WHERE d.tenant_id = br_tenant() AND d.id = p_doc AND d.links_rev >= d.rev) THEN
      RETURN;
    END IF;
    FOR v_row IN SELECT r.target_id, r.target_rev_after, r.old_name_hash
        FROM kb_link_repairs r WHERE r.tenant_id = br_tenant() AND r.doc_id = p_doc LOOP
      IF v_row.old_name_hash IS NOT NULL THEN
        SELECT min(l.target_key) INTO v_key FROM kb_links l WHERE l.tenant_id = br_tenant() AND l.from_doc_id = p_doc
          AND br_kb_link_name_hash(l.tenant_id, l.from_doc_id, v_row.target_id, l.target_key) = v_row.old_name_hash;
        -- The target may have its old name back, and then the text is right as it is. One that is gone has no name.
        v_open := v_key IS NOT NULL
          AND (br_kb_link_key_taken(br_tenant(), v_source, v_key, v_row.target_id)
            OR NOT EXISTS (SELECT FROM kb_docs t WHERE t.tenant_id = br_tenant() AND t.id = v_row.target_id
              AND br_kb_link_key(t.path) = v_key));
      ELSE
        v_open := EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc
          AND d.body ~* '\[\[|\]\(|\]:|href|://');
      END IF;
      IF NOT v_open THEN
        DELETE FROM kb_link_repairs r WHERE r.tenant_id = br_tenant() AND r.doc_id = p_doc
          AND r.target_id = v_row.target_id AND r.target_rev_after = v_row.target_rev_after;
      END IF;
    END LOOP;
  END $$;

-- A target that is deleted for good stays on the list: the texts still name it. The trash deletes nothing. A person's
-- deletion, the end of a personal space and a sync all come here; it never refuses, so a source or a company goes
-- whole. It holds the document and not its source, so it may only touch the repairs: they come last in the order of
-- locks.
CREATE FUNCTION br_kb_link_target_gone() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE kb_link_repairs r SET status = 'target_gone', updated_at = now() FROM gone g
      WHERE r.tenant_id = g.tenant_id AND r.target_id = g.id AND r.status <> 'target_gone';
    RETURN NULL;
  END $$;
CREATE TRIGGER kb_docs_link_target_gone AFTER DELETE ON kb_docs
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION br_kb_link_target_gone();

-- ---- What a person is told -----------------------------------------------------------------------------------------
-- The documents of a source that need somebody. Not an archived one, nor one in the trash: both come back with it.
CREATE FUNCTION br_kb_link_listed(p_source text) RETURNS TABLE (doc_id text, kind text, space_kind text)
  LANGUAGE sql STABLE
  AS $$ SELECT d.id, w.kind, sp.kind
    FROM (SELECT r.doc_id, 'link' AS kind FROM kb_link_repairs r
        WHERE r.tenant_id = br_tenant() AND r.source_id = p_source
      UNION SELECT a.doc_id, a.kind FROM kb_link_attempts a
        JOIN kb_docs t ON t.tenant_id = a.tenant_id AND t.id = a.doc_id
        WHERE a.tenant_id = br_tenant() AND a.failures = 3 AND a.rev = t.rev) w
    JOIN kb_docs d ON d.tenant_id = br_tenant() AND d.id = w.doc_id
    JOIN kb_spaces sp ON sp.tenant_id = d.tenant_id AND sp.id = d.space_id
    WHERE d.source_id = p_source AND NOT d.archived AND d.trashed_at IS NULL AND NOT sp.awaiting_setup $$;

-- For the core: how many documents of a source need somebody, and how many of them are in a channel or a project whose
-- documents this person does not read. Personal spaces are not counted, and nobody else gets a number.
CREATE FUNCTION br_kb_link_counts(p_source text) RETURNS TABLE (kind text, documents bigint, elsewhere bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_kb_is_core(br_user()) THEN
      RETURN;
    END IF;
    RETURN QUERY SELECT w.kind, count(*),
        count(*) FILTER (WHERE w.space_kind <> 'tenant' AND NOT br_kb_can_read(br_tenant(), w.doc_id))
      FROM br_kb_link_listed(p_source) w WHERE w.space_kind <> 'personal' GROUP BY w.kind ORDER BY w.kind;
  END $$;

-- Whether some links were not updated: yes only for the core and for who reads at least one document of the source, and
-- for anybody else the same no as when nothing is wrong. A personal space makes it yes for its owner only.
CREATE FUNCTION br_kb_links_outdated(p_source text) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN br_user() IS NOT NULL AND EXISTS (SELECT FROM br_kb_link_listed(p_source) w WHERE w.kind = 'link'
      AND (w.space_kind <> 'personal' OR br_kb_can_manage(br_tenant(), w.doc_id)))
      AND (br_kb_is_core(br_user()) OR EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = br_tenant()
        AND d.source_id = p_source AND d.trashed_at IS NULL AND br_kb_can_read(d.tenant_id, d.id)));
  END $$;

-- The rows a person may see of one source. A target they may not read, in the trash and deleted ones included, is left
-- empty with the same status 'manual' whatever happened to it, and neither the number of rows nor their order says more.
-- A row whose old name another document has now is the same 'manual' with no target, unless this person may read one that
-- has the name: 'name_reused' would tell them that a file of that name exists.
-- An archived document is shown and cannot be retried. rev and seen_at are for br_kb_link_confirm: the version of the
-- document, and the time of the newest of its repairs in this answer.
CREATE FUNCTION br_kb_link_details(p_source text)
  RETURNS TABLE (doc text, kind text, status text, target text, archived boolean, can_retry boolean, rev integer,
    seen_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN QUERY SELECT d.id, w.kind, CASE WHEN w.status = 'failed' OR t.id IS NOT NULL THEN w.status ELSE 'manual' END,
        t.id, d.archived, br_kb_can_edit(d.tenant_id, d.id), d.rev, max(w.created_at) OVER (PARTITION BY d.id)
      FROM (SELECT r.doc_id, 'link' AS kind, r.status, r.target_id, r.target_rev_before, r.target_rev_after, r.created_at
          FROM kb_link_repairs r WHERE r.tenant_id = br_tenant() AND r.source_id = p_source
        UNION ALL SELECT a.doc_id, a.kind, 'failed', NULL, NULL, NULL, NULL FROM kb_link_attempts a
          JOIN kb_docs f ON f.tenant_id = a.tenant_id AND f.id = a.doc_id
          WHERE a.tenant_id = br_tenant() AND f.source_id = p_source AND a.failures = 3 AND a.rev = f.rev) w
      JOIN kb_docs d ON d.tenant_id = br_tenant() AND d.id = w.doc_id
      LEFT JOIN kb_docs t ON t.tenant_id = d.tenant_id AND t.id = w.target_id AND t.trashed_at IS NULL
        AND br_kb_can_read(t.tenant_id, t.id)
        AND CASE WHEN w.status = 'name_reused' THEN br_kb_link_key_taken_openly(t.tenant_id, p_source,
          br_kb_link_key_at(t.tenant_id, t.id, w.target_rev_before), t.id) ELSE true END
      WHERE d.trashed_at IS NULL AND br_kb_can_manage(d.tenant_id, d.id) AND br_kb_link_place(d.tenant_id, d.id)
      ORDER BY d.id, w.kind, w.status <> 'failed', t.id NULLS LAST, w.target_rev_after;
  END $$;

-- ---- Trying again --------------------------------------------------------------------------------------------------
-- What a person may do about one document, under the locks of the source and of the documents, for the transaction that
-- then does it: 'rebuild' for its own links, and for each repair 'rename' with the versions of the target, or 'manual'
-- without a reason. No row at all for a document they may not repair, whether it exists or not. The failures stay
-- counted: trying again does not make a rename wait for this document once more.
CREATE FUNCTION br_kb_link_retry(p_doc text)
  RETURNS TABLE (action text, target text, rev_before integer, rev_after integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_source text := br_kb_link_lock(p_doc);
  BEGIN
    IF v_source IS NULL OR br_kb_writer() THEN
      RETURN;
    END IF;
    PERFORM FROM kb_docs d WHERE d.tenant_id = br_tenant() AND (d.id = p_doc OR d.id IN (SELECT r.target_id
        FROM kb_link_repairs r WHERE r.tenant_id = br_tenant() AND r.doc_id = p_doc))
      ORDER BY d.id FOR NO KEY UPDATE;
    IF NOT (br_kb_can_edit(br_tenant(), p_doc) AND br_kb_link_place(br_tenant(), p_doc)) THEN
      RETURN;
    END IF;
    -- Another document may have taken the old name since, or given it back.
    UPDATE kb_link_repairs r SET status = now_is.status, updated_at = now()
      FROM (SELECT o.target_id, o.target_rev_after, CASE WHEN br_kb_link_key_taken(o.tenant_id, o.source_id,
            br_kb_link_key_at(o.tenant_id, o.target_id, o.target_rev_before), o.target_id)
          THEN 'name_reused' ELSE 'retryable' END AS status
        FROM kb_link_repairs o WHERE o.tenant_id = br_tenant() AND o.doc_id = p_doc) now_is
      WHERE r.tenant_id = br_tenant() AND r.doc_id = p_doc AND r.target_id = now_is.target_id
        AND r.target_rev_after = now_is.target_rev_after AND r.status IN ('retryable', 'name_reused')
        AND r.status <> now_is.status;
    RETURN QUERY SELECT 'rebuild', NULL::text, NULL::integer, NULL::integer;
    RETURN QUERY SELECT CASE WHEN t.id IS NULL THEN 'manual' ELSE 'rename' END, t.id,
        CASE WHEN t.id IS NOT NULL THEN r.target_rev_before END, CASE WHEN t.id IS NOT NULL THEN r.target_rev_after END
      FROM kb_link_repairs r
      LEFT JOIN kb_docs t ON t.tenant_id = r.tenant_id AND t.id = r.target_id AND r.status = 'retryable'
        AND t.trashed_at IS NULL AND br_kb_can_read(t.tenant_id, t.id)
      WHERE r.tenant_id = br_tenant() AND r.doc_id = p_doc
      ORDER BY t.id NULLS LAST, r.target_rev_after;
  END $$;

-- A person looked at the text of a document and says that it is right as it is, for the transaction that then records who
-- said so. It takes the same locks as trying again, so no save, rename or deletion comes in between. Closed are the
-- repairs this person had before them: of the version p_rev, and not newer than p_seen, both from br_kb_link_details.
-- One the program can still put right stays, unless its target is not readable for this person: those are all closed, so
-- the answer does not tell them apart. Answers 'changed' for another version, 'behind' while the links are not known,
-- and no row at all for a document they may not repair, whether it exists or not.
CREATE FUNCTION br_kb_link_confirm(p_doc text, p_rev integer, p_seen timestamptz)
  RETURNS TABLE (answer text, closed integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_source text := br_kb_link_lock(p_doc);
    v_answer text;
    v_closed integer;
  BEGIN
    IF v_source IS NULL OR br_kb_writer() THEN
      RETURN;
    END IF;
    PERFORM FROM kb_docs d WHERE d.tenant_id = br_tenant() AND (d.id = p_doc OR d.id IN (SELECT r.target_id
        FROM kb_link_repairs r WHERE r.tenant_id = br_tenant() AND r.doc_id = p_doc))
      ORDER BY d.id FOR NO KEY UPDATE;
    IF NOT (br_kb_can_edit(br_tenant(), p_doc) AND br_kb_link_place(br_tenant(), p_doc)) THEN
      RETURN;
    END IF;
    SELECT CASE WHEN d.rev IS DISTINCT FROM p_rev THEN 'changed' WHEN d.links_rev < d.rev THEN 'behind' END INTO v_answer
      FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc;
    IF v_answer IS NOT NULL THEN
      RETURN QUERY SELECT v_answer, 0;
      RETURN;
    END IF;
    DELETE FROM kb_link_repairs r WHERE r.tenant_id = br_tenant() AND r.doc_id = p_doc
      AND r.created_at <= p_seen
      AND (r.status <> 'retryable' OR NOT EXISTS (SELECT FROM kb_docs t WHERE t.tenant_id = r.tenant_id
        AND t.id = r.target_id AND t.trashed_at IS NULL AND br_kb_can_read(t.tenant_id, t.id)));
    GET DIAGNOSTICS v_closed = ROW_COUNT;
    RETURN QUERY SELECT 'confirmed', v_closed;
  END $$;

-- The search index of a document that failed three times starts from none again, so the runner takes it up. False, and
-- nothing changed, for a document this person may not repair, whether it exists or not.
CREATE FUNCTION br_kb_index_retry(p_doc text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_kb_writer() OR br_kb_link_lock(p_doc) IS NULL THEN
      RETURN false;
    END IF;
    PERFORM FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc FOR SHARE;
    IF NOT (br_kb_can_edit(br_tenant(), p_doc) AND br_kb_link_place(br_tenant(), p_doc)) THEN
      RETURN false;
    END IF;
    UPDATE kb_link_attempts a SET failures = 0, error_code = NULL, next_try_at = NULL, updated_at = now()
      WHERE a.tenant_id = br_tenant() AND a.doc_id = p_doc AND a.kind = 'index';
    RETURN true;
  END $$;

REVOKE ALL ON FUNCTION br_kb_link_runner(), br_kb_link_runner_take(), br_kb_link_runner_release(),
  br_kb_link_runner_check(), br_kb_link_lock_source(text, text), br_kb_link_lock(text), br_kb_link_key(text),
  br_kb_link_key_at(text, text, integer), br_kb_link_name_hash(text, text, text, text),
  br_kb_link_key_taken(text, text, text, text), br_kb_link_key_taken_openly(text, text, text, text),
  br_kb_link_count(text, text, integer, text, interval[]), br_kb_link_begin(text, text, text[]),
  br_kb_link_end(text, text), br_kb_link_recover(text, text, interval[]),
  br_kb_link_failed(text, text, integer, text, interval[]), br_kb_link_caught_up(), br_kb_link_passed_over(text),
  br_kb_link_settle(text), br_kb_link_target_gone(), br_kb_link_listed(text), br_kb_link_counts(text),
  br_kb_links_outdated(text), br_kb_link_details(text), br_kb_link_retry(text),
  br_kb_link_confirm(text, integer, timestamptz), br_kb_index_retry(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_link_runner(), br_kb_link_runner_take(), br_kb_link_runner_release(),
  br_kb_link_begin(text, text, text[]), br_kb_link_end(text, text), br_kb_link_recover(text, text, interval[]),
  br_kb_link_failed(text, text, integer, text, interval[]) TO brain_ripple_knowledge;
GRANT EXECUTE ON FUNCTION br_kb_link_lock(text), br_kb_link_settle(text) TO brain_ripple_app, brain_ripple_knowledge;
GRANT EXECUTE ON FUNCTION br_kb_link_passed_over(text), br_kb_link_counts(text), br_kb_links_outdated(text),
  br_kb_link_details(text), br_kb_link_retry(text), br_kb_link_confirm(text, integer, timestamptz), br_kb_index_retry(text)
  TO brain_ripple_app;
