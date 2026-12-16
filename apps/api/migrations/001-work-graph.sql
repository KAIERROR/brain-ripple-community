CREATE TABLE tenants (
  id text PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE goals (
  title text NOT NULL, description text NOT NULL, owner_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('proposed','active','reassessing','superseded','stopped'))
);
CREATE TABLE spaces (
  name text NOT NULL, description text NOT NULL,
  status text NOT NULL CHECK (status IN ('active','archived'))
);
CREATE TABLE work_items (
  title text NOT NULL, description text NOT NULL, owner_id text NOT NULL,
  space_id text, goal_id text, due_at timestamptz,
  status text NOT NULL CHECK (status IN ('open','in_progress','waiting','in_review','done','cancelled'))
);
CREATE TABLE waits (
  work_item_id text NOT NULL, waiting_on_user_id text, external_description text, reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting','resolved','cancelled')),
  CHECK ((waiting_on_user_id IS NULL) <> (external_description IS NULL))
);
CREATE TABLE decisions (
  title text NOT NULL, context text NOT NULL, decision text NOT NULL, decided_by text NOT NULL,
  space_id text, superseded_by text,
  status text NOT NULL CHECK (status IN ('proposed','decided','superseded','withdrawn')),
  CHECK ((status = 'superseded') = (superseded_by IS NOT NULL))
);
CREATE TABLE sources (kind text NOT NULL, uri text NOT NULL, title text NOT NULL);
CREATE TABLE run_records (
  actor text NOT NULL, work_item_id text, summary text NOT NULL, result text NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded','failed','cancelled'))
);
CREATE TABLE events (
  id text NOT NULL,
  tenant_id text NOT NULL REFERENCES tenants(id),
  object_type text NOT NULL, object_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('created','status_changed','updated')),
  actor_id text NOT NULL, payload jsonb NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['goals','spaces','work_items','waits','decisions','sources','run_records']
  LOOP
    EXECUTE format('ALTER TABLE %I
      ADD COLUMN id text NOT NULL,
      ADD COLUMN tenant_id text NOT NULL REFERENCES tenants(id),
      ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN created_by text NOT NULL,
      ADD PRIMARY KEY (tenant_id,id)', relation);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO brain_ripple_app', relation);
  END LOOP;

  FOREACH relation IN ARRAY ARRAY['tenants','goals','spaces','work_items','waits','decisions','sources','run_records','events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO brain_ripple_app USING (%I = nullif(current_setting(''app.tenant_id'', true), ''''))', relation,
      CASE WHEN relation = 'tenants' THEN 'id' ELSE 'tenant_id' END);
  END LOOP;
END $$;

-- Seed permissions are scoped to the database owner that executes migrations.
CREATE POLICY tenant_seed ON tenants TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY space_seed ON spaces TO CURRENT_USER USING (true) WITH CHECK (true);
GRANT SELECT ON tenants TO brain_ripple_app;
GRANT SELECT, INSERT ON events TO brain_ripple_app;

ALTER TABLE work_items ADD FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id,id);
ALTER TABLE work_items ADD FOREIGN KEY (tenant_id, goal_id) REFERENCES goals(tenant_id,id);
ALTER TABLE waits ADD FOREIGN KEY (tenant_id, work_item_id) REFERENCES work_items(tenant_id,id);
ALTER TABLE decisions ADD FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id,id);
ALTER TABLE decisions ADD FOREIGN KEY (tenant_id, superseded_by) REFERENCES decisions(tenant_id,id);
ALTER TABLE decisions ADD CHECK (id <> superseded_by);
ALTER TABLE run_records ADD FOREIGN KEY (tenant_id, work_item_id) REFERENCES work_items(tenant_id,id);
CREATE INDEX work_items_status ON work_items (tenant_id,status,id);
CREATE INDEX work_items_owner ON work_items (tenant_id,owner_id,id);
CREATE INDEX decisions_status ON decisions (tenant_id,status,id);
CREATE INDEX decisions_owner ON decisions (tenant_id,decided_by,id);
CREATE INDEX events_object ON events (tenant_id,object_type,object_id,occurred_at,id);
