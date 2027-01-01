-- The app adds audit records and reads two of their columns itself, tenant_id and seq, to find the newest number of a tenant.
-- It reads the rest through functions, one for each purpose, each with its own check. Row security does not
-- narrow what these functions read, so each one that reads records compares the tenant (app.tenant_id) itself, and refuses
-- when there is none. The app does not read the daily digests.
--
-- The errors of the functions are fixed sentences: they name no company, person, record or action.
--
-- plan_cache_mode = force_custom_plan is on the functions that read a range of records: their best plan depends on the values
-- of the call, that is, on the company or on how far back a number or a time reaches. Without it, a connection may keep one plan
-- and use it for every later call, also for another company. br_audit_place does not have it: it takes one record only, and one
-- request may call it many times, so planning each call anew would be a fixed cost.
--
-- The order matters: REVOKE of the table's SELECT also takes back SELECT of its columns, so the two columns come after it.
REVOKE SELECT ON audit_records FROM brain_ripple_app;
GRANT SELECT (tenant_id, seq) ON audit_records TO brain_ripple_app;
REVOKE SELECT ON audit_daily_digests FROM brain_ripple_app;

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

-- The actions whose records br_audit_records_page gives the content of. The same list as shownAuditActions
-- (packages/audit/src/visibility.ts); a new shown action goes into both.
CREATE FUNCTION br_audit_shown_actions() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT ARRAY[
    'auth.login', 'auth.logout', 'auth.login_failed', 'goal.created', 'goal.status_changed', 'space.created',
    'space.status_changed', 'work_item.created', 'work_item.status_changed', 'work_item.claimed',
    'work_item.released', 'wait.created', 'wait.status_changed', 'decision.created', 'decision.status_changed',
    'source.created', 'run_record.created', 'run_record.status_changed', 'channel.created', 'channel.member_added',
    'channel.agent_auto_speak_changed', 'channel.member_removed', 'message.created', 'message.edited',
    'channel_file.uploaded', 'channel_file.downloaded', 'agent.created', 'agent.updated', 'agent.grants_changed',
    'group.created', 'group.member_added', 'group.member_removed', 'approval.requested', 'approval.decided',
    'agent.emergency_stop', 'approval.reaction_refused', 'approval.delivery_refused', 'bridge.paired',
    'bridge.revoked', 'bridge.desktop_key_mismatch', 'computer_use.step_allowed', 'computer_use.grant_made',
    'computer_use.grant_ended', 'computer_use.step_voided', 'mcp.call_voided', 'mcp.call_allowed', 'mcp.grant_made',
    'mcp.call_allowed_by_mark', 'mcp.server_accepted', 'mcp.server_off', 'mcp.tool_marked', 'mcp.mark_revoked',
    'member.tier_changed', 'member.revoked', 'tenant.tiers_display_changed', 'member.tier_change_requested',
    'member.tier_change_cooling', 'member.tier_change_confirmed', 'member.tier_change_rejected',
    'member.tier_change_withdrawn', 'member.tier_change_expired', 'member.tier_change_void', 'member_request.created',
    'member_request.applied', 'member_request.declined', 'member_request.withdrawn', 'member_request.expired',
    'member_request.void', 'member_request.comment_removed', 'change_draft.created', 'change_draft.refused',
    'change_draft.applied', 'change_draft.cancelled', 'change_draft.expired', 'change_draft.void',
    'access_request.created', 'access_request.granted', 'access_request.declined', 'access_request.withdrawn',
    'access_request.expired', 'access_request.void', 'invitation.created', 'invitation.canceled',
    'invitation.accepted', 'invitation.first_core_created', 'workspace.admin_transferred', 'member.left',
    'kb.source_created', 'kb.source_updated', 'kb.sync_triggered', 'kb.import_requested', 'kb.space_updated',
    'kb.import_preview_created', 'kb.import_preview_applied', 'kb.import_preview_void', 'drive.linked',
    'drive.unlinked', 'drive.revoke_failed', 'agent.position_changed', 'agent.position_change_requested',
    'agent.position_change_confirmed', 'agent.position_change_rejected', 'agent.position_change_withdrawn',
    'agent.position_change_expired', 'agent.position_change_void', 'authz.d1_migrated', 'authz.d1_review_confirmed',
    'authz.d1_review_dropped', 'authz.agent_refused', 'level_raise.requested', 'level_raise.decided', 'access.denied',
    'task.level_raised', 'schedule.created', 'schedule.updated', 'schedule.fired', 'schedule.completed',
    'schedule.webhook_token_rotated', 'schedule.folded', 'approval.resubmitted', 'kb.exclude_changed',
    'task.local_refused', 'message.removal_requested', 'message.removal_rejected', 'message.removal_withdrawn',
    'message.removal_expired', 'message.removed', 'task.secret_masked', 'a2a.dispatched', 'a2a.claim_checked',
    'a2a.replied', 'a2a.merged', 'a2a.held', 'a2a.released', 'a2a.asked', 'a2a.ask_released', 'agent.paused',
    'agent.unpaused', 'takeover.requested', 'takeover.decided', 'takeover.reopened', 'payment.requested',
    'payment.card_fill_allowed', 'payment.submitted', 'payment.voided', 'tenant.external_service_changed',
    'task.external_service_used', 'task.external_service_unexpected', 'promotion.requested', 'promotion.accepted',
    'promotion.declined', 'promotion.withdrawn', 'promotion.expired', 'org_unit.created', 'org_unit.renamed',
    'org_unit.archived', 'org_unit.unarchived', 'org_unit.member_added', 'org_unit.member_removed',
    'org_unit.lead_vacated', 'dispatch.created', 'dispatch.accepted', 'dispatch.returned', 'dispatch.redispatched',
    'dispatch.transfer_requested', 'dispatch.transfer_decided', 'dispatch.transfer_withdrawn', 'dispatch.submitted',
    'dispatch.stopped', 'dispatch.cap_blocked', 'dispatch.confirmed', 'dispatch.reviewed',
    'dispatch.review_asked_origin', 'dispatch.auto_accepted', 'dispatch.self_completed', 'dispatch.archived',
    'dispatch.task_refused', 'table.created', 'table.renamed', 'table.level_changed', 'table.column_added',
    'table.column_updated', 'table.column_removed', 'table.rows_added', 'table.row_updated',
    'dispatch.overdue_notified'
  ]::text[] $$;
REVOKE ALL ON FUNCTION br_audit_shown_actions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_shown_actions() TO brain_ripple_app;

-- For the workspace admin's page of audit records: p_count records (1 to 500) before number p_before, newest first, or the
-- newest ones when p_before is null. Every record comes back as a row, so that the page can read on from it, but a record
-- that is not asked for, or whose action is not in br_audit_shown_actions(), comes back as matches = false and without its
-- content. p_actor, p_object, p_from and p_to: null does not ask. past: the record is older than p_past.
CREATE FUNCTION br_audit_records_page(p_actions text[], p_actor text, p_object text, p_from timestamptz, p_to timestamptz,
    p_past timestamptz, p_before bigint, p_count integer)
  RETURNS TABLE (id text, seq bigint, matches boolean, past boolean, recorded_at timestamptz, action text, actor_id text,
    object_id text, metadata jsonb)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  SET plan_cache_mode = force_custom_plan
  AS $$
  #variable_conflict use_column
  BEGIN
    IF br_tenant() IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501'; END IF;
    IF NOT br_is_workspace_admin() THEN RAISE EXCEPTION 'workspace admin only' USING ERRCODE = '42501'; END IF;
    IF p_count IS NULL OR p_count NOT BETWEEN 1 AND 500 THEN
      RAISE EXCEPTION 'from 1 to 500 records at a time' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY WITH batch AS MATERIALIZED (
        SELECT a.id, a.seq, a.recorded_at, a.action, a.actor_id, a.object_id, a.metadata, (
          a.action = ANY (br_audit_shown_actions())
          AND a.action = ANY (p_actions)
          AND (p_actor IS NULL OR a.actor_id = p_actor)
          AND (p_object IS NULL OR a.object_id = p_object)
          AND (p_from IS NULL OR a.recorded_at >= p_from)
          AND (p_to IS NULL OR a.recorded_at < p_to)) IS TRUE AS matches
        FROM audit_records a
        WHERE a.tenant_id = br_tenant() AND a.seq < coalesce(p_before, 9223372036854775807)
        ORDER BY a.seq DESC LIMIT p_count)
      SELECT b.id, b.seq, b.matches, (p_past IS NOT NULL AND b.recorded_at < p_past),
        CASE WHEN b.matches THEN b.recorded_at END, CASE WHEN b.matches THEN b.action END,
        CASE WHEN b.matches THEN b.actor_id END, CASE WHEN b.matches THEN b.object_id END,
        CASE WHEN b.matches THEN b.metadata END
      FROM batch b ORDER BY b.seq DESC;
  END $$;
REVOKE ALL ON FUNCTION br_audit_records_page(text[], text, text, timestamptz, timestamptz, timestamptz, bigint, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_records_page(text[], text, text, timestamptz, timestamptz, timestamptz, bigint, integer)
  TO brain_ripple_app;

-- For the same page, to find where to read from. Exactly one of the two is given. p_id: the number of that record, in seq.
-- p_seq: the time of the record with that number, or of the last one before it, in recorded_at. No row: there is none.
CREATE FUNCTION br_audit_place(p_id text, p_seq bigint) RETURNS TABLE (seq bigint, recorded_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  #variable_conflict use_column
  BEGIN
    IF br_tenant() IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501'; END IF;
    IF NOT br_is_workspace_admin() THEN RAISE EXCEPTION 'workspace admin only' USING ERRCODE = '42501'; END IF;
    IF (p_id IS NULL) = (p_seq IS NULL) THEN
      RAISE EXCEPTION 'either a record or a number' USING ERRCODE = '22023';
    END IF;
    IF p_id IS NOT NULL THEN
      RETURN QUERY SELECT a.seq, NULL::timestamptz FROM audit_records a
        WHERE a.tenant_id = br_tenant() AND a.id = p_id;
    ELSE
      RETURN QUERY SELECT NULL::bigint, a.recorded_at FROM audit_records a
        WHERE a.tenant_id = br_tenant() AND a.seq <= p_seq ORDER BY a.seq DESC LIMIT 1;
    END IF;
  END $$;
REVOKE ALL ON FUNCTION br_audit_place(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_place(text, bigint) TO brain_ripple_app;

-- For the scheduler, which has no signed-in person: the next records, at most 1000, that a schedule waits for. What it waits
-- for and the number it has read to are taken from its own row, never from the caller. No row when the tenant has no such
-- schedule, or it is off, completed or not started by events, or its event is not one of the three below; the caller then
-- leaves the schedule as it is.
--
-- Otherwise each row says which event the schedule waits for and read_to, the number that everything has been read to; seq,
-- object_id and moved_to are null when there is no new record. The actions are those of eventSource
-- (apps/api/src/schedules.ts).
--
-- One statement of a STABLE function reads the records and the newest number, so both come from the same snapshot. A record
-- added after it has a higher number than read_to, because numbers are handed out under the tenant's lock until commit.
CREATE FUNCTION br_audit_schedule_events(p_schedule text)
  RETURNS TABLE (event text, read_to bigint, seq bigint, object_id text, moved_to text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  SET plan_cache_mode = force_custom_plan
  AS $$
  #variable_conflict use_column
  DECLARE
    v_event text;
    v_object text;
    v_cursor bigint;
    v_action text;
    v_to text;
  BEGIN
    IF br_tenant() IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501'; END IF;
    IF br_user() IS NOT NULL THEN RAISE EXCEPTION 'not for a signed-in person' USING ERRCODE = '42501'; END IF;
    SELECT s.trigger->>'event', nullif(s.trigger->>'object_id', ''), s.event_cursor INTO v_event, v_object, v_cursor
      FROM schedules s
      WHERE s.tenant_id = br_tenant() AND s.id = p_schedule
        AND s.enabled AND s.completed_at IS NULL AND s.trigger->>'kind' = 'event';
    IF NOT FOUND THEN RETURN; END IF;
    CASE v_event
      WHEN 'work_item.status_changed' THEN v_action := 'work_item.status_changed';
      WHEN 'decision.superseded' THEN v_action := 'decision.status_changed'; v_to := 'superseded';
      WHEN 'task.succeeded' THEN v_action := 'task.status_changed'; v_to := 'succeeded';
      ELSE RETURN;
    END CASE;
    RETURN QUERY WITH events AS MATERIALIZED (
        SELECT a.seq, a.object_id, a.metadata->>'to' AS moved_to
        FROM audit_records a
        WHERE a.tenant_id = br_tenant() AND a.seq > v_cursor AND a.action = v_action
          AND (v_to IS NULL OR a.metadata->>'to' = v_to) AND (v_object IS NULL OR a.object_id = v_object)
        ORDER BY a.seq LIMIT 1000),
      -- A full batch may have more after it: it has read to its last record, not to the newest one.
      place AS (SELECT CASE WHEN (SELECT count(*) FROM events) = 1000 THEN (SELECT max(e.seq) FROM events e)
        ELSE greatest((SELECT max(e.seq) FROM events e),
          (SELECT coalesce(max(n.seq), 0) FROM audit_records n WHERE n.tenant_id = br_tenant())) END AS read_to)
      SELECT v_event, p.read_to, e.seq, e.object_id, e.moved_to FROM place p LEFT JOIN events e ON true ORDER BY e.seq;
  END $$;
REVOKE ALL ON FUNCTION br_audit_schedule_events(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_schedule_events(text) TO brain_ripple_app;

-- How many questions the core tier's list of unanswered questions stands against: those of the last 7 days
-- (kbUnansweredDays.shown), and how many of them had a source. The times are whole milliseconds, as the API reads them, so
-- that the list starts where the count did.
CREATE FUNCTION br_audit_question_totals()
  RETURNS TABLE (since timestamptz, until timestamptz, questions integer, with_source integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  SET plan_cache_mode = force_custom_plan
  AS $$
  #variable_conflict use_column
  DECLARE
    v_until timestamptz := date_trunc('milliseconds', now());
    v_since timestamptz := v_until - make_interval(days => 7);
  BEGIN
    IF br_tenant() IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501'; END IF;
    IF NOT br_is_admin() THEN RAISE EXCEPTION 'core tier only' USING ERRCODE = '42501'; END IF;
    RETURN QUERY SELECT v_since, v_until, count(*)::integer,
        (count(*) FILTER (WHERE (a.metadata->>'has_source')::boolean))::integer
      FROM audit_records a
      WHERE a.tenant_id = br_tenant() AND a.action = 'kb.question_answered' AND a.recorded_at >= v_since;
  END $$;
REVOKE ALL ON FUNCTION br_audit_question_totals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_question_totals() TO brain_ripple_app;

-- Whether an emergency stop that ends the signed-in person's work came after they asked for their plan: one for the whole
-- tenant, or one they pressed for their own work. Both are audit records, so their order is their number, never a clock.
-- Reads back, 500 records at a time, to the record of the plan (asked) or to a stop (stopped), and not past the first 500
-- that reach further back than 25 hours: a card waits 24 hours (staffPlanCardMs in apps/api/src/staff-plan-dispatch.ts),
-- and its life starts when the plan is done, a little after that record. newest is the highest number read, for
-- br_audit_stopped_after. No row for a plan that is not the caller's own.
CREATE FUNCTION br_audit_stop_since_asked(p_plan text) RETURNS TABLE (asked boolean, stopped boolean, newest bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  SET plan_cache_mode = force_custom_plan
  AS $$
  #variable_conflict use_column
  DECLARE
    v_page record;
    v_newest bigint;
    v_before bigint := 9223372036854775807;
  BEGIN
    IF br_tenant() IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501'; END IF;
    IF br_user() IS NULL THEN RAISE EXCEPTION 'signed-in person required' USING ERRCODE = '42501'; END IF;
    IF NOT EXISTS (SELECT FROM staff_plans p
      WHERE p.tenant_id = br_tenant() AND p.id = p_plan AND p.owner_id = br_user()) THEN RETURN; END IF;
    LOOP
      WITH page AS MATERIALIZED (
          SELECT a.seq, a.action, a.object_id, a.actor_id, a.metadata, a.recorded_at FROM audit_records a
          WHERE a.tenant_id = br_tenant() AND a.seq < v_before ORDER BY a.seq DESC LIMIT 500),
        places AS (SELECT max(seq) AS newest, min(seq) AS oldest, min(recorded_at) AS back_to,
          max(seq) FILTER (WHERE action = 'staff_plan.created' AND object_id = p_plan AND actor_id = br_user()) AS asked,
          max(seq) FILTER (WHERE action = 'agent.emergency_stop'
            AND (metadata->>'scope' = 'tenant' OR actor_id = br_user())) AS stopped FROM page)
        SELECT newest, oldest, asked IS NOT NULL AS asked,
          stopped IS NOT NULL AND (asked IS NULL OR stopped > asked) AS stopped,
          back_to < now() - make_interval(hours => 25) AS too_old INTO v_page FROM places;
      v_newest := coalesce(v_newest, v_page.newest);
      EXIT WHEN v_page.newest IS NULL OR v_page.stopped OR v_page.asked OR v_page.too_old;
      v_before := v_page.oldest;
    END LOOP;
    RETURN QUERY SELECT v_page.asked, v_page.stopped, v_newest;
  END $$;
REVOKE ALL ON FUNCTION br_audit_stop_since_asked(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_stop_since_asked(text) TO brain_ripple_app;

-- Such a stop among the records after number p_newest. No row for a plan that is not the caller's own.
--
-- VOLATILE, so each call reads with its own snapshot. The caller takes the tenant's lock in one statement and calls this in
-- the next, so it reads what the transaction that held the lock before has committed.
CREATE FUNCTION br_audit_stopped_after(p_plan text, p_newest bigint) RETURNS TABLE (stopped boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  SET plan_cache_mode = force_custom_plan
  AS $$
  #variable_conflict use_column
  BEGIN
    IF br_tenant() IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501'; END IF;
    IF br_user() IS NULL THEN RAISE EXCEPTION 'signed-in person required' USING ERRCODE = '42501'; END IF;
    IF p_newest IS NULL THEN RAISE EXCEPTION 'number required' USING ERRCODE = '22023'; END IF;
    IF NOT EXISTS (SELECT FROM staff_plans p
      WHERE p.tenant_id = br_tenant() AND p.id = p_plan AND p.owner_id = br_user()) THEN RETURN; END IF;
    RETURN QUERY SELECT EXISTS (SELECT FROM audit_records a
      WHERE a.tenant_id = br_tenant() AND a.seq > p_newest AND a.action = 'agent.emergency_stop'
        AND (a.metadata->>'scope' = 'tenant' OR a.actor_id = br_user()));
  END $$;
REVOKE ALL ON FUNCTION br_audit_stopped_after(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_audit_stopped_after(text, bigint) TO brain_ripple_app;

