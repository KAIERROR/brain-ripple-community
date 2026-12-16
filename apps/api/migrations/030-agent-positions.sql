
-- `position_tier`: POSITION is SQL syntax (POSITION(a IN b)), so the column carries a suffix.
ALTER TABLE agents ADD COLUMN position_tier text CHECK (position_tier IN ('core', 'inner', 'outer', 'guest'));
ALTER TABLE agents ADD COLUMN channel_scope_id text;
ALTER TABLE agents ADD CONSTRAINT agents_position_team CHECK (position_tier IS NULL OR kind = 'team');
ALTER TABLE agents ADD CONSTRAINT agents_channel_scope_team CHECK (channel_scope_id IS NULL OR kind = 'team');
-- Same tenant only (N-1): the key includes tenant_id.
ALTER TABLE agents ADD CONSTRAINT agents_channel_scope_fkey
  FOREIGN KEY (tenant_id, channel_scope_id) REFERENCES channels(tenant_id, id);

-- The snapshot authz-sync pushes. position and channel_scope_id are new; open_to_outer stays for the migration.
CREATE OR REPLACE FUNCTION br_authz_agent(p_agent text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('owner_id',
          (SELECT m."userId" FROM "member" m WHERE m."organizationId" = a.tenant_id AND m."userId" = a.owner_id),
          'kind', a.kind, 'position', a.position_tier, 'channel_scope_id', a.channel_scope_id,
          'open_to_outer', a.open_to_outer, 'guest_ask', a.guest_ask,
          'grants', coalesce((SELECT jsonb_agg(jsonb_build_object('subject', g.subject, 'subject_id', g.subject_id, 'level', g.level)
            ORDER BY g.subject, g.subject_id) FROM agent_grants g WHERE g.tenant_id = a.tenant_id AND g.agent_id = a.id), '[]'::jsonb),
          'excluded', coalesce((SELECT jsonb_agg(jsonb_build_object('subject', x.subject, 'subject_id', x.subject_id)
            ORDER BY x.subject, x.subject_id) FROM agent_exclusions x WHERE x.tenant_id = a.tenant_id AND x.agent_id = a.id), '[]'::jsonb))
        FROM agents a WHERE a.tenant_id = br_tenant() AND a.id = p_agent $$;

-- A channel-only agent also waits for its channel's member list to be confirmed in OpenFGA.
CREATE OR REPLACE FUNCTION br_authz_unsynced_agents() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT a.id FROM agents a WHERE a.tenant_id = br_tenant() AND a.kind = 'team' AND (
          EXISTS (SELECT FROM authz_sync s WHERE s.tenant_id = a.tenant_id AND s.object_type = 'agent'
            AND s.object_id = a.id AND s.synced_version < s.version)
          OR EXISTS (SELECT FROM authz_sync s WHERE s.tenant_id = a.tenant_id AND s.object_type = 'tenant'
            AND s.object_id = a.tenant_id AND s.synced_version < s.version)
          OR EXISTS (SELECT FROM authz_sync s WHERE s.tenant_id = a.tenant_id AND s.object_type = 'channel'
            AND s.object_id = a.channel_scope_id AND s.synced_version < s.version)
          OR EXISTS (SELECT FROM agent_grants g JOIN authz_sync s ON s.tenant_id = g.tenant_id
              AND s.synced_version < s.version AND g.subject IN ('channel', 'group') AND s.object_type = g.subject
              AND s.object_id = g.subject_id
            WHERE g.tenant_id = a.tenant_id AND g.agent_id = a.id)
          OR EXISTS (SELECT FROM agent_exclusions x JOIN authz_sync s ON s.tenant_id = x.tenant_id
              AND s.synced_version < s.version AND x.subject = 'group' AND s.object_type = 'group'
              AND s.object_id = x.subject_id
            WHERE x.tenant_id = a.tenant_id AND x.agent_id = a.id)) $$;

CREATE FUNCTION br_agent_positions(p_agents text[]) RETURNS TABLE (id text, kind text, owner_id text, position_tier text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT a.id, a.kind, a.owner_id, a.position_tier FROM agents a
        WHERE a.tenant_id = br_tenant() AND a.id = ANY (p_agents) ORDER BY a.id $$;
REVOKE ALL ON FUNCTION br_agent_positions(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_agent_positions(text[]) TO brain_ripple_app;

GRANT UPDATE (position_tier, channel_scope_id) ON agents TO brain_ripple_app;

ALTER TABLE core_tier_changes ADD COLUMN subject text NOT NULL DEFAULT 'user' CHECK (subject IN ('user', 'agent'));
ALTER TABLE core_tier_changes ADD COLUMN from_tier text CHECK (from_tier IN ('core', 'inner', 'outer', 'guest'));
ALTER TABLE core_tier_changes ADD COLUMN from_channel_scope_id text;
ALTER TABLE core_tier_changes ADD COLUMN to_channel_scope_id text;
ALTER TABLE core_tier_changes DROP CONSTRAINT core_tier_changes_target_id_fkey;
ALTER TABLE core_tier_changes DROP CONSTRAINT core_tier_changes_kind_check;
ALTER TABLE core_tier_changes DROP CONSTRAINT core_tier_changes_to_tier_check;
ALTER TABLE core_tier_changes ADD CONSTRAINT core_tier_changes_kind_check
  CHECK (kind IN ('downgrade', 'remove', 'promote', 'scope'));
ALTER TABLE core_tier_changes ADD CONSTRAINT core_tier_changes_to_tier_check
  CHECK (to_tier IN ('core', 'inner', 'outer', 'guest'));
ALTER TABLE core_tier_changes DROP CONSTRAINT core_tier_changes_check1;
ALTER TABLE core_tier_changes ADD CONSTRAINT core_tier_changes_remove_tier
  CHECK (kind = 'scope' OR (kind = 'remove') = (to_tier IS NULL));
ALTER TABLE core_tier_changes ADD CONSTRAINT core_tier_changes_subject_shape CHECK (
  (subject = 'user' AND kind IN ('downgrade', 'remove') AND target_id ~ '^usr_' AND (to_tier IS NULL OR to_tier <> 'core')
    AND from_channel_scope_id IS NULL AND to_channel_scope_id IS NULL)
  OR (subject = 'agent' AND kind = 'promote' AND target_id ~ '^agt_' AND to_tier IS NOT NULL AND effective_at IS NULL
    AND from_channel_scope_id IS NULL AND to_channel_scope_id IS NULL)
  OR (subject = 'agent' AND kind = 'scope' AND target_id ~ '^agt_' AND from_tier IS NULL AND to_tier IS NULL
    AND from_channel_scope_id IS NOT NULL AND effective_at IS NULL));
-- The user FK is now a trigger, so agent rows can live in the same table.
CREATE FUNCTION br_core_tier_changes_target() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.subject = 'user' AND NOT EXISTS (SELECT FROM "user" u WHERE u.id = NEW.target_id) THEN
    RAISE EXCEPTION 'tier change target is not a user' USING ERRCODE = '23503';
  END IF;
  IF NEW.subject = 'agent' AND NOT EXISTS (SELECT FROM agents a WHERE a.tenant_id = NEW.tenant_id
      AND a.id = NEW.target_id AND a.kind = 'team') THEN
    RAISE EXCEPTION 'tier change target is not a company agent' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER core_tier_changes_target BEFORE INSERT OR UPDATE OF target_id, subject ON core_tier_changes
  FOR EACH ROW EXECUTE FUNCTION br_core_tier_changes_target();

CREATE TABLE d1_review (
  id text PRIMARY KEY CHECK (id ~ '^rvw_[a-f0-9]{32}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  agent_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('approve_grant', 'channel_grant', 'role_grant', 'widened')),
  subject text NOT NULL CHECK (subject IN ('user', 'group', 'channel', 'role')),
  subject_id text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 80),
  level text NOT NULL CHECK (level IN ('ask', 'assign', 'approve')),
  -- widened: the old level (null = none). Others: null.
  old_level text CHECK (old_level IN ('ask', 'assign', 'approve')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'dropped')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at timestamptz,
  decided_by text,
  rule text CHECK (rule IN ('approve_by_tier', 'assign_by_tier', 'extra_assign', 'outer_ask', 'scope_ask', 'guest_ask', 'extra_ask')),
  tier text CHECK (tier IN ('core', 'inner', 'outer', 'guest')),
  group_key text CHECK (group_key ~ '^[a-z_]+:(core|inner|outer|guest)$'),
  remedy jsonb,
  batch_id text CHECK (batch_id ~ '^bat_[a-f0-9]{32}$'),
  CHECK (kind = 'widened' OR (rule IS NULL AND group_key IS NULL AND remedy IS NULL)),
  CHECK (remedy IS NULL OR status = 'dropped'),
  UNIQUE (tenant_id, agent_id, kind, subject, subject_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id)
);
CREATE INDEX d1_review_groups ON d1_review (tenant_id, group_key) WHERE status = 'pending' AND group_key IS NOT NULL;
ALTER TABLE d1_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE d1_review FORCE ROW LEVEL SECURITY;
REVOKE ALL ON d1_review FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON d1_review TO brain_ripple_app;
CREATE POLICY d1_review_core ON d1_review TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (br_user() IS NULL OR br_is_admin()))
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR br_is_admin()));
