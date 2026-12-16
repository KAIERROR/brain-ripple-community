
-- The expression must be written exactly like this in queries for Postgres to use the index.
-- fastupdate = off for the same reason as 039: a new message is in the index at once, never in a pending list.
-- The new indexes are built before the old ones go: CREATE INDEX only blocks writes while it builds, but DROP INDEX
-- takes a lock that blocks reads too and holds it until the migration commits, so dropping first would stop every
-- message read for the whole build. Rebuilding one later (REINDEX INDEX CONCURRENTLY, outside a migration) needs no
-- change here.
CREATE INDEX messages_text_bigrams ON messages USING gin (br_kb_bigrams(br_message_text(body))) WITH (fastupdate = off);
CREATE INDEX dm_messages_text_bigrams ON dm_messages USING gin (br_kb_bigrams(br_message_text(body))) WITH (fastupdate = off);
CREATE INDEX agent_summary_details_text_bigrams ON agent_summary_details USING gin (br_kb_bigrams(br_message_text(body)))
  WITH (fastupdate = off);

DROP INDEX messages_text_trgm;
DROP INDEX dm_messages_text_trgm;
DROP INDEX agent_summary_details_text_trgm;

-- 087's body (039's rules: the caller's tenant, channels they are a member of now, DMs they are in) with one change:
-- each ILIKE is preceded by "the text's pairs contain the terms' pairs" ($12), which is what the index answers.
-- $12 comes from the patterns themselves: the API sends '%term%' with \ before a literal \, % or _ (search.ts
-- likePattern), so the outer % are cut and the escapes undone before the pairs are taken. A term with a literal % or _
-- must still be found ("0%_d"), so its pairs are of the text as typed, never of the pattern.
-- Still runs as the owner: Postgres uses no index for a non-leakproof operator (ILIKE, @>) on a table with row
-- security, so the limits are applied here and the API reads every hit again under row security.
CREATE OR REPLACE FUNCTION br_search_messages(
  p_terms text[], p_scope text, p_channel text, p_author text,
  p_from timestamptz, p_to timestamptz, p_cursor_at timestamptz, p_cursor_id text, p_limit integer
) RETURNS TABLE (kind text, id text, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  tenant text := br_tenant();
  me text := br_user();
  grams text[];
BEGIN
  IF tenant IS NULL OR me IS NULL OR cardinality(p_terms) NOT BETWEEN 1 AND 5 OR p_scope NOT IN ('all', 'channels', 'dms') THEN
    RETURN;
  END IF;
  SELECT coalesce(array_agg(DISTINCT g), '{}') INTO grams
    FROM unnest(p_terms) AS p(pattern),
         unnest(br_kb_bigrams(regexp_replace(substr(p.pattern, 2, char_length(p.pattern) - 2), '\\(.)', '\1', 'g'))) AS g;
  RETURN QUERY EXECUTE $q$
    WITH hits AS (
      SELECT 'channel'::text AS kind, m.id, m.created_at FROM messages m
       WHERE $3 <> 'dms' AND m.tenant_id = $1
         AND m.id IN (
           SELECT x.id FROM messages x WHERE x.tenant_id = $1 AND br_kb_bigrams(br_message_text(x.body)) @> $12
             AND br_message_text(x.body) ILIKE ALL ($4)
           UNION
           SELECT d.message_id FROM agent_summary_details d
            WHERE d.tenant_id = $1 AND br_kb_bigrams(br_message_text(d.body)) @> $12
              AND br_message_text(d.body) ILIKE ALL ($4))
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
         AND br_kb_bigrams(br_message_text(x.body)) @> $12 AND br_message_text(x.body) ILIKE ALL ($4)
         AND ($6::text IS NULL OR x.author_id = $6)
         AND ($7::timestamptz IS NULL OR x.created_at >= $7)
         AND ($8::timestamptz IS NULL OR x.created_at < $8)
         AND ($9::timestamptz IS NULL OR (x.created_at, x.id) < ($9, $10))
    )
    SELECT kind, id, created_at FROM hits ORDER BY created_at DESC, id DESC LIMIT $11
  $q$ USING tenant, me, p_scope, p_terms, p_channel, p_author, p_from, p_to, p_cursor_at, p_cursor_id,
    least(greatest(coalesce(p_limit, 1), 1), 501), grams;
END $$;
REVOKE ALL ON FUNCTION br_search_messages(text[], text, text, text, timestamptz, timestamptz, timestamptz, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_search_messages(text[], text, text, text, timestamptz, timestamptz, timestamptz, text, integer)
  TO brain_ripple_app;
