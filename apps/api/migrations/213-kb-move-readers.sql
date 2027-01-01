-- Moving a document can let more people read it. Before the move is written the API asks here who may read it that does
-- not read it now, and without the mover's explicit confirmation it writes nothing.
-- Who reads is br_kb_users_can_read's rule (211): the owner of a personal space, or the tier for the level together with
-- the space's people or a share of the document. Shares stay with a moved document, so they count on both sides. People
-- are counted as they are now; someone who joins the space later is not part of this question. A change of the document
-- that the permission service has not confirmed yet is not looked at: such a document cannot be opened, so not moved.
--   grew:   someone reads it afterwards who does not read it now. This goes into the audit only, never into an answer.
-- The core tier, which sees every member's tier (manage_tiers), is told who will read it:
--   asks:   grew, or it looks so to the mover, who does not see every way in (a group's people, a channel they may not
--           read, a space they are not in). Asking then too keeps the answer from saying who is in one of those.
--   people: up to 50 of them by name, by the ways in the mover sees.
--   others: there are more, who are not named and not counted.
-- Anyone else is told who may read it. Nothing in that answer depends on the tier of another person:
--   asks:   someone is in the space who was not there before, by the ways in the mover sees; or a lower tier is enough
--           afterwards and someone else has the space or a share. So it asks each time grew is true, and at times when
--           nobody new reads the document.
--   people: up to 50 of those who were not there before, by name. For a company-wide space nobody is named.
--   others: there may be more: always where a lower tier is enough, and for a company-wide space.
-- It answers only someone who may edit the document and sees the space, in their own company; anyone else gets no row,
-- which the API takes as a refusal.
CREATE FUNCTION br_kb_move_readers(p_doc text, p_space text, p_level text)
  RETURNS TABLE (grew boolean, asks boolean, people jsonb, people_count int, others boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH places AS (
           SELECT 'from' AS side, s.kind, s.channel_id, s.owner_id, s.unit_id, d.data_level AS level,
                  br_kb_can_see_space(d.tenant_id, s.id) AS seen
             FROM kb_docs d JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
            WHERE d.tenant_id = br_tenant() AND d.id = p_doc AND br_kb_can_edit(d.tenant_id, d.id)
           UNION ALL
           SELECT 'to', s.kind, s.channel_id, s.owner_id, s.unit_id, p_level, true
             FROM kb_spaces s
            WHERE s.tenant_id = br_tenant() AND s.id = p_space AND br_kb_can_see_space(s.tenant_id, s.id)),
         asker AS (
           SELECT coalesce(br_tier() = 'core', false) AS exact,
                  br_kb_tier_rank(br_kb_level_tier(t.level)) < br_kb_tier_rank(br_kb_level_tier(f.level)) AS eased
             FROM places f JOIN places t ON t.side = 'to' WHERE f.side = 'from'),
         shares AS MATERIALIZED (
           SELECT x.subject, x.subject_id, x.subject = 'user'
                    OR (x.subject = 'channel' AND br_can_read_channel(x.tenant_id, x.subject_id)) AS seen
             FROM kb_doc_shares x WHERE x.tenant_id = br_tenant() AND x.doc_id = p_doc),
         shared AS MATERIALIZED (
           SELECT w.user_id, bool_or(w.seen) AS seen FROM (
             SELECT x.subject_id AS user_id, x.seen FROM shares x WHERE x.subject = 'user'
             UNION ALL
             SELECT g.user_id, x.seen FROM shares x JOIN group_members g
                 ON g.tenant_id = br_tenant() AND g.group_id = x.subject_id WHERE x.subject = 'group'
             UNION ALL
             SELECT m.user_id, x.seen FROM shares x JOIN channel_members m
                 ON m.tenant_id = br_tenant() AND m.channel_id = x.subject_id WHERE x.subject = 'channel') w
            GROUP BY w.user_id),
         reach AS (
           SELECT m.user_id, p.side,
                  i.owns OR (i.cleared AND (i.inside OR h.user_id IS NOT NULL)) AS reads,
                  (p.seen AND i.owns) OR (i.cleared AND ((p.seen AND i.inside) OR coalesce(h.seen, false))) AS reads_seen,
                  i.owns OR i.inside OR h.user_id IS NOT NULL AS listed,
                  (p.seen AND (i.owns OR i.inside)) OR coalesce(h.seen, false) AS listed_seen
             FROM member_tiers m CROSS JOIN places p
             LEFT JOIN shared h ON h.user_id = m.user_id
             CROSS JOIN LATERAL (SELECT
               coalesce(p.kind = 'personal' AND p.owner_id = m.user_id, false) AS owns,
               br_kb_tier_rank(m.tier) >= br_kb_tier_rank(br_kb_level_tier(p.level)) AS cleared,
               p.kind = 'tenant'
                 OR (p.kind = 'channel' AND EXISTS (SELECT FROM channel_members c WHERE c.tenant_id = m.tenant_id
                       AND c.channel_id = p.channel_id AND c.user_id = m.user_id))
                 OR (p.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members o WHERE o.tenant_id = m.tenant_id
                       AND o.unit_id = p.unit_id AND o.member_kind = 'user' AND o.member_id = m.user_id)) AS inside) i
            WHERE m.tenant_id = br_tenant()),
         gains AS (
           SELECT a.user_id, a.reads AND NOT b.reads AS grew, NOT v.exact AND v.eased AND a.listed AS eased,
                  CASE WHEN v.exact THEN a.reads_seen AND NOT b.reads_seen
                       ELSE a.listed_seen AND NOT b.listed_seen END AS seen
             FROM reach a JOIN reach b ON b.user_id = a.user_id AND b.side = 'from' CROSS JOIN asker v
            WHERE a.side = 'to' AND a.user_id <> br_user()),
         asked AS (
           SELECT g.user_id, g.seen, g.eased FROM gains g CROSS JOIN asker v
            WHERE g.seen OR g.eased OR (v.exact AND g.grew)),
         named AS (
           SELECT g.user_id, u.name FROM asked g JOIN "user" u ON u.id = g.user_id JOIN places t ON t.side = 'to'
             CROSS JOIN asker v
            WHERE g.seen AND (t.kind <> 'tenant' OR v.exact))
    SELECT EXISTS (SELECT FROM gains g WHERE g.grew),
           EXISTS (SELECT FROM asked),
           coalesce((SELECT jsonb_agg(jsonb_build_object('user_id', n.user_id, 'name', n.name) ORDER BY n.name, n.user_id)
             FROM (SELECT x.user_id, x.name FROM named x ORDER BY x.name, x.user_id LIMIT 50) n), '[]'::jsonb),
           (SELECT count(*)::int FROM named),
           EXISTS (SELECT FROM asked g WHERE g.eased OR NOT EXISTS (SELECT FROM named n WHERE n.user_id = g.user_id))
      FROM asker $$;
REVOKE ALL ON FUNCTION br_kb_move_readers(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_move_readers(text, text, text) TO brain_ripple_app;

