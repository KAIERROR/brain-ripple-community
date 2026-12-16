CREATE OR REPLACE FUNCTION br_ref_conversation_people(p_scope text, p_conversation text) RETURNS TABLE (user_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH people AS (
      SELECT cm.user_id FROM channel_members cm
       WHERE p_scope = 'channel' AND cm.tenant_id = br_tenant() AND cm.channel_id = p_conversation
      UNION
      SELECT dm.user_id FROM dm_members dm
       WHERE p_scope = 'dm' AND dm.tenant_id = br_tenant() AND dm.dm_id = p_conversation)
    SELECT p.user_id FROM people p
     WHERE br_user() IN (SELECT user_id FROM people)
       AND EXISTS (SELECT FROM "member" m WHERE m."organizationId" = br_tenant() AND m."userId" = p.user_id) $$;
REVOKE ALL ON FUNCTION br_ref_conversation_people(text, text) FROM PUBLIC;

ALTER TABLE dm_conversations
  DROP CONSTRAINT dm_conversations_shape,
  ADD CONSTRAINT dm_conversations_shape CHECK (
    (kind = 'pair' AND user_a IS NOT NULL AND user_b IS NOT NULL AND user_a < user_b AND members_key IS NULL)
    OR (kind = 'group' AND user_a IS NULL AND user_b IS NULL AND created_by IS NOT NULL
      AND members_key IS NOT NULL AND cardinality(members_key) BETWEEN 3 AND 9));
