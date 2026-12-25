-- The app adds audit records and reads two of their columns itself: tenant_id and seq, the newest number that a schedule
-- starts from. It reads the rest through functions, one for each purpose, each with its own check.
--
-- The order matters: REVOKE of the table's SELECT also takes back SELECT of its columns, so the two columns come after it.
REVOKE SELECT ON audit_records FROM brain_ripple_app;
GRANT SELECT (tenant_id, seq) ON audit_records TO brain_ripple_app;

-- The number and hash of the newest audit record of the current tenant (app.tenant_id), for the record that comes next;
-- no row when the tenant has none. It asks for no person: sweeps and the sign-in steps write records too.
--
-- VOLATILE, so each call reads with its own snapshot. The writer takes the tenant's lock in one statement and calls this in
-- the next, so it reads what the transaction that held the lock before has committed.
CREATE FUNCTION br_audit_last_record() RETURNS TABLE (seq bigint, hash text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  #variable_conflict use_column
  BEGIN
    IF br_tenant() IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY SELECT a.seq, a.hash FROM audit_records a WHERE a.tenant_id = br_tenant() ORDER BY a.seq DESC LIMIT 1;
  END $$;
REVOKE ALL ON FUNCTION br_audit_last_record() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_last_record() TO brain_ripple_app;
