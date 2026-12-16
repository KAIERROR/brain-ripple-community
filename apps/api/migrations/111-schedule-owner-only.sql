
CREATE FUNCTION br_schedule_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF public.br_user() IS NULL OR public.br_user() = OLD.owner_id THEN
    RETURN NEW;
  END IF;
  IF NOT OLD.enabled OR NEW.enabled OR NEW.disabled_reason IS DISTINCT FROM 'by_person'
      OR (to_jsonb(NEW) - ARRAY['enabled', 'disabled_reason', 'updated_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['enabled', 'disabled_reason', 'updated_at']) THEN
    RAISE EXCEPTION 'only a schedule''s owner changes it; others may only turn it off' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION br_schedule_update_guard() FROM PUBLIC;
CREATE TRIGGER schedule_update_guard BEFORE UPDATE ON schedules
FOR EACH ROW EXECUTE FUNCTION br_schedule_update_guard();

CREATE POLICY schedule_insert_company ON schedules AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR EXISTS (SELECT FROM agents a
    WHERE a.tenant_id = schedules.tenant_id AND a.id = schedules.agent_id AND (a.kind = 'team') = schedules.company)));

CREATE POLICY schedule_run_insert_executor ON schedule_runs AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR EXISTS (SELECT FROM schedules s
    WHERE s.tenant_id = schedule_runs.tenant_id AND s.id = schedule_runs.schedule_id
      AND s.owner_id = schedule_runs.executor_id)));

CREATE POLICY schedule_run_insert_self ON schedule_runs AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR executor_id = br_user()));
CREATE POLICY schedule_run_update_owner ON schedule_runs AS RESTRICTIVE FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (br_user() IS NULL OR EXISTS (SELECT FROM schedules s
    WHERE s.tenant_id = schedule_runs.tenant_id AND s.id = schedule_runs.schedule_id AND s.owner_id = br_user())))
  WITH CHECK (tenant_id = br_tenant() AND (br_user() IS NULL OR EXISTS (SELECT FROM schedules s
    WHERE s.tenant_id = schedule_runs.tenant_id AND s.id = schedule_runs.schedule_id AND s.owner_id = br_user())));

CREATE POLICY schedule_delete_owner ON schedules AS RESTRICTIVE FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (br_user() IS NULL OR owner_id = br_user()));
