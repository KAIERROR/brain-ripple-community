
-- SET only, no INHERIT: brain_ripple_app has none of the knowledge role's rights until it switches role.
GRANT brain_ripple_knowledge TO brain_ripple_app WITH INHERIT FALSE, SET TRUE;

ALTER TABLE authz_sync DROP CONSTRAINT authz_sync_object_type_check;
ALTER TABLE authz_sync ADD CONSTRAINT authz_sync_object_type_check
  CHECK (object_type IN ('agent', 'channel', 'group', 'tenant', 'kb_space', 'kb_doc'));

CREATE TABLE kb_sources (
  id text NOT NULL CHECK (id ~ '^kbs_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  repo text NOT NULL CHECK (repo ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  branch text NOT NULL CHECK (length(branch) BETWEEN 1 AND 100),
  sync_user_id text NOT NULL,
  interval_minutes int NOT NULL CHECK (interval_minutes BETWEEN 5 AND 1440),
  -- Mirrors the newest unfinished run (refreshSourceStatus); the runs table stays the source of truth.
  status text NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'queued', 'waiting_bridge', 'syncing', 'failed')),
  head_commit text CHECK (head_commit ~ '^[0-9a-f]{40}$'),
  last_synced_at timestamptz,
  last_error text CHECK (last_error IN ('auth', 'not_found', 'network', 'too_large', 'other')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX kb_sources_repo ON kb_sources (tenant_id, lower(repo), branch);

CREATE TABLE kb_sync_runs (
  id text NOT NULL CHECK (id ~ '^kbr_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL,
  source_id text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  status text NOT NULL CHECK (status IN ('queued', 'waiting_bridge', 'running', 'succeeded', 'failed')),
  base_commit text CHECK (base_commit ~ '^[0-9a-f]{40}$'),
  head_commit text CHECK (head_commit ~ '^[0-9a-f]{40}$'),
  bridge_id text,
  lease_until timestamptz,
  upserted int NOT NULL DEFAULT 0,
  deleted int NOT NULL DEFAULT 0,
  renamed int NOT NULL DEFAULT 0,
  skipped int NOT NULL DEFAULT 0,
  unresolved_shares int NOT NULL DEFAULT 0,
  error_kind text CHECK (error_kind IN ('auth', 'not_found', 'network', 'too_large', 'other')),
  requested_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources(tenant_id, id) ON DELETE CASCADE
);
-- At most one unfinished run per source.
CREATE UNIQUE INDEX kb_sync_runs_active ON kb_sync_runs (tenant_id, source_id)
  WHERE status IN ('queued', 'waiting_bridge', 'running');
CREATE INDEX kb_sync_runs_source ON kb_sync_runs (tenant_id, source_id, created_at DESC);

-- Stage batches until completion so an interrupted sync cannot publish part of a commit.
CREATE TABLE kb_sync_batches (
  tenant_id text NOT NULL,
  run_id text NOT NULL,
  digest text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changes jsonb NOT NULL,
  PRIMARY KEY (tenant_id, run_id, digest),
  FOREIGN KEY (tenant_id, run_id) REFERENCES kb_sync_runs(tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE kb_sync_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_sync_batches FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON kb_sync_batches TO brain_ripple_knowledge;
CREATE POLICY kb_batches_write ON kb_sync_batches TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND current_setting('app.kb_sync', true) = 'on')
  WITH CHECK (tenant_id = br_tenant() AND current_setting('app.kb_sync', true) = 'on');


-- First-level folder = space ('' = vault root). A row appears for every folder seen in a sync (tenant-wide).
CREATE TABLE kb_spaces (
  id text NOT NULL CHECK (id ~ '^ksp_[0-9a-f]{24}$'),
  tenant_id text NOT NULL,
  source_id text NOT NULL,
  folder text NOT NULL CHECK (length(folder) <= 200 AND folder !~ '[/\\]'),
  kind text NOT NULL DEFAULT 'tenant' CHECK (kind IN ('tenant', 'channel', 'personal')),
  channel_id text,
  owner_id text,
  classification text CHECK (classification IN ('public', 'internal', 'confidential', 'secret')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, source_id, folder),
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources(tenant_id, id) ON DELETE CASCADE,
  CHECK ((kind = 'channel') = (channel_id IS NOT NULL) AND (kind = 'personal') = (owner_id IS NOT NULL))
);

CREATE FUNCTION br_kb_bigrams(t text) RETURNS text[]
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT coalesce(array_agg(DISTINCT g), '{}') FROM (
          SELECT substr(lower(t), i, 2) AS g FROM generate_series(1, greatest(length(t) - 1, 0)) i) s
        WHERE g !~ '\s' $$;

CREATE TABLE kb_docs (
  id text NOT NULL CHECK (id ~ '^kbd_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL,
  source_id text NOT NULL,
  space_id text NOT NULL,
  path text NOT NULL CHECK (length(path) BETWEEN 4 AND 512),
  title text NOT NULL,
  body text NOT NULL,
  -- Declared in frontmatter (missing or unknown = confidential); data_level adds the space classification.
  declared_level text NOT NULL CHECK (declared_level IN ('public', 'internal', 'confidential', 'secret')),
  data_level text NOT NULL CHECK (data_level IN ('public', 'internal', 'confidential', 'secret')),
  archived boolean NOT NULL DEFAULT false,
  headings jsonb NOT NULL DEFAULT '[]',
  share jsonb NOT NULL DEFAULT '[]',
  commit text NOT NULL CHECK (commit ~ '^[0-9a-f]{40}$'),
  seen_run text,
  search_text text GENERATED ALWAYS AS (lower(title || E'\n' || body)) STORED,
  grams text[] GENERATED ALWAYS AS (br_kb_bigrams(title || E'\n' || body)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, source_id, path),
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, space_id) REFERENCES kb_spaces(tenant_id, id)
);
CREATE INDEX kb_docs_grams ON kb_docs USING gin (grams);
CREATE INDEX kb_docs_space ON kb_docs (tenant_id, space_id);

-- Resolved share entries (frontmatter `share`), the exception list of a document.
CREATE TABLE kb_doc_shares (
  tenant_id text NOT NULL,
  doc_id text NOT NULL,
  subject text NOT NULL CHECK (subject IN ('user', 'group', 'channel')),
  subject_id text NOT NULL,
  PRIMARY KEY (tenant_id, doc_id, subject, subject_id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES kb_docs(tenant_id, id) ON DELETE CASCADE
);

-- [[links]] and local Markdown links. target_key: lower-case file name without .md, to re-resolve after a rename.
CREATE TABLE kb_links (
  tenant_id text NOT NULL,
  from_doc_id text NOT NULL,
  ord int NOT NULL,
  raw text NOT NULL,
  target text NOT NULL,
  target_key text NOT NULL,
  anchor text,
  to_doc_id text,
  PRIMARY KEY (tenant_id, from_doc_id, ord),
  FOREIGN KEY (tenant_id, from_doc_id) REFERENCES kb_docs(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX kb_links_to ON kb_links (tenant_id, to_doc_id);
CREATE INDEX kb_links_key ON kb_links (tenant_id, target_key);

-- ---- Who may read ----------------------------------------------------------------------------------------
CREATE FUNCTION br_kb_level_tier(p_level text) RETURNS text LANGUAGE sql IMMUTABLE
  AS $$ SELECT CASE p_level WHEN 'public' THEN 'guest' WHEN 'internal' THEN 'outer'
                            WHEN 'confidential' THEN 'inner' ELSE 'core' END $$;
CREATE FUNCTION br_kb_tier_rank(p_tier text) RETURNS int LANGUAGE sql IMMUTABLE
  AS $$ SELECT CASE p_tier WHEN 'core' THEN 3 WHEN 'inner' THEN 2 WHEN 'outer' THEN 1 WHEN 'guest' THEN 0 END $$;

CREATE FUNCTION br_kb_can_read(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc)
    SELECT coalesce((SELECT
      (d.kind = 'personal' AND d.owner_id = br_user())
      OR ((
            d.kind = 'tenant'
            OR (d.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                  AND m.channel_id = d.channel_id AND m.user_id = br_user()))
            OR EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = p_tenant AND x.doc_id = d.id AND (
                 (x.subject = 'user' AND x.subject_id = br_user())
                 OR (x.subject = 'group' AND EXISTS (SELECT FROM group_members g WHERE g.tenant_id = p_tenant
                       AND g.group_id = x.subject_id AND g.user_id = br_user()))
                 OR (x.subject = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                       AND m.channel_id = x.subject_id AND m.user_id = br_user())))))
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(d.data_level)))
      FROM d, me), false) $$;

-- Sync writes run with app.kb_sync = 'on' and no user; reads by a person always have app.user_id.
CREATE FUNCTION br_kb_writer() RETURNS boolean LANGUAGE sql STABLE
  AS $$ SELECT coalesce(current_setting('app.kb_sync', true), '') = 'on' AND br_user() IS NULL $$;

ALTER TABLE kb_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_sync_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_spaces FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_docs ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_docs FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_doc_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_doc_shares FORCE ROW LEVEL SECURITY;
ALTER TABLE kb_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_links FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON kb_sources, kb_sync_runs, kb_spaces, kb_docs, kb_doc_shares, kb_links
  TO brain_ripple_knowledge;
-- Settings and runs: tenant scoped. The API lets only core (OpenFGA manage_knowledge) reach them.
CREATE POLICY kb_tenant ON kb_sources TO brain_ripple_knowledge
  USING (tenant_id = br_tenant()) WITH CHECK (tenant_id = br_tenant());
CREATE POLICY kb_tenant ON kb_sync_runs TO brain_ripple_knowledge
  USING (tenant_id = br_tenant()) WITH CHECK (tenant_id = br_tenant());
CREATE POLICY kb_tenant ON kb_spaces TO brain_ripple_knowledge
  USING (tenant_id = br_tenant()) WITH CHECK (tenant_id = br_tenant());
-- Documents, shares and links: a person reads only documents they may read; only the sync writes.
CREATE POLICY kb_read ON kb_docs FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND (br_kb_writer() OR br_kb_can_read(tenant_id, id)));
CREATE POLICY kb_write ON kb_docs FOR ALL TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND br_kb_writer()) WITH CHECK (tenant_id = br_tenant() AND br_kb_writer());
CREATE POLICY kb_write ON kb_doc_shares FOR ALL TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND br_kb_writer()) WITH CHECK (tenant_id = br_tenant() AND br_kb_writer());
CREATE POLICY kb_read ON kb_links FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND (br_kb_writer() OR br_kb_can_read(tenant_id, from_doc_id)));
CREATE POLICY kb_write ON kb_links FOR ALL TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND br_kb_writer()) WITH CHECK (tenant_id = br_tenant() AND br_kb_writer());
GRANT EXECUTE ON FUNCTION br_kb_can_read(text, text) TO brain_ripple_app;
GRANT SELECT ON kb_docs, kb_links TO brain_ripple_app;
CREATE POLICY kb_read_app ON kb_docs FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_kb_can_read(tenant_id, id));
CREATE POLICY kb_read_app ON kb_links FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_kb_can_read(tenant_id, from_doc_id));


-- Every folder seen by a sync, with the doc ids, for space ids in OpenFGA pushes.
CREATE FUNCTION br_authz_kb_space(p_space text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('kind', s.kind, 'channel_id', s.channel_id, 'owner_id', s.owner_id)
        FROM kb_spaces s WHERE s.tenant_id = br_tenant() AND s.id = p_space $$;
CREATE FUNCTION br_authz_kb_doc(p_doc text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('space_id', d.space_id, 'level', d.data_level,
          'shares', coalesce((SELECT jsonb_agg(jsonb_build_object('subject', x.subject, 'subject_id', x.subject_id)
            ORDER BY x.subject, x.subject_id) FROM kb_doc_shares x WHERE x.tenant_id = d.tenant_id AND x.doc_id = d.id), '[]'::jsonb))
        FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc $$;

-- Resolves frontmatter share entries for the current tenant: '#頻道', 'group:名稱', 'user:email'.
-- Ambiguous or unknown names resolve to nothing. Returns ids only.
CREATE FUNCTION br_kb_resolve_share(p_entries text[]) RETURNS TABLE (entry text, subject text, subject_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT e, 'channel', min(c.id) FROM unnest(p_entries) e JOIN channels c ON c.tenant_id = br_tenant()
       AND NOT c.archived AND lower(c.name) = lower(substr(e, 2)) WHERE e LIKE '#%' GROUP BY e HAVING count(*) = 1
    UNION ALL
    SELECT e, 'group', min(g.id) FROM unnest(p_entries) e JOIN groups g ON g.tenant_id = br_tenant()
       AND lower(g.name) = lower(substr(e, 7)) WHERE e LIKE 'group:%' GROUP BY e HAVING count(*) = 1
    UNION ALL
    SELECT e, 'user', min(u.id) FROM unnest(p_entries) e JOIN "user" u ON lower(u.email) = lower(substr(e, 6))
      JOIN "member" m ON m."userId" = u.id AND m."organizationId" = br_tenant()
     WHERE e LIKE 'user:%' GROUP BY e HAVING count(*) = 1 $$;

-- Whether a person has a Bridge online (heartbeat within p_online_secs) in the current tenant.
CREATE FUNCTION br_kb_bridge_online(p_user text, p_online_secs double precision) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM bridges b WHERE b.tenant_id = br_tenant() AND b.owner_id = p_user
          AND b.revoked_at IS NULL AND b.last_seen_at > now() - make_interval(secs => p_online_secs)) $$;
CREATE FUNCTION br_kb_is_core(p_user text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = p_user AND t.tier = 'core') $$;
-- Tenants with knowledge sources, for the scheduler.
CREATE FUNCTION br_kb_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT tenant_id FROM kb_sources $$;

REVOKE ALL ON FUNCTION br_kb_can_read(text, text), br_authz_kb_space(text),
  br_authz_kb_doc(text), br_kb_resolve_share(text[]), br_kb_bridge_online(text, double precision),
  br_kb_is_core(text), br_kb_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_read(text, text), br_kb_resolve_share(text[]),
  br_kb_bridge_online(text, double precision), br_kb_is_core(text), br_kb_tenants() TO brain_ripple_knowledge;
GRANT EXECUTE ON FUNCTION br_authz_kb_space(text), br_authz_kb_doc(text), br_kb_tenants() TO brain_ripple_app;
GRANT EXECUTE ON FUNCTION br_kb_bigrams(text), br_kb_writer(), br_kb_level_tier(text), br_kb_tier_rank(text)
  TO brain_ripple_knowledge;
