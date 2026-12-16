
CREATE TABLE sidebar_prefs (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  pinned text[] NOT NULL CHECK (cardinality(pinned) <= 32),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE agent_folders (
  id text NOT NULL CHECK (id ~ '^afd_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  name_key text NOT NULL CHECK (char_length(name_key) BETWEEN 1 AND 800),
  system text CHECK (system IN ('pinned', 'archived')),
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id, id)
);
CREATE UNIQUE INDEX agent_folders_name ON agent_folders (tenant_id, user_id, name_key);
CREATE UNIQUE INDEX agent_folders_system ON agent_folders (tenant_id, user_id, system) WHERE system IS NOT NULL;

-- One row per (person, agent): an agent is in at most one of the person's folders.
CREATE TABLE agent_folder_items (
  tenant_id text NOT NULL,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  folder_id text NOT NULL,
  filed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, user_id, agent_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id, folder_id) REFERENCES agent_folders(tenant_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX agent_folder_items_folder ON agent_folder_items (tenant_id, user_id, folder_id, filed_at);

ALTER TABLE sidebar_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE sidebar_prefs FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_folders FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_folder_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_folder_items FORCE ROW LEVEL SECURITY;
REVOKE ALL ON sidebar_prefs, agent_folders, agent_folder_items FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON sidebar_prefs TO brain_ripple_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_folders, agent_folder_items TO brain_ripple_app;
CREATE POLICY sidebar_prefs_own ON sidebar_prefs TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());
CREATE POLICY agent_folders_own ON agent_folders TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());
CREATE POLICY agent_folder_items_own ON agent_folder_items TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());

CREATE OR REPLACE FUNCTION br_remove_member_rows(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN QUERY DELETE FROM channel_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'channel'::text, m.channel_id;
    RETURN QUERY DELETE FROM group_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'group'::text, m.group_id;
    RETURN QUERY DELETE FROM agent_grants g WHERE g.tenant_id = br_tenant()
      AND g.subject = 'user' AND g.subject_id = p_user RETURNING 'agent'::text, g.agent_id;
    RETURN QUERY DELETE FROM agent_exclusions e WHERE e.tenant_id = br_tenant()
      AND e.subject = 'user' AND e.subject_id = p_user RETURNING 'agent'::text, e.agent_id;
    RETURN QUERY SELECT 'agent'::text, a.id FROM agents a
      WHERE a.tenant_id = br_tenant() AND a.kind = 'team' AND a.owner_id = p_user;
    RETURN QUERY DELETE FROM kb_doc_shares x USING kb_docs d, kb_spaces s
      WHERE x.tenant_id = br_tenant() AND d.tenant_id = x.tenant_id AND d.id = x.doc_id
        AND s.tenant_id = d.tenant_id AND s.id = d.space_id AND s.kind = 'personal' AND s.owner_id = p_user
      RETURNING 'kb_doc'::text, x.doc_id;
    RETURN QUERY DELETE FROM kb_doc_shares x WHERE x.tenant_id = br_tenant() AND x.subject = 'user'
      AND x.subject_id = p_user RETURNING 'kb_doc'::text, x.doc_id;
    UPDATE bridges b SET revoked_at = now() WHERE b.tenant_id = br_tenant() AND b.owner_id = p_user AND b.revoked_at IS NULL;
    DELETE FROM "session" WHERE "userId" = p_user;
    UPDATE "invitation" i SET status = 'canceled' FROM "user" u
      WHERE i."organizationId" = br_tenant() AND lower(i.email) = lower(u.email)
        AND u.id = p_user AND i.status = 'pending';
    DELETE FROM kb_unanswered_questions WHERE tenant_id = br_tenant() AND asker_id = p_user;
    DELETE FROM agent_folder_items WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM agent_folders WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM sidebar_prefs WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;
