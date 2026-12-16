
CREATE TABLE message_object_refs (
  tenant_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('channel', 'dm')),
  message_id text NOT NULL,
  ord smallint NOT NULL CHECK (ord BETWEEN 0 AND 9),
  object_type text NOT NULL CHECK (object_type IN ('work', 'decision', 'doc')),
  object_id text NOT NULL CHECK (char_length(object_id) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- One foreign key per kind of message, so every row leads back to its message and goes with it.
  channel_message_id text GENERATED ALWAYS AS (CASE WHEN scope = 'channel' THEN message_id END) STORED,
  dm_message_id text GENERATED ALWAYS AS (CASE WHEN scope = 'dm' THEN message_id END) STORED,
  PRIMARY KEY (tenant_id, scope, message_id, object_type, object_id),
  FOREIGN KEY (tenant_id, channel_message_id) REFERENCES messages (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, dm_message_id) REFERENCES dm_messages (tenant_id, id) ON DELETE CASCADE
);
-- "Which messages mention this object."
CREATE INDEX message_object_refs_object ON message_object_refs (tenant_id, object_type, object_id);
CREATE INDEX message_object_refs_channel_message ON message_object_refs (tenant_id, channel_message_id)
  WHERE channel_message_id IS NOT NULL;
CREATE INDEX message_object_refs_dm_message ON message_object_refs (tenant_id, dm_message_id)
  WHERE dm_message_id IS NOT NULL;
ALTER TABLE message_object_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_object_refs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON message_object_refs FROM PUBLIC;
GRANT SELECT, DELETE ON message_object_refs TO brain_ripple_app;
GRANT INSERT (tenant_id, scope, message_id, ord, object_type, object_id) ON message_object_refs TO brain_ripple_app;

CREATE FUNCTION br_work_level_readable(p_level text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(br_kb_tier_rank(br_tier()) >= br_kb_tier_rank(br_kb_level_tier(p_level)), false) $$;
REVOKE ALL ON FUNCTION br_work_level_readable(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_work_level_readable(text) TO brain_ripple_app;
CREATE FUNCTION br_ref_message_readable(p_tenant text, p_scope text, p_message text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE p_scope
      WHEN 'channel' THEN EXISTS (SELECT FROM messages m WHERE m.tenant_id = p_tenant AND m.id = p_message)
      WHEN 'dm' THEN EXISTS (SELECT FROM dm_messages m WHERE m.tenant_id = p_tenant AND m.id = p_message)
      ELSE false END $$;
-- The caller's own message, a person's (not an agent summary), not deleted.
CREATE FUNCTION br_ref_message_mine(p_tenant text, p_scope text, p_message text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE p_scope
      WHEN 'channel' THEN EXISTS (SELECT FROM messages m WHERE m.tenant_id = p_tenant AND m.id = p_message
        AND m.author_id = br_user() AND m.kind = 'user' AND m.deleted_at IS NULL)
      WHEN 'dm' THEN EXISTS (SELECT FROM dm_messages m WHERE m.tenant_id = p_tenant AND m.id = p_message
        AND m.author_id = br_user() AND m.deleted_at IS NULL)
      ELSE false END $$;
CREATE FUNCTION br_ref_object_readable(p_tenant text, p_type text, p_object text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE p_type
      WHEN 'work' THEN EXISTS (SELECT FROM work_items w WHERE w.tenant_id = p_tenant AND w.id = p_object
        AND br_work_level_readable(w.data_level))
      WHEN 'decision' THEN EXISTS (SELECT FROM decisions d WHERE d.tenant_id = p_tenant AND d.id = p_object)
      WHEN 'doc' THEN EXISTS (SELECT FROM kb_docs k WHERE k.tenant_id = p_tenant AND k.id = p_object)
      ELSE false END $$;
REVOKE ALL ON FUNCTION br_ref_message_readable(text, text, text), br_ref_message_mine(text, text, text),
  br_ref_object_readable(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_ref_message_readable(text, text, text), br_ref_message_mine(text, text, text),
  br_ref_object_readable(text, text, text) TO brain_ripple_app;

CREATE POLICY ref_read ON message_object_refs FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_ref_message_readable(tenant_id, scope, message_id));
CREATE POLICY ref_write ON message_object_refs FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_ref_message_mine(tenant_id, scope, message_id)
    AND br_ref_object_readable(tenant_id, object_type, object_id));
CREATE POLICY ref_unwrite ON message_object_refs FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_ref_message_mine(tenant_id, scope, message_id));

-- A message deleted by its author or removed by an admin keeps no refs (its tombstone shows none either). Runs as the
-- table owner, which must be superuser or have BYPASSRLS (060, definer-owners.ts).
CREATE FUNCTION br_message_refs_gone() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    DELETE FROM message_object_refs WHERE tenant_id = NEW.tenant_id AND scope = TG_ARGV[0] AND message_id = NEW.id;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_message_refs_gone() FROM PUBLIC;
CREATE TRIGGER messages_refs_gone AFTER UPDATE OF deleted_at ON messages
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION br_message_refs_gone('channel');
CREATE TRIGGER dm_messages_refs_gone AFTER UPDATE OF deleted_at ON dm_messages
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION br_message_refs_gone('dm');

-- ---- @ shares a document ------------------------------------------------------------------------------------------

ALTER TABLE kb_doc_shares ADD COLUMN via text NOT NULL DEFAULT 'sync' CHECK (via IN ('sync', 'mention'));

CREATE FUNCTION br_kb_user_can_read(p_tenant text, p_doc text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_user
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc)
    SELECT coalesce((SELECT
      (d.kind = 'personal' AND d.owner_id = p_user)
      OR ((
            d.kind = 'tenant'
            OR (d.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                  AND m.channel_id = d.channel_id AND m.user_id = p_user))
            OR (d.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant
                  AND m.unit_id = d.unit_id AND m.member_kind = 'user' AND m.member_id = p_user))
            OR EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = p_tenant AND x.doc_id = d.id AND (
                 (x.subject = 'user' AND x.subject_id = p_user)
                 OR (x.subject = 'group' AND EXISTS (SELECT FROM group_members g WHERE g.tenant_id = p_tenant
                       AND g.group_id = x.subject_id AND g.user_id = p_user))
                 OR (x.subject = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                       AND m.channel_id = x.subject_id AND m.user_id = p_user)))))
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(d.data_level)))
      FROM d, me), false) $$;
REVOKE ALL ON FUNCTION br_kb_user_can_read(text, text, text) FROM PUBLIC;

-- The people of a conversation the caller is in now: company members (a member row), never agents. Empty when the
-- caller is not in it, or it is in another company. Not granted: only the definer functions below call it.
CREATE FUNCTION br_ref_conversation_people(p_scope text, p_conversation text) RETURNS TABLE (user_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH people AS (
      SELECT cm.user_id FROM channel_members cm
       WHERE p_scope = 'channel' AND cm.tenant_id = br_tenant() AND cm.channel_id = p_conversation
      UNION
      SELECT u.user_id FROM dm_conversations c, LATERAL (VALUES (c.user_a), (c.user_b)) AS u(user_id)
       WHERE p_scope = 'dm' AND c.tenant_id = br_tenant() AND c.id = p_conversation)
    SELECT p.user_id FROM people p
     WHERE br_user() IN (SELECT user_id FROM people)
       AND EXISTS (SELECT FROM "member" m WHERE m."organizationId" = br_tenant() AND m."userId" = p.user_id) $$;
REVOKE ALL ON FUNCTION br_ref_conversation_people(text, text) FROM PUBLIC;

-- Before sending: for each document the caller can read, the conversation's people who cannot. Rows only for
-- readable documents, and none at all when the caller is not in the conversation: the API answers 404 for both.
-- Member ids only, never why (the caller already sees who is in the conversation).
CREATE FUNCTION br_kb_share_check(p_scope text, p_conversation text, p_docs text[]) RETURNS TABLE (doc_id text, missing text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT d.doc, coalesce((SELECT array_agg(p.user_id ORDER BY p.user_id) FROM br_ref_conversation_people(p_scope, p_conversation) p
                             WHERE NOT br_kb_user_can_read(br_tenant(), d.doc, p.user_id)), '{}')
      FROM (SELECT DISTINCT unnest(p_docs) AS doc) d
     WHERE br_tenant() IS NOT NULL AND br_user() IS NOT NULL AND cardinality(p_docs) BETWEEN 1 AND 10
       AND br_kb_user_can_read(br_tenant(), d.doc, br_user())
       AND EXISTS (SELECT FROM br_ref_conversation_people(p_scope, p_conversation)) $$;
REVOKE ALL ON FUNCTION br_kb_share_check(text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_share_check(text, text, text[]) TO brain_ripple_app;

CREATE FUNCTION br_kb_share_on_mention(p_doc text, p_scope text, p_conversation text)
  RETURNS TABLE (shared integer, skipped integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  tenant text := br_tenant();
  me text := br_user();
  v_level text;
  v_owner text;
  v_kind text;
  v_shared integer := 0;
  v_skipped integer := 0;
  v_person record;
BEGIN
  IF tenant IS NULL OR me IS NULL OR p_scope NOT IN ('channel', 'dm') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT FROM message_object_refs r
      LEFT JOIN messages m ON r.scope = 'channel' AND m.tenant_id = r.tenant_id AND m.id = r.message_id
      LEFT JOIN dm_messages x ON r.scope = 'dm' AND x.tenant_id = r.tenant_id AND x.id = r.message_id
     WHERE r.tenant_id = tenant AND r.scope = p_scope AND r.object_type = 'doc' AND r.object_id = p_doc
       AND ((m.channel_id = p_conversation AND m.author_id = me AND m.deleted_at IS NULL)
         OR (x.dm_id = p_conversation AND x.author_id = me AND x.deleted_at IS NULL)))
    OR NOT EXISTS (SELECT FROM br_ref_conversation_people(p_scope, p_conversation))
    OR NOT br_kb_user_can_read(tenant, p_doc, me) THEN
    RETURN;
  END IF;
  SELECT d.data_level, s.owner_id, s.kind INTO v_level, v_owner, v_kind FROM kb_docs d
    JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
   WHERE d.tenant_id = tenant AND d.id = p_doc
   FOR UPDATE OF d;
  IF v_kind IS DISTINCT FROM 'personal' OR v_owner IS DISTINCT FROM me THEN
    RAISE EXCEPTION 'only the owner of a personal document can share it by @' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOR v_person IN
    SELECT p.user_id, t.tier FROM br_ref_conversation_people(p_scope, p_conversation) p
      LEFT JOIN member_tiers t ON t.tenant_id = tenant AND t.user_id = p.user_id
     WHERE NOT br_kb_user_can_read(tenant, p_doc, p.user_id)
     ORDER BY p.user_id
  LOOP
    IF v_person.tier IS NOT NULL AND br_kb_tier_rank(v_person.tier) >= br_kb_tier_rank(br_kb_level_tier(v_level)) THEN
      INSERT INTO kb_doc_shares (tenant_id, doc_id, subject, subject_id, via)
        VALUES (tenant, p_doc, 'user', v_person.user_id, 'mention') ON CONFLICT DO NOTHING;
      v_shared := v_shared + 1;
    ELSE
      v_skipped := v_skipped + 1;
    END IF;
  END LOOP;
  RETURN QUERY SELECT v_shared, v_skipped;
END $$;
REVOKE ALL ON FUNCTION br_kb_share_on_mention(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_share_on_mention(text, text, text) TO brain_ripple_app;

CREATE FUNCTION br_kb_share_revoke(p_doc text, p_user text)
  RETURNS TABLE (removed_count integer, removed_via text[], still_in_frontmatter boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  tenant text := br_tenant();
  me text := br_user();
  v_share jsonb;
BEGIN
  SELECT d.share INTO v_share FROM kb_docs d
    JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
   WHERE tenant IS NOT NULL AND me IS NOT NULL AND d.tenant_id = tenant AND d.id = p_doc
     AND s.kind = 'personal' AND s.owner_id = me
   FOR UPDATE OF d;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only the owner of a personal document can take a share back' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    WITH gone AS (
      DELETE FROM kb_doc_shares x
       WHERE x.tenant_id = tenant AND x.doc_id = p_doc AND x.subject = 'user' AND x.subject_id = p_user
      RETURNING x.via)
    SELECT count(*)::integer, coalesce(array_agg(DISTINCT g.via ORDER BY g.via), '{}'::text[]),
      EXISTS (SELECT FROM br_kb_resolve_share(ARRAY(SELECT jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(v_share) = 'array' THEN v_share ELSE '[]'::jsonb END))) r
               WHERE r.subject = 'user' AND r.subject_id = p_user)
      FROM gone g;
END $$;
REVOKE ALL ON FUNCTION br_kb_share_revoke(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_share_revoke(text, text) TO brain_ripple_app;
