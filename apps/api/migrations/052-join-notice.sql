CREATE TABLE notice_acceptances (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 40),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, version, accepted_at)
);
ALTER TABLE notice_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE notice_acceptances FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON notice_acceptances TO brain_ripple_app;
CREATE POLICY notice_acceptance_own ON notice_acceptances TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_user() IS NOT NULL AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND br_user() IS NOT NULL AND user_id = br_user());
