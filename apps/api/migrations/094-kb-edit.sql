CREATE FUNCTION br_kb_can_edit(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce((SELECT br_kb_can_read(p_tenant, p_doc) AND src.canonical = 'postgres' AND NOT d.archived
        AND ((sp.kind = 'personal' AND sp.owner_id = br_user())
             OR (sp.kind <> 'personal' AND coalesce(br_kb_tier_rank((SELECT t.tier FROM member_tiers t
                   WHERE t.tenant_id = p_tenant AND t.user_id = br_user())), 0) >= 1))
      FROM kb_docs d
      JOIN kb_sources src ON src.tenant_id = d.tenant_id AND src.id = d.source_id
      JOIN kb_spaces sp ON sp.tenant_id = d.tenant_id AND sp.id = d.space_id
      WHERE d.tenant_id = p_tenant AND d.id = p_doc AND p_tenant = br_tenant() AND br_user() IS NOT NULL), false) $$;
REVOKE ALL ON FUNCTION br_kb_can_edit(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_edit(text, text) TO brain_ripple_app;

-- kb_docs: the text columns only. level, space, source, path, archived and shares stay the sync's.
GRANT UPDATE (title, body, headings, rev, updated_at) ON kb_docs TO brain_ripple_app;
CREATE POLICY kb_edit_app ON kb_docs FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_kb_can_edit(tenant_id, id))
  WITH CHECK (tenant_id = br_tenant() AND br_kb_can_edit(tenant_id, id));

ALTER TABLE kb_revisions ADD COLUMN declared_level text
  CHECK (declared_level IN ('public', 'internal', 'confidential', 'secret'));
-- No foreign key: a version outlives its space (history is never deleted); a deleted space makes it unreadable.
ALTER TABLE kb_revisions ADD COLUMN space_id text;
UPDATE kb_revisions r SET declared_level = d.declared_level, space_id = d.space_id FROM kb_docs d
  WHERE d.tenant_id = r.tenant_id AND d.id = r.doc_id;
ALTER TABLE kb_revisions ALTER COLUMN declared_level SET NOT NULL;
ALTER TABLE kb_revisions ALTER COLUMN space_id SET NOT NULL;
CREATE FUNCTION br_kb_revision_level() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    SELECT d.declared_level, d.space_id INTO NEW.declared_level, NEW.space_id
      FROM kb_docs d WHERE d.tenant_id = NEW.tenant_id AND d.id = NEW.doc_id;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_kb_revision_level() FROM PUBLIC;
CREATE TRIGGER kb_revisions_level BEFORE INSERT ON kb_revisions
  FOR EACH ROW EXECUTE FUNCTION br_kb_revision_level();
CREATE FUNCTION br_kb_revision_level_raise() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE kb_revisions r SET declared_level = NEW.declared_level
      WHERE r.tenant_id = NEW.tenant_id AND r.doc_id = NEW.id
        AND br_kb_tier_rank(br_kb_level_tier(r.declared_level)) < br_kb_tier_rank(br_kb_level_tier(NEW.declared_level));
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_kb_revision_level_raise() FROM PUBLIC;
CREATE TRIGGER kb_docs_level_raise AFTER UPDATE OF declared_level ON kb_docs
  FOR EACH ROW WHEN (br_kb_tier_rank(br_kb_level_tier(NEW.declared_level))
    > br_kb_tier_rank(br_kb_level_tier(OLD.declared_level)))
  EXECUTE FUNCTION br_kb_revision_level_raise();
CREATE FUNCTION br_kb_can_read_revision(p_tenant text, p_doc text, p_level text, p_space text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT br_kb_can_read(p_tenant, p_doc) AND coalesce((SELECT ((sp.kind = 'personal' AND sp.owner_id = br_user() AND p_space = d.space_id)
        OR br_kb_tier_rank((SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant
             AND t.user_id = br_user())) >= br_kb_tier_rank(br_kb_level_tier(p_level)))
        AND (p_space = d.space_id OR br_kb_can_see_space(p_tenant, p_space))
      FROM kb_docs d JOIN kb_spaces sp ON sp.tenant_id = d.tenant_id AND sp.id = d.space_id
      WHERE d.tenant_id = p_tenant AND d.id = p_doc AND p_tenant = br_tenant()), false) $$;
REVOKE ALL ON FUNCTION br_kb_can_read_revision(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_can_read_revision(text, text, text, text) TO brain_ripple_knowledge, brain_ripple_app;
-- Both roles read versions the same way (the knowledge role's list and view, the app role's restore).
DROP POLICY kb_read ON kb_revisions;
CREATE POLICY kb_read ON kb_revisions FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND (br_kb_writer() OR br_kb_can_read_revision(tenant_id, doc_id, declared_level, space_id)));

-- kb_revisions: read what you may read (restore copies an old version); add an edit or restore version signed by you.
-- No UPDATE or DELETE: history is never rewritten.
GRANT SELECT, INSERT ON kb_revisions TO brain_ripple_app;
CREATE POLICY kb_read_app ON kb_revisions FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_kb_can_read_revision(tenant_id, doc_id, declared_level, space_id));
CREATE POLICY kb_edit_app ON kb_revisions FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND author_id = br_user() AND author_name IS NULL AND commit IS NULL
    AND origin IN ('edit', 'restore') AND br_kb_can_edit(tenant_id, doc_id));

ALTER TABLE kb_docs ADD COLUMN links_rev int NOT NULL DEFAULT 0 CHECK (links_rev >= 0);
UPDATE kb_docs SET links_rev = rev;
