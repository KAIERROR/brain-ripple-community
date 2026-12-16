
ALTER TABLE kb_sources
  ADD COLUMN canonical text NOT NULL DEFAULT 'github' CHECK (canonical IN ('github', 'postgres')),
  ADD COLUMN imported_at timestamptz,
  ADD COLUMN imported_commit text CHECK (imported_commit ~ '^[0-9a-f]{40}$'),
  ADD CONSTRAINT kb_sources_imported
    CHECK ((canonical = 'postgres') = (imported_at IS NOT NULL AND imported_commit IS NOT NULL));

ALTER TABLE kb_sync_runs DROP CONSTRAINT kb_sync_runs_trigger_check;
ALTER TABLE kb_sync_runs ADD CONSTRAINT kb_sync_runs_trigger_check CHECK (trigger IN ('schedule', 'manual', 'import'));
-- 預審 必修 1: an import that misses a file (over 1 MiB) or has no Markdown fails with its own reason.
ALTER TABLE kb_sync_runs DROP CONSTRAINT kb_sync_runs_error_kind_check;
ALTER TABLE kb_sync_runs ADD CONSTRAINT kb_sync_runs_error_kind_check
  CHECK (error_kind IN ('auth', 'not_found', 'network', 'too_large', 'other', 'import_incomplete', 'import_empty'));
ALTER TABLE kb_sources DROP CONSTRAINT kb_sources_last_error_check;
ALTER TABLE kb_sources ADD CONSTRAINT kb_sources_last_error_check
  CHECK (last_error IN ('auth', 'not_found', 'network', 'too_large', 'other', 'import_incomplete', 'import_empty'));

-- An imported source never gets another run, whichever code path tries (the API also checks first).
CREATE FUNCTION br_kb_runs_not_imported() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF EXISTS (SELECT FROM kb_sources s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.source_id
               AND s.canonical = 'postgres') THEN
      RAISE EXCEPTION 'knowledge source % is imported; it is not synced any more', NEW.source_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER kb_sync_runs_not_imported BEFORE INSERT ON kb_sync_runs
  FOR EACH ROW EXECUTE FUNCTION br_kb_runs_not_imported();

ALTER TABLE kb_docs ADD COLUMN rev int NOT NULL DEFAULT 0 CHECK (rev >= 0);

CREATE TABLE kb_revisions (
  tenant_id text NOT NULL,
  doc_id text NOT NULL,
  rev int NOT NULL CHECK (rev >= 1),
  path text NOT NULL CHECK (length(path) BETWEEN 4 AND 512),
  title text NOT NULL,
  body text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('sync', 'import', 'edit', 'restore')),
  -- A Brain Ripple person (edit, restore). Git versions have none.
  author_id text,
  -- The git author name of the file's last commit (sync, import), never the e-mail. Null when the Bridge did not send it.
  author_name text CHECK (length(author_name) BETWEEN 1 AND 200),
  authored_at timestamptz NOT NULL,
  commit text CHECK (commit ~ '^[0-9a-f]{40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, doc_id, rev),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES kb_docs(tenant_id, id) ON DELETE CASCADE,
  CHECK ((origin IN ('edit', 'restore')) = (author_id IS NOT NULL)),
  CHECK (origin IN ('edit', 'restore') OR commit IS NOT NULL)
);

-- Folders below and including the space folder, e.g. '工程' and '工程/設計'. Vault-root files have none.
CREATE TABLE kb_folders (
  id text NOT NULL CHECK (id ~ '^kbf_[0-9a-f]{24}$'),
  tenant_id text NOT NULL,
  source_id text NOT NULL,
  space_id text NOT NULL,
  path text NOT NULL CHECK (length(path) BETWEEN 1 AND 512 AND path !~ '(^/|/$|//|\\)'),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, source_id, path),
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, space_id) REFERENCES kb_spaces(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX kb_folders_space ON kb_folders (tenant_id, space_id);

CREATE FUNCTION br_kb_can_see_space(p_tenant text, p_space text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         s AS (SELECT s.kind, s.channel_id, s.owner_id, s.unit_id, coalesce(s.classification, 'public') AS level
                 FROM kb_spaces s WHERE s.tenant_id = p_tenant AND s.id = p_space)
    SELECT coalesce((SELECT
      (s.kind = 'personal' AND s.owner_id = br_user())
      OR ((s.kind = 'tenant'
            OR (s.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                  AND m.channel_id = s.channel_id AND m.user_id = br_user()))
            OR (s.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant
                  AND m.unit_id = s.unit_id AND m.member_kind = 'user' AND m.member_id = br_user())))
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(s.level)))
      FROM s, me), false) $$;
REVOKE ALL ON FUNCTION br_kb_can_see_space(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_see_space(text, text) TO brain_ripple_knowledge;

ALTER TABLE kb_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_folders FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON kb_revisions, kb_folders TO brain_ripple_knowledge;
-- Versions: whoever may read the document reads its versions; only the sync writes (for now).
CREATE POLICY kb_read ON kb_revisions FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND (br_kb_writer() OR br_kb_can_read(tenant_id, doc_id)));
CREATE POLICY kb_write ON kb_revisions FOR ALL TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND br_kb_writer()) WITH CHECK (tenant_id = br_tenant() AND br_kb_writer());
CREATE POLICY kb_read ON kb_folders FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND (br_kb_writer() OR br_kb_can_see_space(tenant_id, space_id)));
CREATE POLICY kb_write ON kb_folders FOR ALL TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND br_kb_writer()) WITH CHECK (tenant_id = br_tenant() AND br_kb_writer());

-- Documents synced before this migration get version 1: today's text, no author (git did not say), at its commit.
INSERT INTO kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
  SELECT d.tenant_id, d.id, 1, d.path, d.title, d.body, 'sync', d.updated_at, d.commit FROM kb_docs d;
UPDATE kb_docs SET rev = 1;
-- And the folders their paths name (every prefix), in the space of the first segment.
INSERT INTO kb_folders (id, tenant_id, source_id, space_id, path)
  SELECT 'kbf_' || substr(md5(f.tenant_id || '/' || f.source_id || '/' || f.path), 1, 24), f.tenant_id, f.source_id,
         s.id, f.path
    FROM (SELECT DISTINCT d.tenant_id, d.source_id, array_to_string((string_to_array(d.path, '/'))[1:n], '/') AS path,
                 split_part(d.path, '/', 1) AS space_folder
            FROM kb_docs d, generate_series(1, array_length(string_to_array(d.path, '/'), 1) - 1) n) f
    JOIN kb_spaces s ON s.tenant_id = f.tenant_id AND s.source_id = f.source_id AND s.folder = f.space_folder
  ON CONFLICT DO NOTHING;
