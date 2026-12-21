-- A personal space holds nothing above what its owner's tier may read now. The owner reads every document in it whatever
-- its level (102), so its ceiling is the owner's current tier, and a custom max_level can only lower it, as for a
-- project. An owner with no tier gets no ceiling (NULL): nothing compares as at or below it. Other kinds are as in 098.
CREATE OR REPLACE FUNCTION br_kb_space_ceiling(p_tenant text, p_space text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT CASE
      WHEN sp.kind = 'unit' THEN
        CASE WHEN sp.max_level IS NOT NULL AND br_kb_level_rank(sp.max_level) < br_kb_level_rank(u.data_level)
          THEN sp.max_level ELSE u.data_level END
      WHEN sp.kind = 'personal' THEN
        CASE WHEN sp.max_level IS NOT NULL AND br_kb_level_rank(sp.max_level) < br_kb_level_rank(o.level)
          THEN sp.max_level ELSE o.level END
      ELSE coalesce(sp.max_level, CASE sp.kind WHEN 'channel' THEN 'confidential' WHEN 'tenant' THEN 'secret' ELSE o.level END)
    END
      FROM kb_spaces sp
      LEFT JOIN org_units u ON u.tenant_id = sp.tenant_id AND u.id = sp.unit_id AND u.kind = 'project'
      LEFT JOIN LATERAL (SELECT CASE t.tier WHEN 'core' THEN 'secret' WHEN 'inner' THEN 'confidential'
                                           WHEN 'outer' THEN 'internal' ELSE 'public' END AS level
          FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = sp.owner_id) o ON true
      WHERE sp.tenant_id = p_tenant AND sp.id = p_space AND p_tenant = br_tenant() $$;
REVOKE ALL ON FUNCTION br_kb_space_ceiling(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_space_ceiling(text, text) TO brain_ripple_app;

-- A sync leaves out a file above a personal space's ceiling and writes the rest; an import takes none. The run
-- keeps only how many and why.
ALTER TABLE kb_sync_runs DROP CONSTRAINT kb_sync_runs_error_kind_check;
ALTER TABLE kb_sync_runs ADD CONSTRAINT kb_sync_runs_error_kind_check
  CHECK (error_kind IN ('auth', 'not_found', 'network', 'too_large', 'other', 'import_incomplete', 'import_empty',
    'above_owner_level', 'import_above_owner_level'));
ALTER TABLE kb_sources DROP CONSTRAINT kb_sources_last_error_check;
ALTER TABLE kb_sources ADD CONSTRAINT kb_sources_last_error_check
  CHECK (last_error IN ('auth', 'not_found', 'network', 'too_large', 'other', 'import_incomplete', 'import_empty',
    'above_owner_level', 'import_above_owner_level'));
