CREATE TABLE core_tier_changes (
  id text PRIMARY KEY CHECK (id ~ '^tch_[a-f0-9]{32}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  target_id text NOT NULL REFERENCES "user"(id),
  requested_by text NOT NULL REFERENCES "user"(id),
  kind text NOT NULL CHECK (kind IN ('downgrade', 'remove')),
  to_tier text CHECK (to_tier IN ('inner', 'outer', 'guest')),
  status text NOT NULL CHECK (status IN
    ('pending_confirmation', 'cooling_down', 'confirmed', 'rejected', 'withdrawn', 'expired', 'void')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz,
  effective_at timestamptz,
  resolved_at timestamptz,
  resolved_by text,
  CHECK (target_id <> requested_by),
  CHECK ((kind = 'remove') = (to_tier IS NULL)),
  CHECK ((expires_at IS NULL) <> (effective_at IS NULL))
);
CREATE UNIQUE INDEX core_tier_changes_active_target ON core_tier_changes (tenant_id, target_id)
  WHERE status IN ('pending_confirmation', 'cooling_down');
CREATE INDEX core_tier_changes_active_tenant ON core_tier_changes (tenant_id, created_at)
  WHERE status IN ('pending_confirmation', 'cooling_down');

ALTER TABLE core_tier_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_tier_changes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core_tier_changes FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON core_tier_changes TO brain_ripple_app;
CREATE POLICY core_tier_changes_access ON core_tier_changes TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (br_user() IS NULL OR br_is_admin()))
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR br_is_admin()));

CREATE FUNCTION br_core_tier_change_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT tenant_id FROM core_tier_changes
    WHERE status IN ('pending_confirmation', 'cooling_down') $$;
REVOKE ALL ON FUNCTION br_core_tier_change_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_core_tier_change_tenants() TO brain_ripple_app;

CREATE FUNCTION br_core_tier_tenure() RETURNS TABLE (user_id text, updated_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT t.user_id, t.updated_at FROM member_tiers t
    JOIN "member" m ON m."organizationId" = t.tenant_id AND m."userId" = t.user_id
    WHERE t.tenant_id = br_tenant() AND t.tier = 'core' AND (br_user() IS NULL OR br_is_admin())
    ORDER BY t.user_id $$;
REVOKE ALL ON FUNCTION br_core_tier_tenure() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_core_tier_tenure() TO brain_ripple_app;
