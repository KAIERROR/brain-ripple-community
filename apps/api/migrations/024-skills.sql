
CREATE TABLE skills (
  id text NOT NULL CHECK (id ~ '^skl_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  owner_id text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  description text NOT NULL CHECK (length(description) BETWEEN 1 AND 1024),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
-- name_taken (contracts skills.ts): one name per owner, case-insensitive.
CREATE UNIQUE INDEX skills_owner_name ON skills (tenant_id, owner_id, lower(name));

-- Every create, update and restore keeps a row; a restore copies an old row into a new version.
CREATE TABLE skill_versions (
  tenant_id text NOT NULL,
  skill_id text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  description text NOT NULL CHECK (length(description) BETWEEN 1 AND 1024),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, skill_id, version),
  FOREIGN KEY (tenant_id, skill_id) REFERENCES skills(tenant_id, id) ON DELETE CASCADE
);

-- Installations. Agents cannot be deleted, so no cascade from agents.
CREATE TABLE agent_skills (
  tenant_id text NOT NULL,
  agent_id text NOT NULL,
  skill_id text NOT NULL,
  installed_by text NOT NULL,
  installed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, agent_id, skill_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id),
  FOREIGN KEY (tenant_id, skill_id) REFERENCES skills(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX agent_skills_skill ON agent_skills (tenant_id, skill_id);

-- ---- Row level security ----------------------------------------------------------
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['skills', 'skill_versions', 'agent_skills']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', relation);
  END LOOP;
END $$;

-- Skills: owner only. Owner and tenant cannot change (column grants).
GRANT SELECT, INSERT, DELETE ON skills TO brain_ripple_app;
GRANT UPDATE (name, description, body, version, updated_at) ON skills TO brain_ripple_app;
CREATE POLICY skill_owner ON skills TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_user() IS NOT NULL AND owner_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND br_user() IS NOT NULL AND owner_id = br_user());

-- Versions: append-only for the app (deleted only with the skill, by the cascade).
GRANT SELECT, INSERT ON skill_versions TO brain_ripple_app;
CREATE POLICY skill_version_owner ON skill_versions TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM skills s WHERE s.tenant_id = skill_versions.tenant_id
    AND s.id = skill_versions.skill_id AND s.owner_id = br_user()))
  WITH CHECK (tenant_id = br_tenant() AND created_by = br_user() AND EXISTS (SELECT FROM skills s
    WHERE s.tenant_id = skill_versions.tenant_id AND s.id = skill_versions.skill_id AND s.owner_id = br_user()));

-- Installations: both the skill and the Agent are the caller's own, and the Agent is a 幕僚 or personal Agent.
GRANT SELECT, INSERT, DELETE ON agent_skills TO brain_ripple_app;
CREATE POLICY agent_skill_owner ON agent_skills TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_user() IS NOT NULL
    AND EXISTS (SELECT FROM skills s WHERE s.tenant_id = agent_skills.tenant_id AND s.id = agent_skills.skill_id
      AND s.owner_id = br_user())
    AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = agent_skills.tenant_id AND a.id = agent_skills.agent_id
      AND a.owner_id = br_user() AND a.kind IN ('staff', 'personal')))
  WITH CHECK (tenant_id = br_tenant() AND installed_by = br_user()
    AND EXISTS (SELECT FROM skills s WHERE s.tenant_id = agent_skills.tenant_id AND s.id = agent_skills.skill_id
      AND s.owner_id = br_user())
    AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = agent_skills.tenant_id AND a.id = agent_skills.agent_id
      AND a.owner_id = br_user() AND a.kind IN ('staff', 'personal')));
