-- at most 200 unarchived shared tables per workspace. The app role cannot count them (RLS shows each person only
-- the tables they can read), so a definer trigger counts the whole workspace. The advisory lock serializes concurrent
-- creates in one workspace so two of them cannot both see 199. Archived tables never come back through the app role
-- (the update policy needs br_dt_can_write, which needs an unarchived table), so only INSERT needs the check.
CREATE FUNCTION br_dt_limit_tables() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('br_dt_tables:' || NEW.tenant_id, 0));
    IF (SELECT count(*) FROM data_tables WHERE tenant_id = NEW.tenant_id AND NOT archived) >= 200 THEN
      RAISE EXCEPTION 'too_many_tables' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dt_limit_tables() FROM PUBLIC;
CREATE TRIGGER data_tables_limit BEFORE INSERT ON data_tables
  FOR EACH ROW EXECUTE FUNCTION br_dt_limit_tables();
