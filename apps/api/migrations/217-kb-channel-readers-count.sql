-- 211's br_kb_channel_readable, with one change: it counts the rows of a document instead of its different readers, so
-- the database need not sort every pair of a document and a reader first. Who may read what does not change.
-- This holds only while br_kb_users_can_read gives each pair of a document and a person at most once. It does: a document
-- (kb_docs), its space (kb_spaces) and a person's tier (member_tiers) are each one row by primary key, and channels,
-- projects, groups and shares are only asked about with EXISTS. A change of that function that joins one of those instead
-- would give a pair twice, and a document that one member reads could then count as read by two.

CREATE OR REPLACE FUNCTION br_kb_channel_readable(p_channel text, p_docs text[]) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH people AS MATERIALIZED (SELECT m.user_id FROM channel_members m
                                   WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel),
         asked AS MATERIALIZED (SELECT DISTINCT x.doc FROM unnest(p_docs) AS x(doc)
                                  WHERE x.doc IS NOT NULL AND cardinality(p_docs) <= 1000
                                    AND EXISTS (SELECT FROM people p WHERE p.user_id = br_user())),
         ok AS (SELECT r.doc_id, r.user_id FROM br_kb_users_can_read(br_tenant(),
                  ARRAY(SELECT a.doc FROM asked a), ARRAY(SELECT p.user_id FROM people p)) r)
    -- Every reader it gives is one of the members and comes once for a document, so a document all of them read has as
    -- many rows as there are members.
    SELECT ok.doc_id FROM ok GROUP BY ok.doc_id
    HAVING count(*) = (SELECT count(DISTINCT p.user_id) FROM people p) $$;
