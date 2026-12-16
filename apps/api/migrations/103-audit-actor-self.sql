
CREATE FUNCTION br_audit_system_actions() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT ARRAY[
    'agent.position_change_expired',
    'agent.position_change_void',
    'decision_card.timed_out',
    'member.tier_change_expired',
    'member.tier_change_void',
    'message.removal_expired',
    'schedule.fired'
  ]::text[] $$;
REVOKE ALL ON FUNCTION br_audit_system_actions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_system_actions() TO brain_ripple_app;

DROP POLICY audit_tenant ON audit_records;
CREATE POLICY audit_read ON audit_records FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant());
CREATE POLICY audit_write ON audit_records FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND (
    actor_id IS NOT DISTINCT FROM br_user()
    OR (actor_id IS NULL AND action = ANY (br_audit_system_actions()))
  ));
