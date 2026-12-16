
-- Only copies have these. The original may be deleted: its copies stay and lose the pointer (SET NULL on the column
-- only, never tenant_id). origin_revision_id is the original's kb_revisions.rev the copy was last made from.
ALTER TABLE kb_docs
  ADD COLUMN origin_doc_id text,
  ADD COLUMN origin_revision_id int CHECK (origin_revision_id >= 1),
  ADD COLUMN shared_by text,
  ADD COLUMN shared_at timestamptz,
  ADD CONSTRAINT kb_docs_origin FOREIGN KEY (tenant_id, origin_doc_id) REFERENCES kb_docs(tenant_id, id)
    ON DELETE SET NULL (origin_doc_id),
  ADD CONSTRAINT kb_docs_shared CHECK ((shared_by IS NULL) = (shared_at IS NULL)
    AND (shared_by IS NOT NULL OR (origin_doc_id IS NULL AND origin_revision_id IS NULL)));
-- One copy of an original per space: a second share updates it (a new version) instead of adding another.
CREATE UNIQUE INDEX kb_docs_copy ON kb_docs (tenant_id, origin_doc_id, space_id) WHERE origin_doc_id IS NOT NULL;

-- Versions: 'share' is a copy made or updated from its original, signed by the person who shared it. Every other value
-- is the list of 098; its author and Git commit checks already hold for 'share' (an author, no commit).
ALTER TABLE kb_revisions DROP CONSTRAINT kb_revisions_origin_check;
ALTER TABLE kb_revisions ADD CONSTRAINT kb_revisions_origin_check CHECK (
  origin IN ('sync', 'import', 'edit', 'restore', 'rename', 'move', 'archive', 'unarchive', 'trash', 'untrash', 'share'));

CREATE FUNCTION br_kb_share_to_company(p_tenant text, p_doc text, p_space text, p_level text)
  RETURNS TABLE (copy_id text, copy_rev int, copy_level text, created boolean, changed boolean, copy_path text,
    copy_source text, original_path text, original_body text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_user text := br_user();
    v_tier text;
    v_src record;
    v_dst record;
    v_channel text;
    v_channel_level text;
    v_level text;
    v_decl text := p_level;
    v_copy record;
    v_id text;
    v_name text;
    v_stem text;
    v_path text;
    v_n int := 1;
  BEGIN
    IF v_user IS NULL OR br_tenant() IS NULL OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'not the caller''s workspace' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_level IS NULL OR p_level NOT IN ('public', 'internal', 'confidential', 'secret') THEN
      RAISE EXCEPTION 'unknown data level' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT t.tier INTO v_tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = v_user;
    IF coalesce(br_kb_tier_rank(v_tier), 0) < 1 THEN
      RAISE EXCEPTION 'this tier does not share to the company' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT s.channel_id INTO v_channel FROM kb_spaces s WHERE s.tenant_id = p_tenant AND s.id = p_space;
    IF v_channel IS NOT NULL THEN
      PERFORM FROM channels c WHERE c.tenant_id = p_tenant AND c.id = v_channel FOR SHARE OF c;
    END IF;
    PERFORM FROM kb_spaces s WHERE s.tenant_id = p_tenant AND s.id = p_space FOR SHARE OF s;
    -- (1) The caller's own document. Locked, so two shares of the same original line up.
    SELECT d.id, d.path, d.title, d.body, d.headings, d.rev INTO v_src
      FROM kb_docs d
      JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
      JOIN kb_sources so ON so.tenant_id = d.tenant_id AND so.id = d.source_id
     WHERE d.tenant_id = p_tenant AND d.id = p_doc
       AND s.kind = 'personal' AND s.owner_id = v_user AND so.canonical = 'postgres'
       AND d.trashed_at IS NULL
     FOR UPDATE OF d;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not a document of your personal space' USING ERRCODE = 'no_data_found';
    END IF;
    SELECT t.tier INTO v_tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = v_user;
    IF coalesce(br_kb_tier_rank(v_tier), 0) < 1 THEN
      RAISE EXCEPTION 'this tier does not share to the company' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Where to.
    -- The space and its channel were locked in (0): a reclassification in another transaction is held until it
    -- commits, so a new copy is never made at the old floor or above a lowered channel level.
    SELECT s.id, s.source_id, s.folder, s.kind, s.channel_id, coalesce(s.classification, 'public') AS floor,
           so.imported_commit INTO v_dst
      FROM kb_spaces s
      JOIN kb_sources so ON so.tenant_id = s.tenant_id AND so.id = s.source_id
     WHERE s.tenant_id = p_tenant AND s.id = p_space AND s.kind IN ('tenant', 'channel')
       AND NOT s.awaiting_setup AND so.canonical = 'postgres';
    IF FOUND AND v_dst.channel_id IS DISTINCT FROM v_channel THEN
      RAISE EXCEPTION 'the space moved to another channel; try again' USING ERRCODE = 'serialization_failure';
    END IF;
    IF NOT FOUND OR NOT br_kb_can_see_space(p_tenant, p_space) THEN
      RAISE EXCEPTION 'not a company space you may add to' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_dst.kind = 'channel' THEN
      SELECT c.data_level INTO v_channel_level FROM channels c WHERE c.tenant_id = p_tenant AND c.id = v_channel;
    END IF;
    IF v_dst.kind = 'channel' AND NOT EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = p_tenant
         AND m.channel_id = v_dst.channel_id AND m.user_id = v_user) THEN
      RAISE EXCEPTION 'not a member of the channel' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- (3) The copy's level: at least the space's floor and the level the copy this original already has in this
    -- space; at most the caller's tier and the channel's level. The copy row itself is locked (FOR UPDATE): another
    -- transaction that raises it (a space reclassification) is held until it commits, so a lower level is never written.
    v_level := CASE WHEN br_kb_tier_rank(br_kb_level_tier(p_level)) >= br_kb_tier_rank(br_kb_level_tier(v_dst.floor))
                    THEN p_level ELSE v_dst.floor END;
    SELECT d.id, d.rev, d.path, d.title, d.body, d.data_level, d.declared_level,
           d.archived OR d.trashed_at IS NOT NULL AS out_of_use INTO v_copy FROM kb_docs d
     WHERE d.tenant_id = p_tenant AND d.origin_doc_id = p_doc AND d.space_id = p_space FOR UPDATE OF d;
    IF FOUND THEN
      IF v_copy.out_of_use THEN
        RAISE EXCEPTION 'the copy is archived or in the trash' USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF br_kb_tier_rank(br_kb_level_tier(v_copy.data_level)) > br_kb_tier_rank(br_kb_level_tier(v_level)) THEN
        v_level := v_copy.data_level;
      END IF;
      IF br_kb_tier_rank(br_kb_level_tier(v_copy.declared_level)) > br_kb_tier_rank(br_kb_level_tier(v_decl)) THEN
        v_decl := v_copy.declared_level;
      END IF;
    END IF;
    IF br_kb_tier_rank(br_kb_level_tier(v_level)) > br_kb_tier_rank(v_tier) THEN
      RAISE EXCEPTION 'level above your tier' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_dst.kind = 'channel'
       AND br_kb_tier_rank(br_kb_level_tier(v_level)) > br_kb_tier_rank(br_kb_level_tier(v_channel_level)) THEN
      RAISE EXCEPTION 'level above the channel' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF br_kb_level_rank(v_level) > br_kb_level_rank(br_kb_space_ceiling(p_tenant, p_space)) THEN
      RAISE EXCEPTION 'level above the space' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- (4) A second share to the same space updates the copy it made before.
    IF FOUND THEN
      IF v_copy.title = v_src.title AND v_copy.body = v_src.body THEN
        IF v_level IS DISTINCT FROM v_copy.data_level OR v_decl IS DISTINCT FROM v_copy.declared_level THEN
          UPDATE kb_docs SET declared_level = v_decl, data_level = v_level, origin_revision_id = v_src.rev,
                 shared_by = v_user, shared_at = now(), updated_at = now()
           WHERE tenant_id = p_tenant AND id = v_copy.id;
          PERFORM br_authz_mark_pending(p_tenant, 'kb_doc', v_copy.id);
          RETURN QUERY SELECT v_copy.id, v_copy.rev, v_level, false, true, v_copy.path, v_dst.source_id,
            v_src.path, v_src.body;
          RETURN;
        END IF;
        UPDATE kb_docs SET origin_revision_id = v_src.rev WHERE tenant_id = p_tenant AND id = v_copy.id;
        RETURN QUERY SELECT v_copy.id, v_copy.rev, v_copy.data_level, false, false, v_copy.path, v_dst.source_id,
          v_src.path, v_src.body;
        RETURN;
      END IF;
      UPDATE kb_docs SET title = v_src.title, body = v_src.body, headings = v_src.headings, declared_level = v_decl,
             data_level = v_level, rev = v_copy.rev + 1, origin_revision_id = v_src.rev, shared_by = v_user,
             shared_at = now(), updated_at = now()
       WHERE tenant_id = p_tenant AND id = v_copy.id;
      INSERT INTO kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
        SELECT p_tenant, d.id, d.rev, d.path, d.title, d.body, 'share', v_user, now()
          FROM kb_docs d WHERE d.tenant_id = p_tenant AND d.id = v_copy.id;
      DELETE FROM kb_chunks WHERE tenant_id = p_tenant AND doc_id = v_copy.id;
      PERFORM br_authz_mark_pending(p_tenant, 'kb_doc', v_copy.id);
      RETURN QUERY SELECT v_copy.id, v_copy.rev + 1, v_level, false, true, v_copy.path, v_dst.source_id,
        v_src.path, v_src.body;
      RETURN;
    END IF;
    -- A new copy in the space's folder, under the original's file name; a taken name gets ' (2)', ' (3)', ...
    v_name := substr(v_src.path, length(v_src.path) - strpos(reverse(v_src.path), '/') + 2);
    IF strpos(v_src.path, '/') = 0 THEN v_name := v_src.path; END IF;
    v_stem := regexp_replace(v_name, '\.md$', '', 'i');
    LOOP
      v_path := CASE WHEN v_dst.folder = '' THEN '' ELSE v_dst.folder || '/' END
                || CASE WHEN v_n = 1 THEN v_name ELSE v_stem || ' (' || v_n || ').md' END;
      EXIT WHEN NOT EXISTS (SELECT FROM kb_docs d WHERE d.tenant_id = p_tenant AND d.source_id = v_dst.source_id
                              AND d.path = v_path);
      v_n := v_n + 1;
      IF v_n > 100 THEN
        RAISE EXCEPTION 'too many documents with this name' USING ERRCODE = 'unique_violation';
      END IF;
    END LOOP;
    v_id := 'kbd_' || replace(gen_random_uuid()::text, '-', '');
    INSERT INTO kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, archived,
        headings, share, commit, rev, origin_doc_id, origin_revision_id, shared_by, shared_at)
      VALUES (v_id, p_tenant, v_dst.source_id, p_space, v_path, v_src.title, v_src.body, p_level, v_level, false,
        v_src.headings, '[]'::jsonb, v_dst.imported_commit, 1, p_doc, v_src.rev, v_user, now());
    INSERT INTO kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
      VALUES (p_tenant, v_id, 1, v_path, v_src.title, v_src.body, 'share', v_user, now());
    IF v_dst.folder <> '' THEN
      INSERT INTO kb_folders (id, tenant_id, source_id, space_id, path)
        VALUES ('kbf_' || substr(md5(p_tenant || '/' || v_dst.source_id || '/' || v_dst.folder), 1, 24), p_tenant,
          v_dst.source_id, p_space, v_dst.folder)
        ON CONFLICT DO NOTHING;
    END IF;
    PERFORM br_authz_mark_pending(p_tenant, 'kb_doc', v_id);
    RETURN QUERY SELECT v_id, 1, v_level, true, true, v_path, v_dst.source_id, v_src.path, v_src.body;
  END $$;
REVOKE ALL ON FUNCTION br_kb_share_to_company(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_share_to_company(text, text, text, text) TO brain_ripple_app;

CREATE FUNCTION br_kb_set_share_links(p_tenant text, p_copy text, p_links jsonb)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_user text := br_user();
    v_copy record;
  BEGIN
    IF v_user IS NULL OR br_tenant() IS NULL OR p_tenant IS DISTINCT FROM br_tenant() THEN
      RAISE EXCEPTION 'not the caller''s workspace' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT d.id, d.source_id, d.path INTO v_copy FROM kb_docs d
     WHERE d.tenant_id = p_tenant AND d.id = p_copy AND d.origin_doc_id IS NOT NULL
       AND d.shared_by = v_user AND d.shared_at = now()
     FOR UPDATE OF d;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not a copy shared in this transaction' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_links IS NULL OR jsonb_typeof(p_links) <> 'array' OR jsonb_array_length(p_links) > 10000 THEN
      RAISE EXCEPTION 'links must be an array of at most 10,000' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    DELETE FROM kb_links WHERE tenant_id = p_tenant AND from_doc_id = p_copy;
    INSERT INTO kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, anchor)
      SELECT p_tenant, p_copy, l.ord, l.raw, l.target, l.target_key, l.anchor
        FROM jsonb_to_recordset(p_links) AS l(ord int, raw text, target text, target_key text, anchor text);
    -- kb.ts fileKey in SQL: the file name without its folder and .md, lower case.
    UPDATE kb_links l SET to_doc_id = (
        SELECT CASE WHEN count(*) = 1 THEN min(d.id) END FROM kb_docs d
         WHERE d.tenant_id = p_tenant AND d.source_id = v_copy.source_id
           AND lower(regexp_replace(regexp_replace(d.path, '^.*/', ''), '\.md$', '', 'i')) = l.target_key)
      FROM kb_docs f
     WHERE l.tenant_id = p_tenant AND f.tenant_id = p_tenant AND f.id = l.from_doc_id
       AND f.source_id = v_copy.source_id
       AND (l.from_doc_id = p_copy
            OR l.target_key = lower(regexp_replace(regexp_replace(v_copy.path, '^.*/', ''), '\.md$', '', 'i')));
    -- 094: the links above were built from the copy's current text, so a read does not build them again.
    UPDATE kb_docs SET links_rev = rev WHERE tenant_id = p_tenant AND id = p_copy;
  END $$;
REVOKE ALL ON FUNCTION br_kb_set_share_links(text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_set_share_links(text, text, jsonb) TO brain_ripple_app;
