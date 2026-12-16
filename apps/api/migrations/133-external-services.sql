CREATE TABLE tenant_external_services (
  tenant_id text PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  web_search boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- FORCE like every other table (rls-catalog). The admin command writes it as the migration role, which is a superuser
-- with BYPASSRLS (infra/deploy/roles.sql); the app only reads its own tenant's row and has no write right.
ALTER TABLE tenant_external_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_external_services FORCE ROW LEVEL SECURITY;
REVOKE ALL ON tenant_external_services FROM PUBLIC;
GRANT SELECT ON tenant_external_services TO brain_ripple_app;
CREATE POLICY external_services_read ON tenant_external_services FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant());
