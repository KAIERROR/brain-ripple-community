-- Basic message search over channel and person-to-person DM messages.
-- pg_trgm is the PostgreSQL contrib trigram extension (PostgreSQL License), shipped with the server.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Search matches the text as people see it: mention tokens「@[名字](usr_…)」/「@[名字](agt_…)」count as「@名字」, never
-- their ids. Same rule as displayText in packages/contracts/src/search.ts.
CREATE FUNCTION br_message_text(body text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  RETURN pg_catalog.regexp_replace(body, '@\[([^]\n]{1,80})\]\((usr|agt)_[A-Za-z0-9_-]{1,64}\)', '@\1', 'g');
REVOKE ALL ON FUNCTION br_message_text(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_message_text(text) TO brain_ripple_app;

-- Trigram indexes answer ILIKE '%term%'. Terms of three or more characters (Chinese included) narrow the index;
-- a two-character term has no full trigram, so the index is read in full and every hit is rechecked.
-- fastupdate = off: a new message goes straight into the index instead of a pending list, so a fresh message is
-- found at index speed and the planner does not fall back to a full scan until the next vacuum. Chat writes are
-- small and few; the extra cost per insert is small.
CREATE INDEX messages_text_trgm ON messages USING gin (br_message_text(body) gin_trgm_ops) WITH (fastupdate = off);
CREATE INDEX dm_messages_text_trgm ON dm_messages USING gin (br_message_text(body) gin_trgm_ops) WITH (fastupdate = off);
CREATE INDEX agent_summary_details_text_trgm ON agent_summary_details USING gin (br_message_text(body) gin_trgm_ops)
  WITH (fastupdate = off);

-- Candidate ids for the caller's search, newest first. Runs as the owner because Postgres never uses an index for a
-- non-leakproof operator (ILIKE) on a table with row security; it applies the same limits itself:
-- - the caller's tenant only, and a signed-in user;
-- - channel messages only in channels the caller is a member of now (public channels they never joined or left are
--   out, even though RLS would let them read those);
-- - DM messages only in conversations the caller is one of the two people in.
-- It returns ids and times only. The API reads the rows again through RLS, hides agents the reader cannot use,
-- and drops any hit whose visible text no longer contains every term.
-- p_terms are ILIKE patterns ('%escaped%'), longest first; the first is the one the index is searched with.
CREATE FUNCTION br_search_messages(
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
        JOIN dm_conversations c ON c.tenant_id = x.tenant_id AND c.id = x.dm_id
       WHERE $3 <> 'channels' AND $5::text IS NULL AND x.tenant_id = $1 AND $2 IN (c.user_a, c.user_b)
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
