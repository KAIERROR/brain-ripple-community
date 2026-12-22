-- Who of some people of the company may read which of some documents, asked once for all of them. The read rule for
-- another person lives here only: br_kb_user_can_read (one document, one person) asks this function, and so does
-- br_kb_channel_readable (206) for every member of a channel at once. The rule is 198's br_kb_user_can_read word for
-- word: a document that is there, not in the trash, not held, in a space that is set up and not frozen, whose OpenFGA
-- change is confirmed; read by its owner in a personal space, or by whoever the space or a share reaches when their
-- tier reads the level. Each person's tier and each document's level are read once instead of once per pair.
-- Only other functions run it: a caller could otherwise ask about anyone of the company.
CREATE FUNCTION br_kb_users_can_read(p_tenant text, p_docs text[], p_users text[])
  RETURNS TABLE (doc_id text, user_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.user_id, br_kb_tier_rank(t.tier) AS rank FROM member_tiers t
                 WHERE t.tenant_id = p_tenant AND t.user_id = ANY (p_users) AND p_tenant = br_tenant()),
         d AS (SELECT d.id, br_kb_tier_rank(br_kb_level_tier(d.data_level)) AS need, s.kind, s.channel_id, s.owner_id,
                      s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = ANY (p_docs) AND d.trashed_at IS NULL
                  AND s.frozen_at IS NULL AND NOT s.awaiting_setup AND NOT d.held
                  AND NOT EXISTS (SELECT FROM authz_sync a WHERE a.tenant_id = p_tenant AND a.object_type = 'kb_doc'
                        AND a.object_id = d.id AND a.synced_version < a.version))
    SELECT d.id, me.user_id FROM d CROSS JOIN me
     WHERE (d.kind = 'personal' AND d.owner_id = me.user_id)
        OR ((
              d.kind = 'tenant'
              OR (d.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                    AND m.channel_id = d.channel_id AND m.user_id = me.user_id))
              OR (d.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant
                    AND m.unit_id = d.unit_id AND m.member_kind = 'user' AND m.member_id = me.user_id))
              OR EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = p_tenant AND x.doc_id = d.id AND (
                   (x.subject = 'user' AND x.subject_id = me.user_id)
                   OR (x.subject = 'group' AND EXISTS (SELECT FROM group_members g WHERE g.tenant_id = p_tenant
                         AND g.group_id = x.subject_id AND g.user_id = me.user_id))
                   OR (x.subject = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                         AND m.channel_id = x.subject_id AND m.user_id = me.user_id)))))
            AND me.rank >= d.need) $$;
REVOKE ALL ON FUNCTION br_kb_users_can_read(text, text[], text[]) FROM PUBLIC;

-- One document and one person: the same rule, asked through the function above. Who may run it does not change.
CREATE OR REPLACE FUNCTION br_kb_user_can_read(p_tenant text, p_doc text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM br_kb_users_can_read(p_tenant, ARRAY[p_doc], ARRAY[p_user])) $$;

-- 206's, with the members' rights asked once for all of them. Still only for a member of the channel, in the caller's
-- own company, and for at most 1,000 documents; every member row counts, also one of someone who has left.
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
    -- Every reader it gives is one of the members, so a document all of them read has as many readers as members.
    SELECT ok.doc_id FROM ok GROUP BY ok.doc_id
    HAVING count(DISTINCT ok.user_id) = (SELECT count(DISTINCT p.user_id) FROM people p) $$;
