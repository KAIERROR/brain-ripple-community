-- The question before a move (213 br_kb_move_readers) for someone below the core tier, with two rules said more simply.
-- Everything else is as it was: who gets an answer, what the core tier is told, and grew, which only the audit has.
--   A share with one person by name counts neither before nor after the move. So someone who is new among the people of
--   the space is named also when the document was shared with them already.
--   Where a lower tier is enough afterwards, the move always asks and others is always true. It no longer matters
--   whether somebody else has the space or a share now.
-- Both can ask where nobody new reads the document. It still asks each time grew is true:
--   With a lower level it always asks. Otherwise someone new reads the document by the target space only: a share would
--   have let them read it before, because it stays with the document. They are new on that space's list, and the mover
--   sees that list.
-- As in 213, people are counted as they are now, the answer does not say who is in a group or in a channel the mover may
-- not read, and nobody is named for a company-wide space.
-- The same signature, so the grants of 213 stay: the API may run it, and nobody else.
CREATE OR REPLACE FUNCTION br_kb_move_readers(p_doc text, p_space text, p_level text)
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
           SELECT c.core AS exact, NOT c.core
                    AND br_kb_tier_rank(br_kb_level_tier(t.level)) < br_kb_tier_rank(br_kb_level_tier(f.level)) AS eased
             FROM places f JOIN places t ON t.side = 'to' CROSS JOIN (SELECT coalesce(br_tier() = 'core', false) AS core) c
            WHERE f.side = 'from'),
         shares AS MATERIALIZED (
           SELECT x.subject, x.subject_id, x.subject = 'user'
                    OR (x.subject = 'channel' AND br_can_read_channel(x.tenant_id, x.subject_id)) AS seen
             FROM kb_doc_shares x WHERE x.tenant_id = br_tenant() AND x.doc_id = p_doc),
         shared AS MATERIALIZED (
           SELECT w.user_id, bool_or(w.seen) AS seen, bool_or(w.seen AND NOT w.by_name) AS listed FROM (
             SELECT x.subject_id AS user_id, x.seen, true AS by_name FROM shares x WHERE x.subject = 'user'
             UNION ALL
             SELECT g.user_id, x.seen, false FROM shares x JOIN group_members g
                 ON g.tenant_id = br_tenant() AND g.group_id = x.subject_id WHERE x.subject = 'group'
             UNION ALL
             SELECT m.user_id, x.seen, false FROM shares x JOIN channel_members m
                 ON m.tenant_id = br_tenant() AND m.channel_id = x.subject_id WHERE x.subject = 'channel') w
            GROUP BY w.user_id),
         reach AS (
           SELECT m.user_id, p.side,
                  i.owns OR (i.cleared AND (i.inside OR h.user_id IS NOT NULL)) AS reads,
                  (p.seen AND i.owns) OR (i.cleared AND ((p.seen AND i.inside) OR coalesce(h.seen, false))) AS reads_seen,
                  (p.seen AND (i.owns OR i.inside)) OR coalesce(h.listed, false) AS listed_seen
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
           SELECT a.user_id, a.reads AND NOT b.reads AS grew,
                  CASE WHEN v.exact THEN a.reads_seen AND NOT b.reads_seen
                       ELSE a.listed_seen AND NOT b.listed_seen END AS seen
             FROM reach a JOIN reach b ON b.user_id = a.user_id AND b.side = 'from' CROSS JOIN asker v
            WHERE a.side = 'to' AND a.user_id <> br_user()),
         asked AS (
           SELECT g.user_id, g.seen FROM gains g CROSS JOIN asker v
            WHERE g.seen OR (v.exact AND g.grew)),
         named AS (
           SELECT g.user_id, u.name FROM asked g JOIN "user" u ON u.id = g.user_id JOIN places t ON t.side = 'to'
             CROSS JOIN asker v
            WHERE g.seen AND (t.kind <> 'tenant' OR v.exact))
    SELECT EXISTS (SELECT FROM gains g WHERE g.grew),
           v.eased OR EXISTS (SELECT FROM asked),
           coalesce((SELECT jsonb_agg(jsonb_build_object('user_id', n.user_id, 'name', n.name) ORDER BY n.name, n.user_id)
             FROM (SELECT x.user_id, x.name FROM named x ORDER BY x.name, x.user_id LIMIT 50) n), '[]'::jsonb),
           (SELECT count(*)::int FROM named),
           v.eased OR EXISTS (SELECT FROM asked g WHERE NOT EXISTS (SELECT FROM named n WHERE n.user_id = g.user_id))
      FROM asker v $$;

