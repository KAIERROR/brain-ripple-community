-- A workspace-wide emergency stop also cancels the plans that wait for their owner to confirm them. Row security shows
-- a plan to its owner only, so the stop cannot do it as the person who pressed. Takes nothing and answers with ids and
-- owners (for the audit record and the notice), never with what a plan says.
CREATE FUNCTION br_cancel_proposed_plans() RETURNS TABLE (plan_id text, owner_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'tenant admin required' USING ERRCODE = '42501'; END IF;
    RETURN QUERY WITH open_cards AS MATERIALIZED (
      SELECT p.tenant_id, p.id FROM staff_plans p
        WHERE p.tenant_id = br_tenant()
        AND p.status = 'proposed'
        ORDER BY p.id FOR UPDATE
    )
    UPDATE staff_plans p SET status = 'cancelled', decided_at = now()
      FROM open_cards o WHERE p.tenant_id = o.tenant_id AND p.id = o.id
      RETURNING p.id, p.owner_id;
  END $$;
REVOKE ALL ON FUNCTION br_cancel_proposed_plans() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_cancel_proposed_plans() TO brain_ripple_app;

