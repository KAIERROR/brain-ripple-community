
ALTER FUNCTION br_channel_role(text, text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION br_can_read_channel(text, text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION br_can_add_member(text, text, text, text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION br_is_dm_member(text, text) SET search_path = pg_catalog, public, pg_temp;
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END $$;

DROP POLICY knowledge_read ON events;
CREATE POLICY knowledge_read ON events FOR SELECT TO brain_ripple_knowledge USING (
  tenant_id = br_tenant() AND (
    object_type IN ('goal', 'space', 'work_item', 'wait', 'decision', 'source', 'run_record')
    OR (object_type IN ('channel', 'channel_member') AND EXISTS (SELECT FROM channels c
      WHERE c.tenant_id = events.tenant_id AND c.id = events.object_id AND c.visibility = 'public'))
    OR (object_type = 'message' AND EXISTS (SELECT FROM channels c
      WHERE c.tenant_id = events.tenant_id AND c.id = events.payload->>'channel_id' AND c.visibility = 'public'))
  )
);
