CREATE TABLE audit_records (
  id text NOT NULL,
  tenant_id text NOT NULL REFERENCES tenants(id),
  seq bigint NOT NULL CHECK (seq > 0),
  actor_id text,
  action text NOT NULL,
  object_id text,
  metadata jsonb NOT NULL,
  recorded_at timestamptz(3) NOT NULL,
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, seq),
  UNIQUE (tenant_id, id)
);
CREATE TABLE audit_daily_digests (
  tenant_id text NOT NULL REFERENCES tenants(id),
  cutoff text NOT NULL,
  count integer NOT NULL CHECK (count >= 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, cutoff)
);

ALTER TABLE audit_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_records FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_daily_digests ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_daily_digests FORCE ROW LEVEL SECURITY;

CREATE POLICY audit_tenant ON audit_records TO brain_ripple_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''));
CREATE POLICY audit_operator_read ON audit_records FOR SELECT TO CURRENT_USER
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''));
CREATE POLICY digest_tenant ON audit_daily_digests FOR SELECT TO brain_ripple_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''));
CREATE POLICY digest_operator ON audit_daily_digests TO CURRENT_USER
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''));

REVOKE ALL ON audit_records, audit_daily_digests FROM PUBLIC, brain_ripple_app;
GRANT SELECT, INSERT ON audit_records TO brain_ripple_app;
GRANT SELECT ON audit_daily_digests TO brain_ripple_app;
