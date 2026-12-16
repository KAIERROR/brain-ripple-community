ALTER TABLE authz_sync DROP CONSTRAINT authz_sync_object_type_check;
ALTER TABLE authz_sync ADD CONSTRAINT authz_sync_object_type_check
  CHECK (object_type IN ('agent', 'channel', 'group', 'tenant', 'kb_space', 'kb_doc', 'org_unit', 'data_table'));

CREATE TABLE data_tables (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id text NOT NULL CHECK (id ~ '^dt_[A-Za-z0-9_-]{1,64}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  data_level text NOT NULL CHECK (data_level IN ('public', 'internal', 'confidential', 'secret')),
  scope text NOT NULL CHECK (scope IN ('personal', 'channel', 'tenant')),
  channel_id text,
  owner_id text NOT NULL CHECK (owner_id ~ '^usr_[A-Za-z0-9_-]{1,64}$'),
  created_by_agent text,
  archived boolean NOT NULL DEFAULT false,
  column_count int NOT NULL DEFAULT 0 CHECK (column_count BETWEEN 0 AND 30),
  row_count int NOT NULL DEFAULT 0 CHECK (row_count BETWEEN 0 AND 5000),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CHECK ((scope = 'channel') = (channel_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels(tenant_id, id),
  FOREIGN KEY (tenant_id, created_by_agent) REFERENCES agents(tenant_id, id)
);
-- data_level is in the key so a name conflict only ever points at a table the writer can read: without it, 23505
-- told an outer member the name of a secret table.
CREATE UNIQUE INDEX data_tables_active_name ON data_tables
  (tenant_id, scope, coalesce(channel_id, ''), (CASE WHEN scope = 'personal' THEN owner_id ELSE '' END), data_level,
   lower(name))
  WHERE NOT archived;

CREATE FUNCTION br_dt_valid_options(p_kind text, p_options jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE
    WHEN p_kind <> 'select' THEN p_options IS NULL
    WHEN jsonb_typeof(p_options) IS DISTINCT FROM 'object' THEN false
    WHEN jsonb_typeof(p_options->'choices') IS DISTINCT FROM 'array' THEN false
    ELSE (p_options - 'choices') = '{}'::jsonb AND jsonb_array_length(p_options->'choices') <= 50
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(p_options->'choices') AS choice(value)
        WHERE jsonb_typeof(value) <> 'string' OR length(value #>> '{}') > 40)
  END $$;
REVOKE ALL ON FUNCTION br_dt_valid_options(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dt_valid_options(text, jsonb) TO brain_ripple_app;

CREATE TABLE data_table_columns (
  tenant_id text NOT NULL,
  table_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^dc_[A-Za-z0-9_-]{1,64}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  kind text NOT NULL CHECK (kind IN ('text', 'number', 'date', 'checkbox', 'select', 'person', 'url')),
  options jsonb CHECK (br_dt_valid_options(kind, options)),
  position int NOT NULL,
  required boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, table_id) REFERENCES data_tables(tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX data_table_columns_name ON data_table_columns (tenant_id, table_id, lower(name));

CREATE TABLE data_table_rows (
  tenant_id text NOT NULL,
  table_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^drw_[A-Za-z0-9_-]{1,64}$'),
  cells jsonb NOT NULL CHECK (jsonb_typeof(cells) = 'object' AND pg_column_size(cells) <= 16384),
  version int NOT NULL CHECK (version > 0),
  created_by text NOT NULL CHECK (created_by ~ '^usr_[A-Za-z0-9_-]{1,64}$'),
  updated_by text NOT NULL CHECK (updated_by ~ '^usr_[A-Za-z0-9_-]{1,64}$'),
  updated_by_agent text CHECK (updated_by_agent ~ '^agt_[A-Za-z0-9_-]{1,64}$'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, table_id) REFERENCES data_tables(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, updated_by_agent) REFERENCES agents(tenant_id, id)
);
CREATE INDEX data_table_rows_by_table ON data_table_rows (tenant_id, table_id, id);

CREATE FUNCTION br_dt_visible(p_tenant text, p_level text, p_scope text, p_channel text, p_owner text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(p_tenant = br_tenant()
    AND br_data_level_rank(p_level) <= br_data_level_rank(br_tier_max_level(br_tier()))
    AND CASE p_scope
      WHEN 'personal' THEN p_owner = br_user()
      WHEN 'channel' THEN br_channel_role(p_tenant, p_channel) IS NOT NULL
      WHEN 'tenant' THEN true
      ELSE false
    END, false) $$;

CREATE FUNCTION br_dt_can_read(p_tenant text, p_table text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM data_tables t
    WHERE t.tenant_id = p_tenant AND t.id = p_table AND NOT t.archived
      AND br_dt_visible(t.tenant_id, t.data_level, t.scope, t.channel_id, t.owner_id)) $$;

CREATE FUNCTION br_dt_can_write(p_tenant text, p_table text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM data_tables t
    WHERE t.tenant_id = p_tenant AND t.id = p_table AND br_dt_can_read(p_tenant, p_table)
      AND br_tier() <> 'guest' AND (t.scope <> 'tenant' OR t.owner_id = br_user() OR br_tier() = 'core')) $$;

REVOKE ALL ON FUNCTION br_dt_visible(text, text, text, text, text), br_dt_can_read(text, text),
  br_dt_can_write(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dt_visible(text, text, text, text, text), br_dt_can_read(text, text),
  br_dt_can_write(text, text) TO brain_ripple_app;

CREATE FUNCTION br_dt_stamp_table() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.updated_at := clock_timestamp();
    IF TG_OP = 'INSERT' THEN
      NEW.owner_id := br_user();
      NEW.created_at := NEW.updated_at;
    ELSE
      IF br_data_level_rank(NEW.data_level) < br_data_level_rank(OLD.data_level)
          AND br_tier() IS DISTINCT FROM 'core' THEN
        RAISE EXCEPTION 'only a core member may lower a table''s data level' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF (TG_OP = 'INSERT' OR NEW.data_level IS DISTINCT FROM OLD.data_level)
        AND NOT br_dt_visible(NEW.tenant_id, NEW.data_level, NEW.scope, NEW.channel_id, NEW.owner_id) THEN
      RAISE EXCEPTION 'table scope or data level exceeds the writer''s access' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dt_stamp_table() FROM PUBLIC;
CREATE TRIGGER data_tables_stamp BEFORE INSERT OR UPDATE ON data_tables
  FOR EACH ROW EXECUTE FUNCTION br_dt_stamp_table();

CREATE FUNCTION br_dt_stamp_row() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.updated_at := clock_timestamp();
    NEW.updated_by := br_user();
    IF TG_OP = 'INSERT' THEN
      NEW.version := 1;
      NEW.created_at := NEW.updated_at;
      NEW.created_by := NEW.updated_by;
    ELSE
      NEW.version := OLD.version + 1;
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dt_stamp_row() FROM PUBLIC;
CREATE TRIGGER data_table_rows_stamp BEFORE INSERT OR UPDATE ON data_table_rows
  FOR EACH ROW EXECUTE FUNCTION br_dt_stamp_row();

-- Updating the parent's counts serializes concurrent inserts into the same table.
CREATE FUNCTION br_dt_count_children() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' THEN
      IF TG_RELID = 'public.data_table_columns'::regclass THEN
        UPDATE data_tables SET column_count = column_count + 1
          WHERE tenant_id = NEW.tenant_id AND id = NEW.table_id AND column_count < 30;
        IF NOT FOUND THEN RAISE EXCEPTION 'table_columns_full' USING ERRCODE = '23514'; END IF;
      ELSE
        UPDATE data_tables SET row_count = row_count + 1
          WHERE tenant_id = NEW.tenant_id AND id = NEW.table_id AND row_count < 5000;
        IF NOT FOUND THEN RAISE EXCEPTION 'table_full' USING ERRCODE = '23514'; END IF;
      END IF;
    ELSIF TG_RELID = 'public.data_table_columns'::regclass THEN
      UPDATE data_tables SET column_count = column_count - 1
        WHERE tenant_id = OLD.tenant_id AND id = OLD.table_id;
      UPDATE data_table_rows SET cells = cells - OLD.id, updated_by_agent = NULL
        WHERE tenant_id = OLD.tenant_id AND table_id = OLD.table_id AND cells ? OLD.id;
    ELSE
      UPDATE data_tables SET row_count = row_count - 1
        WHERE tenant_id = OLD.tenant_id AND id = OLD.table_id;
    END IF;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_dt_count_children() FROM PUBLIC;
CREATE TRIGGER data_table_columns_count AFTER INSERT OR DELETE ON data_table_columns
  FOR EACH ROW EXECUTE FUNCTION br_dt_count_children();
CREATE TRIGGER data_table_rows_count AFTER INSERT OR DELETE ON data_table_rows
  FOR EACH ROW EXECUTE FUNCTION br_dt_count_children();

CREATE FUNCTION br_dt_mark_authz_pending() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_authz_mark_pending(NEW.tenant_id, 'data_table', NEW.id);
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_dt_mark_authz_pending() FROM PUBLIC;
CREATE TRIGGER data_tables_authz_insert AFTER INSERT ON data_tables
  FOR EACH ROW EXECUTE FUNCTION br_dt_mark_authz_pending();
CREATE TRIGGER data_tables_authz_update AFTER UPDATE OF data_level, archived ON data_tables
  FOR EACH ROW WHEN (OLD.data_level IS DISTINCT FROM NEW.data_level OR OLD.archived IS DISTINCT FROM NEW.archived)
  EXECUTE FUNCTION br_dt_mark_authz_pending();

CREATE FUNCTION br_authz_data_table(p_table text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('scope', scope, 'channel_id', channel_id, 'owner_id', owner_id, 'level', data_level)
    FROM data_tables WHERE tenant_id = br_tenant() AND id = p_table AND NOT archived $$;
REVOKE ALL ON FUNCTION br_authz_data_table(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_authz_data_table(text) TO brain_ripple_sync;

ALTER TABLE data_tables ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_tables FORCE ROW LEVEL SECURITY;
ALTER TABLE data_table_columns ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_table_columns FORCE ROW LEVEL SECURITY;
ALTER TABLE data_table_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_table_rows FORCE ROW LEVEL SECURITY;

CREATE POLICY data_tables_select ON data_tables FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dt_visible(tenant_id, data_level, scope, channel_id, owner_id));
CREATE POLICY data_tables_insert ON data_tables FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_dt_visible(tenant_id, data_level, scope, channel_id, owner_id)
    AND owner_id = br_user() AND br_tier() <> 'guest');
CREATE POLICY data_tables_update ON data_tables FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dt_can_write(tenant_id, id))
  WITH CHECK (tenant_id = br_tenant() AND br_dt_visible(tenant_id, data_level, scope, channel_id, owner_id));

CREATE POLICY data_table_columns_select ON data_table_columns FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dt_can_read(tenant_id, table_id));
CREATE POLICY data_table_columns_write ON data_table_columns FOR ALL TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dt_can_write(tenant_id, table_id))
  WITH CHECK (tenant_id = br_tenant() AND br_dt_can_write(tenant_id, table_id));
CREATE POLICY data_table_rows_select ON data_table_rows FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dt_can_read(tenant_id, table_id));
CREATE POLICY data_table_rows_write ON data_table_rows FOR ALL TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dt_can_write(tenant_id, table_id))
  WITH CHECK (tenant_id = br_tenant() AND br_dt_can_write(tenant_id, table_id));

REVOKE ALL ON data_tables, data_table_columns, data_table_rows FROM PUBLIC, brain_ripple_knowledge;
GRANT SELECT ON data_tables, data_table_columns, data_table_rows TO brain_ripple_app;
GRANT INSERT (tenant_id, id, name, description, data_level, scope, channel_id, created_by_agent),
  UPDATE (name, description, data_level, archived) ON data_tables TO brain_ripple_app;
GRANT INSERT (tenant_id, table_id, id, name, kind, options, position, required),
  UPDATE (name, kind, options, position, required), DELETE ON data_table_columns TO brain_ripple_app;
GRANT INSERT (tenant_id, table_id, id, cells, updated_by_agent), UPDATE (cells, updated_by_agent), DELETE
  ON data_table_rows TO brain_ripple_app;
