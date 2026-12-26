-- 「停止」 also pauses schedules: in the same transaction as br_stop_mine / br_stop_tenant, and before them, every
-- schedule in the stop's scope that is still on is turned off with disabled_reason 'emergency_stop'. Only its owner turns
-- it back on (PATCH enabled: true; trigger schedule_update_guard of 111 refuses anyone else). Nothing turns it back on
-- by itself.
ALTER TABLE schedules DROP CONSTRAINT schedules_disabled_reason_check,
  ADD CONSTRAINT schedules_disabled_reason_check
    CHECK (disabled_reason IN ('by_person', 'completed', 'owner_lost_access', 'emergency_stop'));

-- Writes the pause. The person who pressed stop may not be the schedule's owner, and schedule_update_guard lets a
-- non-owner only turn a schedule off "by_person". This one statement runs as the system instead: the function-level
-- SET makes br_user() NULL only inside this function and is undone when it returns or fails. It is granted to no role;
-- br_stop_schedules below is the only way in, after its own checks. Keep it to this one UPDATE.
CREATE FUNCTION br_stop_schedules_apply(p_ids text[]) RETURNS TABLE (schedule_id text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET app.user_id = ''
  AS $$
  UPDATE schedules s SET enabled = false, disabled_reason = 'emergency_stop', updated_at = now()
   WHERE s.tenant_id = br_tenant() AND s.id = ANY (p_ids) AND s.enabled AND s.completed_at IS NULL
  RETURNING s.id
  $$;

-- The schedules a stop pauses, by id. mine: the ones I created and the ones an Agent I own runs (the same "mine" as
-- br_stop_mine); everyone: every schedule of the company (the core tier only, as the stop itself). Rows are locked in id
-- order before any task is: a firing locks its schedule row first too (schedules.ts dispatch), so the two never wait on
-- each other in a circle. NO KEY UPDATE, so the schedule_runs foreign keys are not held up.
CREATE FUNCTION br_stop_schedules(p_everyone boolean) RETURNS TABLE (schedule_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_ids text[];
  BEGIN
    IF br_user() IS NULL THEN RAISE EXCEPTION 'signed-in person required' USING ERRCODE = '42501'; END IF;
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'core tier required' USING ERRCODE = '42501'; END IF;
    IF p_everyone IS NULL THEN RAISE EXCEPTION 'scope required' USING ERRCODE = '22004'; END IF;
    WITH picked AS MATERIALIZED (
      SELECT s.id FROM schedules s
       WHERE s.tenant_id = br_tenant() AND s.enabled AND s.completed_at IS NULL
         AND (p_everyone OR s.owner_id = br_user() OR br_owns_agent(s.tenant_id, s.agent_id))
       ORDER BY s.id FOR NO KEY UPDATE)
    SELECT coalesce(array_agg(picked.id ORDER BY picked.id), '{}') INTO v_ids FROM picked;
    RETURN QUERY SELECT a.schedule_id FROM br_stop_schedules_apply(v_ids) a ORDER BY 1;
  END $$;

REVOKE ALL ON FUNCTION br_stop_schedules(boolean), br_stop_schedules_apply(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stop_schedules(boolean) TO brain_ripple_app;

