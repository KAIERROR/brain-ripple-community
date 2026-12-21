-- Revoking a Brain Bridge is final: once revoked_at has a value, an update can set it neither to NULL nor to another
-- time. NULL to a time is allowed, and so is writing the same value again: the API revokes with
-- coalesce(revoked_at, now()), which writes the old value on a second revoke. It holds for the app role, SECURITY
-- DEFINER functions (they set it only WHERE revoked_at IS NULL) and the owner of the table. A test that wants a
-- working Bridge after a revoke pairs a new one, or revokes in a transaction it rolls back.
CREATE FUNCTION br_bridge_revoked_final() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
      RAISE EXCEPTION 'a revoked Brain Bridge stays revoked' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_bridge_revoked_final() FROM PUBLIC;
CREATE TRIGGER bridges_revoked_final BEFORE UPDATE OF revoked_at ON bridges
  FOR EACH ROW EXECUTE FUNCTION br_bridge_revoked_final();
