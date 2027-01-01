-- Before sending: for each document the caller can read, whether someone in the conversation cannot. One yes or no for
-- each document. Rows only for readable documents, and none at all when the caller is not in the conversation: the API
-- answers 404 for both. People are the conversation's company members now (br_ref_conversation_people); who reads is
-- br_kb_user_can_read's rule. The columns change, so the function is dropped and created with the same guards and grants.
DROP FUNCTION br_kb_share_check(text, text, text[]);
CREATE FUNCTION br_kb_share_check(p_scope text, p_conversation text, p_docs text[])
  RETURNS TABLE (doc_id text, someone_cannot_read boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT d.doc, EXISTS (SELECT FROM br_ref_conversation_people(p_scope, p_conversation) p
                           WHERE NOT br_kb_user_can_read(br_tenant(), d.doc, p.user_id))
      FROM (SELECT DISTINCT unnest(p_docs) AS doc) d
     WHERE br_tenant() IS NOT NULL AND br_user() IS NOT NULL AND cardinality(p_docs) BETWEEN 1 AND 10
       AND br_kb_user_can_read(br_tenant(), d.doc, br_user())
       AND EXISTS (SELECT FROM br_ref_conversation_people(p_scope, p_conversation)) $$;
REVOKE ALL ON FUNCTION br_kb_share_check(text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_share_check(text, text, text[]) TO brain_ripple_app;

