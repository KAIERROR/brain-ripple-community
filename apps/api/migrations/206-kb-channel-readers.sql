-- The knowledge documents an answer in a channel may use are checked here too, next to the permission service's lists:
-- of the given documents, the ones the database lets every member of the channel read now (br_kb_user_can_read, the same
-- rule as reading one document). The API keeps only what both say.
-- It answers only to a member of the channel, in the caller's own company (a channel of another company has no members
-- there), and for at most 1,000 documents (what the permission service lists for one person at most); otherwise it
-- returns nothing. Every member row counts, also one of someone who has left: the permission service's members are those
-- same rows.
CREATE FUNCTION br_kb_channel_readable(p_channel text, p_docs text[]) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH people AS (SELECT m.user_id FROM channel_members m
                     WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel)
    SELECT d.doc FROM (SELECT DISTINCT x.doc FROM unnest(p_docs) AS x(doc) WHERE x.doc IS NOT NULL) d
     WHERE cardinality(p_docs) <= 1000
       AND EXISTS (SELECT FROM people p WHERE p.user_id = br_user())
       AND NOT EXISTS (SELECT FROM people p WHERE NOT br_kb_user_can_read(br_tenant(), d.doc, p.user_id)) $$;
REVOKE ALL ON FUNCTION br_kb_channel_readable(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_channel_readable(text, text[]) TO brain_ripple_app;
