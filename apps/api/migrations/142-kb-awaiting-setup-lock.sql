-- A knowledge folder that is new is read by nobody until it is set up: not by the core tier, not through a share and not
-- through the search index.

-- ---- What nobody reads -------------------------------------------------------------------------------------------
-- Each word for word the latest one before it (three from 102, br_kb_can_add from 098) plus "the space is set up".
-- Change one there and it must change here. Every read rule on kb_docs, kb_links, kb_chunks, kb_revisions and
-- kb_folders, and the manage and edit rights, ask one of these, so no table rule changes.
CREATE OR REPLACE FUNCTION br_kb_can_read(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc AND s.frozen_at IS NULL
                  AND NOT s.awaiting_setup)
    SELECT coalesce((SELECT
      ((d.kind = 'personal' AND d.owner_id = br_user())
      OR ((
            d.kind = 'tenant'
            OR (d.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                  AND m.channel_id = d.channel_id AND m.user_id = br_user()))
            OR (d.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant
                  AND m.unit_id = d.unit_id AND m.member_kind = 'user' AND m.member_id = br_user()))
            OR EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = p_tenant AND x.doc_id = d.id AND (
                 (x.subject = 'user' AND x.subject_id = br_user())
                 OR (x.subject = 'group' AND EXISTS (SELECT FROM group_members g WHERE g.tenant_id = p_tenant
                       AND g.group_id = x.subject_id AND g.user_id = br_user()))
                 OR (x.subject = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                       AND m.channel_id = x.subject_id AND m.user_id = br_user())))))
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(d.data_level))))
      AND NOT EXISTS (SELECT FROM authz_sync a WHERE a.tenant_id = p_tenant AND a.object_type = 'kb_doc'
            AND a.object_id = d.id AND a.synced_version < a.version)
      FROM d, me), false) $$;

CREATE OR REPLACE FUNCTION br_kb_user_can_read(p_tenant text, p_doc text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_user
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc AND d.trashed_at IS NULL
                  AND s.frozen_at IS NULL AND NOT s.awaiting_setup)
    SELECT coalesce((SELECT
      ((d.kind = 'personal' AND d.owner_id = p_user)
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
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(d.data_level))))
      AND NOT EXISTS (SELECT FROM authz_sync a WHERE a.tenant_id = p_tenant AND a.object_type = 'kb_doc'
            AND a.object_id = d.id AND a.synced_version < a.version)
      FROM d, me), false) $$;

CREATE OR REPLACE FUNCTION br_kb_can_see_space(p_tenant text, p_space text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         s AS (SELECT s.kind, s.channel_id, s.owner_id, s.unit_id, coalesce(s.classification, 'public') AS level
                 FROM kb_spaces s WHERE s.tenant_id = p_tenant AND s.id = p_space AND s.frozen_at IS NULL
                  AND NOT s.awaiting_setup)
    SELECT coalesce((SELECT
      (s.kind = 'personal' AND s.owner_id = br_user())
      OR ((s.kind = 'tenant'
            OR (s.kind = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                  AND m.channel_id = s.channel_id AND m.user_id = br_user()))
            OR (s.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant
                  AND m.unit_id = s.unit_id AND m.member_kind = 'user' AND m.member_id = br_user())))
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(s.level)))
      FROM s, me), false) $$;

-- Nothing is moved into a folder that waits either: the document would vanish for everyone at once.
CREATE OR REPLACE FUNCTION br_kb_can_add(p_tenant text, p_space text, p_level text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT coalesce(br_kb_tier_rank((SELECT t.tier FROM member_tiers t
                  WHERE t.tenant_id = p_tenant AND t.user_id = br_user())), 0) AS rank)
    SELECT coalesce((SELECT src.canonical = 'postgres'
        AND CASE sp.kind
              WHEN 'personal' THEN sp.owner_id = br_user()
              WHEN 'channel' THEN me.rank >= 1 AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                                    AND m.channel_id = sp.channel_id AND m.user_id = br_user())
              WHEN 'unit' THEN me.rank >= 1 AND br_unit_open(p_tenant, sp.unit_id)
                AND EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = p_tenant AND m.unit_id = sp.unit_id
                  AND m.member_kind = 'user' AND m.member_id = br_user())
              ELSE me.rank >= 1 END
        AND me.rank >= br_kb_level_rank(p_level)
        AND br_kb_level_rank(p_level) <= br_kb_level_rank(br_kb_space_ceiling(p_tenant, p_space))
      FROM kb_spaces sp
      JOIN kb_sources src ON src.tenant_id = sp.tenant_id AND src.id = sp.source_id
      CROSS JOIN me
      WHERE sp.tenant_id = p_tenant AND sp.id = p_space AND p_tenant = br_tenant() AND br_user() IS NOT NULL
        AND NOT sp.awaiting_setup), false) $$;

-- ---- OpenFGA says the same -----------------------------------------------------------------------------------------
-- No real channel: 'channel' with a null channel_id is how a waiting space says "nobody". kbSpaceTuples writes only its
-- tenant tuple for that, in this release and the one before it, so the API and this file may go out in any order.
CREATE OR REPLACE FUNCTION br_authz_kb_space(p_space text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE WHEN s.awaiting_setup
          THEN jsonb_build_object('kind', 'channel', 'channel_id', NULL, 'owner_id', NULL, 'unit_id', NULL)
          ELSE jsonb_build_object('kind', s.kind, 'channel_id', s.channel_id, 'owner_id', s.owner_id, 'unit_id', s.unit_id) END
        FROM kb_spaces s WHERE s.tenant_id = br_tenant() AND s.id = p_space $$;

CREATE OR REPLACE FUNCTION br_authz_kb_doc(p_doc text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('space_id', d.space_id, 'level', d.data_level,
          'shares', coalesce((SELECT jsonb_agg(jsonb_build_object('subject', x.subject, 'subject_id', x.subject_id)
            ORDER BY x.subject, x.subject_id) FROM kb_doc_shares x WHERE x.tenant_id = d.tenant_id AND x.doc_id = d.id
              AND NOT EXISTS (SELECT FROM kb_spaces s WHERE s.tenant_id = d.tenant_id AND s.id = d.space_id
                AND s.awaiting_setup)), '[]'::jsonb))
        FROM kb_docs d WHERE d.tenant_id = br_tenant() AND d.id = p_doc $$;

-- Folders already waiting when this runs: their tuples still name the core tier and the shares, so they are sent
-- again. The API's sync sweep sends every row whose version is ahead; until then the document is pending as well.
INSERT INTO authz_sync (tenant_id, object_type, object_id)
  SELECT s.tenant_id, 'kb_space', s.id FROM kb_spaces s WHERE s.awaiting_setup
  UNION ALL
  SELECT d.tenant_id, 'kb_doc', d.id FROM kb_docs d JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
    WHERE s.awaiting_setup
  ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET version = authz_sync.version + 1, updated_at = now();

-- ---- The search index --------------------------------------------------------------------------------------------
-- The text of a waiting folder is not indexed. What was indexed before this file goes; the API indexes the folder once
-- it is set up.
DELETE FROM kb_chunks c USING kb_docs d, kb_spaces s
  WHERE d.tenant_id = c.tenant_id AND d.id = c.doc_id AND s.tenant_id = d.tenant_id AND s.id = d.space_id
    AND s.awaiting_setup;

-- ---- What the core tier sees to set it up --------------------------------------------------------------------------
-- The waiting folders of one source with how many documents each holds. Never a title or a path.
CREATE FUNCTION br_kb_setup_folders(p_source text) RETURNS TABLE (space_id text, folder text, doc_count bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT s.id, s.folder, (SELECT count(*) FROM kb_docs d WHERE d.tenant_id = s.tenant_id AND d.space_id = s.id)
      FROM kb_spaces s
      WHERE s.tenant_id = br_tenant() AND s.source_id = p_source AND s.awaiting_setup AND br_kb_is_core(br_user())
      ORDER BY s.folder $$;
REVOKE ALL ON FUNCTION br_kb_setup_folders(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_setup_folders(text) TO brain_ripple_app;

