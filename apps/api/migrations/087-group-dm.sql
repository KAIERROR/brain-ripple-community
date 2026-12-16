
ALTER TABLE dm_conversations
  ADD COLUMN kind text NOT NULL DEFAULT 'pair' CHECK (kind IN ('pair', 'group')),
  ADD COLUMN created_by text,
  ADD COLUMN members_key text[],
  ALTER COLUMN user_a DROP NOT NULL,
  ALTER COLUMN user_b DROP NOT NULL,
  DROP CONSTRAINT dm_conversations_check,
  ADD CONSTRAINT dm_conversations_shape CHECK (
    (kind = 'pair' AND user_a IS NOT NULL AND user_b IS NOT NULL AND user_a < user_b AND members_key IS NULL)
    OR (kind = 'group' AND user_a IS NULL AND user_b IS NULL AND created_by IS NOT NULL
      AND cardinality(members_key) BETWEEN 3 AND 9));
CREATE UNIQUE INDEX dm_conversations_group ON dm_conversations (tenant_id, members_key) WHERE kind = 'group';

CREATE TABLE dm_members (
  tenant_id text NOT NULL,
  dm_id text NOT NULL,
  user_id text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, dm_id, user_id),
  FOREIGN KEY (tenant_id, dm_id) REFERENCES dm_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX dm_members_user ON dm_members (tenant_id, user_id);
INSERT INTO dm_members (tenant_id, dm_id, user_id, added_at)
  SELECT tenant_id, id, user_a, created_at FROM dm_conversations
  UNION ALL SELECT tenant_id, id, user_b, created_at FROM dm_conversations;
ALTER TABLE dm_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE dm_members FORCE ROW LEVEL SECURITY;
REVOKE ALL ON dm_members FROM PUBLIC;
GRANT SELECT ON dm_members TO brain_ripple_app;

-- A new pair's two people (the app opens pairs with a plain INSERT and cannot write dm_members). Writes as the table
-- owner: the owner must be superuser or have BYPASSRLS (060, definer-owners.ts).
CREATE FUNCTION br_dm_pair_members() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    INSERT INTO dm_members (tenant_id, dm_id, user_id) VALUES (NEW.tenant_id, NEW.id, NEW.user_a), (NEW.tenant_id, NEW.id, NEW.user_b);
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_dm_pair_members() FROM PUBLIC;
CREATE TRIGGER dm_pair_members AFTER INSERT ON dm_conversations
  FOR EACH ROW WHEN (NEW.kind = 'pair') EXECUTE FUNCTION br_dm_pair_members();

-- Yes/no for the caller's own tenant and user, either shape. Definer so dm_members' own policy can use it.
CREATE OR REPLACE FUNCTION br_is_dm_member(p_tenant text, p_dm text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND EXISTS (SELECT FROM dm_members m
          WHERE m.tenant_id = p_tenant AND m.dm_id = p_dm AND m.user_id = br_user()) $$;

-- A DM's people, to the people of that DM only.
CREATE POLICY dm_member_read ON dm_members FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_dm_member(tenant_id, dm_id));

-- The four 004 policies: read and counter go through br_is_dm_member; the app opens pairs only, with itself in it.
DROP POLICY dm_read ON dm_conversations;
CREATE POLICY dm_read ON dm_conversations FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_dm_member(tenant_id, id));
DROP POLICY dm_open ON dm_conversations;
CREATE POLICY dm_open ON dm_conversations FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND kind = 'pair' AND created_by IS NULL AND br_user() IN (user_a, user_b));
DROP POLICY dm_counter ON dm_conversations;
CREATE POLICY dm_counter ON dm_conversations FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_dm_member(tenant_id, id))
  WITH CHECK (tenant_id = br_tenant() AND br_is_dm_member(tenant_id, id));

-- 067 for both shapes: another of the DM's people is still a member of the workspace. False when the caller is not
-- in the DM (it reveals nothing about another DM).
CREATE OR REPLACE FUNCTION br_dm_peer_present(p_tenant text, p_dm text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_is_dm_member(p_tenant, p_dm) AND EXISTS (
          SELECT FROM dm_members x JOIN "member" m ON m."organizationId" = x.tenant_id AND m."userId" = x.user_id
           WHERE x.tenant_id = p_tenant AND x.dm_id = p_dm AND x.user_id <> br_user()) $$;

-- Opens a group DM with the caller and p_members (2-8 other people), or returns the one these people already have.
-- 22023 when the count is wrong or the list holds a NULL, P0002 when someone is not a member of this workspace (the API
-- answers 400 and 404 without saying who). Writes as the table owner: the owner must be superuser or have BYPASSRLS (060, definer-owners.ts).
CREATE FUNCTION br_dm_group_open(p_members text[]) RETURNS TABLE (dm_id text, created boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE me text := br_user(); t text := br_tenant(); people text[]; new_id text;
  BEGIN
    IF me IS NULL OR me = '' OR t IS NULL OR t = '' THEN
      RAISE EXCEPTION 'a group DM needs a signed-in person' USING ERRCODE = '42501';
    END IF;
    IF p_members IS NULL OR array_position(p_members, NULL) IS NOT NULL THEN
      RAISE EXCEPTION 'a group DM names every person' USING ERRCODE = '22023';
    END IF;
    SELECT array_agg(DISTINCT u ORDER BY u) INTO people FROM unnest(array_append(p_members, me)) AS u;
    IF cardinality(people) NOT BETWEEN 3 AND 9 THEN
      RAISE EXCEPTION 'a group DM has 3 to 9 people' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT FROM unnest(people) AS u
               WHERE NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = t AND m."userId" = u)) THEN
      RAISE EXCEPTION 'not a member of this workspace' USING ERRCODE = 'P0002';
    END IF;
    new_id := 'dm_' || gen_random_uuid();
    INSERT INTO dm_conversations (id, tenant_id, kind, created_by, members_key) VALUES (new_id, t, 'group', me, people)
      ON CONFLICT (tenant_id, members_key) WHERE kind = 'group' DO NOTHING;
    IF FOUND THEN
      INSERT INTO dm_members (tenant_id, dm_id, user_id) SELECT t, new_id, u FROM unnest(people) AS u;
      RETURN QUERY SELECT new_id, true;
    ELSE
      RETURN QUERY SELECT d.id, false FROM dm_conversations d WHERE d.tenant_id = t AND d.kind = 'group' AND d.members_key = people;
    END IF;
  END $$;
REVOKE ALL ON FUNCTION br_dm_group_open(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dm_group_open(text[]) TO brain_ripple_app;

-- 039 unchanged except who is in a DM: a row in dm_members (both shapes).
CREATE OR REPLACE FUNCTION br_search_messages(
  p_terms text[], p_scope text, p_channel text, p_author text,
  p_from timestamptz, p_to timestamptz, p_cursor_at timestamptz, p_cursor_id text, p_limit integer
) RETURNS TABLE (kind text, id text, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  tenant text := br_tenant();
  me text := br_user();
BEGIN
  IF tenant IS NULL OR me IS NULL OR cardinality(p_terms) NOT BETWEEN 1 AND 5 OR p_scope NOT IN ('all', 'channels', 'dms') THEN
    RETURN;
  END IF;
  RETURN QUERY EXECUTE $q$
    WITH hits AS (
      SELECT 'channel'::text AS kind, m.id, m.created_at FROM messages m
       WHERE $3 <> 'dms' AND m.tenant_id = $1
         AND m.id IN (
           SELECT x.id FROM messages x WHERE x.tenant_id = $1 AND br_message_text(x.body) ILIKE $4[1] AND br_message_text(x.body) ILIKE ALL ($4)
           UNION
           SELECT d.message_id FROM agent_summary_details d
            WHERE d.tenant_id = $1 AND br_message_text(d.body) ILIKE $4[1] AND br_message_text(d.body) ILIKE ALL ($4))
         AND EXISTS (SELECT FROM channel_members cm
                      WHERE cm.tenant_id = m.tenant_id AND cm.channel_id = m.channel_id AND cm.user_id = $2)
         AND ($5::text IS NULL OR m.channel_id = $5)
         AND ($6::text IS NULL OR m.author_id = $6)
         AND ($7::timestamptz IS NULL OR m.created_at >= $7)
         AND ($8::timestamptz IS NULL OR m.created_at < $8)
         AND ($9::timestamptz IS NULL OR (m.created_at, m.id) < ($9, $10))
      UNION ALL
      SELECT 'dm'::text, x.id, x.created_at FROM dm_messages x
       WHERE $3 <> 'channels' AND $5::text IS NULL AND x.tenant_id = $1
         AND EXISTS (SELECT FROM dm_members dm WHERE dm.tenant_id = x.tenant_id AND dm.dm_id = x.dm_id AND dm.user_id = $2)
         AND br_message_text(x.body) ILIKE $4[1] AND br_message_text(x.body) ILIKE ALL ($4)
         AND ($6::text IS NULL OR x.author_id = $6)
         AND ($7::timestamptz IS NULL OR x.created_at >= $7)
         AND ($8::timestamptz IS NULL OR x.created_at < $8)
         AND ($9::timestamptz IS NULL OR (x.created_at, x.id) < ($9, $10))
    )
    SELECT kind, id, created_at FROM hits ORDER BY created_at DESC, id DESC LIMIT $11
  $q$ USING tenant, me, p_scope, p_terms, p_channel, p_author, p_from, p_to, p_cursor_at, p_cursor_id,
    least(greatest(coalesce(p_limit, 1), 1), 501);
END $$;
REVOKE ALL ON FUNCTION br_search_messages(text[], text, text, text, timestamptz, timestamptz, timestamptz, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_search_messages(text[], text, text, text, timestamptz, timestamptz, timestamptz, text, integer)
  TO brain_ripple_app;
