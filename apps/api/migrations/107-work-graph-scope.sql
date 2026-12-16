
CREATE FUNCTION br_read_rank() RETURNS int
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE t.tier WHEN 'core' THEN 4 WHEN 'inner' THEN 3 WHEN 'outer' THEN 2 WHEN 'guest' THEN 1 END
    FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = br_user() $$;
REVOKE ALL ON FUNCTION br_read_rank() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_read_rank() TO brain_ripple_app, brain_ripple_knowledge;

-- True when the signed-in person's ceiling reaches p_level; false with no user, no tier or an unknown level.
CREATE FUNCTION br_reads_level(p_level text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(br_data_level_rank(p_level) <= br_read_rank(), false) $$;
REVOKE ALL ON FUNCTION br_reads_level(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_reads_level(text) TO brain_ripple_app, brain_ripple_knowledge;
GRANT EXECUTE ON FUNCTION br_data_level_rank(text) TO brain_ripple_knowledge;

-- Whether the signed-in person reads work item p_item: its level, or its 本人 (owner, creator), or, with p_via_waits,
-- the person one of its waits waits on. Definer: work_items' policy asks waits and waits' policy asks work_items, which
-- RLS would refuse as recursion. Only the session's own company (p_tenant must be br_tenant()).
CREATE FUNCTION br_reads_work_item(p_tenant text, p_item text, p_via_waits boolean) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND EXISTS (SELECT FROM work_items w WHERE w.tenant_id = p_tenant AND w.id = p_item
    AND (br_reads_level(w.data_level) OR w.owner_id = br_user() OR w.created_by = br_user()
      OR (p_via_waits AND EXISTS (SELECT FROM waits x WHERE x.tenant_id = p_tenant AND x.work_item_id = p_item
        AND x.waiting_on_user_id = br_user())))) $$;
REVOKE ALL ON FUNCTION br_reads_work_item(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_reads_work_item(text, text, boolean) TO brain_ripple_app, brain_ripple_knowledge;
CREATE FUNCTION br_reads_space(p_tenant text, p_space text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND (coalesce(br_read_rank() >= 2, false) OR EXISTS (SELECT FROM work_items w
    WHERE w.tenant_id = p_tenant AND w.space_id = p_space AND ((w.owner_id = br_user()
        AND EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = w.created_by
          AND t.tier IN ('core', 'inner', 'outer')))
      OR EXISTS (SELECT FROM waits x WHERE x.tenant_id = p_tenant AND x.work_item_id = w.id
        AND x.waiting_on_user_id = br_user() AND EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = p_tenant
          AND t.user_id = x.created_by AND t.tier IN ('core', 'inner', 'outer')))))) $$;
REVOKE ALL ON FUNCTION br_reads_space(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_reads_space(text, text) TO brain_ripple_app, brain_ripple_knowledge;
-- Whether the signed-in person reads the space of work item p_item (true when it has none), for a new wait on it.
-- Definer: waits' insert check reading work_items would be RLS recursion (work_items' policy asks waits).
CREATE FUNCTION br_reads_item_space(p_tenant text, p_item text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND NOT EXISTS (SELECT FROM work_items w WHERE w.tenant_id = p_tenant
    AND w.id = p_item AND w.space_id IS NOT NULL AND NOT br_reads_space(p_tenant, w.space_id)) $$;
REVOKE ALL ON FUNCTION br_reads_item_space(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_reads_item_space(text, text) TO brain_ripple_app;
CREATE FUNCTION br_space_all_done(p_tenant text, p_space text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND EXISTS (SELECT FROM work_items w WHERE w.tenant_id = p_tenant AND w.space_id = p_space)
    AND NOT EXISTS (SELECT FROM work_items w WHERE w.tenant_id = p_tenant AND w.space_id = p_space
      AND (w.status NOT IN ('done', 'cancelled') OR NOT br_reads_work_item(p_tenant, w.id, true))) $$;
REVOKE ALL ON FUNCTION br_space_all_done(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_space_all_done(text, text) TO brain_ripple_app;
CREATE INDEX waits_work_item ON waits (tenant_id, work_item_id, waiting_on_user_id);
CREATE INDEX work_items_goal ON work_items (tenant_id, goal_id);
CREATE INDEX work_items_space ON work_items (tenant_id, space_id);

ALTER TABLE decisions ADD COLUMN data_level text NOT NULL DEFAULT 'confidential'
  CHECK (data_level IN ('public', 'internal', 'confidential', 'secret'));

-- ---- Policies ---------------------------------------------------------------------------------------------------------
DO $$
DECLARE
  relation text;
  readable text;
  updatable text;
  readers jsonb := jsonb_build_object(
    -- Its own columns, not br_reads_work_item: INSERT ... RETURNING checks the new row, which a query inside a
    -- function does not see yet. The waits subquery runs under waits' policy, which asks br_reads_work_item (definer).
    'work_items', '(br_reads_level(data_level) OR owner_id = br_user() OR created_by = br_user()'
      || ' OR EXISTS (SELECT FROM waits x WHERE x.tenant_id = work_items.tenant_id AND x.work_item_id = work_items.id'
      || ' AND x.waiting_on_user_id = br_user()))',
    'waits', 'br_reads_work_item(tenant_id, work_item_id, true)',
    'run_records', '((work_item_id IS NULL AND created_by = br_user())'
      || ' OR (work_item_id IS NOT NULL AND br_reads_work_item(tenant_id, work_item_id, true)))',
    'decisions', '(br_reads_level(data_level) OR decided_by = br_user() OR created_by = br_user())',
    'sources', '(br_reads_level(data_level) OR created_by = br_user())',
    'goals', '(br_read_rank() >= 2 OR owner_id = br_user())',
    'spaces', 'br_reads_space(tenant_id, id)');
  writable jsonb := jsonb_build_object(
    'work_items', '(space_id IS NULL OR br_reads_space(tenant_id, space_id))',
    'sources', 'true',
    'waits', '(br_reads_work_item(tenant_id, work_item_id, false) AND br_reads_item_space(tenant_id, work_item_id))',
    'run_records', '(work_item_id IS NULL OR br_reads_work_item(tenant_id, work_item_id, false))',
    'goals', 'br_read_rank() >= 2',
    'spaces', 'br_read_rank() >= 2',
    'decisions', 'br_read_rank() >= 2');
  owners jsonb := jsonb_build_object('goals', 'owner_id', 'decisions', 'decided_by');
BEGIN
  FOREACH relation IN ARRAY ARRAY['goals','spaces','work_items','waits','decisions','sources','run_records']
  LOOP
    readable := readers ->> relation;
    updatable := CASE relation WHEN 'sources' THEN readable ELSE '(' || readable || ' AND br_read_rank() >= 3)' END;
    EXECUTE format('DROP POLICY tenant_isolation ON %I', relation);
    EXECUTE format('DROP POLICY knowledge_read ON %I', relation);
    EXECUTE format('CREATE POLICY work_graph_read ON %I FOR SELECT TO brain_ripple_app, brain_ripple_knowledge
      USING (tenant_id = br_tenant() AND %s)', relation, readable);
    EXECUTE format('CREATE POLICY work_graph_insert ON %I FOR INSERT TO brain_ripple_app
      WITH CHECK (tenant_id = br_tenant() AND created_by = br_user() AND %s)', relation, writable ->> relation);
    EXECUTE format('CREATE POLICY work_graph_update ON %I FOR UPDATE TO brain_ripple_app
      USING (tenant_id = br_tenant() AND %s) WITH CHECK (tenant_id = br_tenant() AND %s)', relation, updatable, updatable);
    IF owners ? relation THEN
      EXECUTE format('ALTER POLICY work_graph_update ON %I
        USING (tenant_id = br_tenant() AND %s AND (br_read_rank() >= 4 OR created_by = br_user() OR %I = br_user()))
        WITH CHECK (tenant_id = br_tenant() AND %s AND (br_read_rank() >= 4 OR created_by = br_user() OR %I = br_user()))',
        relation, updatable, owners ->> relation, updatable, owners ->> relation);
    END IF;
    EXECUTE format('REVOKE UPDATE ON %I FROM brain_ripple_app', relation);
  END LOOP;
END $$;
-- The status routes (app.ts PATCH) and claim/release are the only writers of existing rows. sources has no status.
GRANT UPDATE (status, updated_at) ON goals, spaces, work_items, waits, run_records TO brain_ripple_app;
GRANT UPDATE (claimed_by_user_id, claimed_agent_id, claimed_at, claim_source) ON work_items TO brain_ripple_app;
GRANT UPDATE (status, updated_at, superseded_by, decided_at) ON decisions TO brain_ripple_app;

DROP POLICY tenant_isolation ON events;
DROP POLICY knowledge_read ON events;
CREATE POLICY events_insert ON events FOR INSERT TO brain_ripple_app WITH CHECK (tenant_id = br_tenant());
-- Written as ORs inside one parenthesis (not CASE), so the company comparison stays a top-level AND (rls-catalog).
CREATE POLICY events_read ON events FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant() AND (
  object_type NOT IN ('goal', 'space', 'work_item', 'wait', 'decision', 'source', 'run_record')
  OR (object_type = 'goal' AND EXISTS (SELECT FROM goals o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'space' AND EXISTS (SELECT FROM spaces o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'work_item' AND EXISTS (SELECT FROM work_items o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'wait' AND EXISTS (SELECT FROM waits o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'decision' AND EXISTS (SELECT FROM decisions o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'source' AND EXISTS (SELECT FROM sources o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'run_record' AND EXISTS (SELECT FROM run_records o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))));
-- The knowledge role: 005's allowlist, with the Work Graph types now following their object.
CREATE POLICY knowledge_read ON events FOR SELECT TO brain_ripple_knowledge USING (tenant_id = br_tenant() AND (
  false
  OR (object_type = 'goal' AND EXISTS (SELECT FROM goals o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'space' AND EXISTS (SELECT FROM spaces o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'work_item' AND EXISTS (SELECT FROM work_items o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'wait' AND EXISTS (SELECT FROM waits o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'decision' AND EXISTS (SELECT FROM decisions o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'source' AND EXISTS (SELECT FROM sources o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type = 'run_record' AND EXISTS (SELECT FROM run_records o WHERE o.tenant_id = events.tenant_id AND o.id = events.object_id))
  OR (object_type IN ('channel', 'channel_member') AND EXISTS (SELECT FROM channels c
    WHERE c.tenant_id = events.tenant_id AND c.id = events.object_id AND c.visibility = 'public'))
  OR (object_type = 'message' AND EXISTS (SELECT FROM channels c
    WHERE c.tenant_id = events.tenant_id AND c.id = events.payload->>'channel_id' AND c.visibility = 'public'))));
