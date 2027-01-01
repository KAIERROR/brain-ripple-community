-- Who may archive a shared table, change its data level or remove one of its columns: the table's creator, an owner of
-- its channel, or a core member who can see it. Everyone else who may write the table (br_dt_can_write) still renames and
-- describes it, adds and changes columns, and adds, changes and deletes rows.
-- Triggers, not policies: an update policy cannot compare the old row with the new one, and a delete policy skips the row
-- without an error, which a caller cannot tell from a column that does not exist.
CREATE FUNCTION br_dt_can_manage(p_tenant text, p_table text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM data_tables t
    WHERE t.tenant_id = p_tenant AND t.id = p_table AND br_dt_can_write(p_tenant, p_table)
      AND (t.owner_id = br_user() OR br_tier() = 'core'
        OR (t.scope = 'channel' AND br_channel_role(t.tenant_id, t.channel_id) = 'owner'))) $$;
REVOKE ALL ON FUNCTION br_dt_can_manage(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dt_can_manage(text, text) TO brain_ripple_app;

CREATE FUNCTION br_dt_guard_manage() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_dt_can_manage(OLD.tenant_id, OLD.id) THEN
      RAISE EXCEPTION 'only the table''s creator, a channel owner or a core member may archive it or change its data level'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dt_guard_manage() FROM PUBLIC;
CREATE TRIGGER data_tables_manage BEFORE UPDATE ON data_tables
  FOR EACH ROW WHEN (OLD.archived IS DISTINCT FROM NEW.archived OR OLD.data_level IS DISTINCT FROM NEW.data_level)
  EXECUTE FUNCTION br_dt_guard_manage();

-- Definer, so that a table hidden by row security still counts as there. When the table itself is being deleted, its
-- columns go with it (129 ON DELETE CASCADE) and the table is already gone here; the app role cannot delete tables.
CREATE FUNCTION br_dt_guard_column_removal() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF EXISTS (SELECT FROM data_tables WHERE tenant_id = OLD.tenant_id AND id = OLD.table_id)
        AND NOT br_dt_can_manage(OLD.tenant_id, OLD.table_id) THEN
      RAISE EXCEPTION 'only the table''s creator, a channel owner or a core member may remove a column'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END $$;
REVOKE ALL ON FUNCTION br_dt_guard_column_removal() FROM PUBLIC;
CREATE TRIGGER data_table_columns_manage BEFORE DELETE ON data_table_columns
  FOR EACH ROW EXECUTE FUNCTION br_dt_guard_column_removal();

