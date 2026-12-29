-- Existing shares and writers that omit the role keep their current permissions.
ALTER TABLE kb_doc_shares ADD COLUMN role text NOT NULL DEFAULT 'edit'
  CHECK (role IN ('view', 'edit'));

CREATE OR REPLACE FUNCTION br_kb_can_manage(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce((SELECT br_kb_can_read(p_tenant, p_doc) AND src.canonical = 'postgres'
        AND ((sp.kind = 'personal' AND sp.owner_id = br_user())
          OR (sp.kind <> 'personal'
            AND coalesce(br_kb_tier_rank((SELECT t.tier FROM member_tiers t
                  WHERE t.tenant_id = p_tenant AND t.user_id = br_user())), 0) >= 1
            AND (
              sp.kind = 'tenant'
              OR (sp.kind = 'channel' AND EXISTS (SELECT FROM channel_members m
                    WHERE m.tenant_id = p_tenant AND m.channel_id = sp.channel_id AND m.user_id = br_user()))
              OR (sp.kind = 'unit' AND EXISTS (SELECT FROM org_unit_members m
                    WHERE m.tenant_id = p_tenant AND m.unit_id = sp.unit_id
                      AND m.member_kind = 'user' AND m.member_id = br_user()))
              OR EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = p_tenant AND x.doc_id = d.id
                    AND x.role = 'edit' AND (
                      (x.subject = 'user' AND x.subject_id = br_user())
                      OR (x.subject = 'group' AND EXISTS (SELECT FROM group_members g WHERE g.tenant_id = p_tenant
                            AND g.group_id = x.subject_id AND g.user_id = br_user()))
                      OR (x.subject = 'channel' AND EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
                            AND m.channel_id = x.subject_id AND m.user_id = br_user()))))
            )))
      FROM kb_docs d
      JOIN kb_sources src ON src.tenant_id = d.tenant_id AND src.id = d.source_id
      JOIN kb_spaces sp ON sp.tenant_id = d.tenant_id AND sp.id = d.space_id
      WHERE d.tenant_id = p_tenant AND d.id = p_doc AND p_tenant = br_tenant() AND br_user() IS NOT NULL), false) $$;

