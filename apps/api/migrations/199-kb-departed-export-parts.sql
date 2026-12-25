-- The departed member's export in parts. The API reads the size of every document first, plans the parts, then reads
-- the texts of one part, a little at a time. Who may export does not change: the one check below runs in both functions,
-- so again for every part.
DROP FUNCTION br_departed_export(text);

-- One refusal (42501) for everything else: no user, never a member, still a member, back again, past the grace, or a
-- workspace they never left; the API answers all of them with the same 404. Only the two functions below call it.
CREATE FUNCTION br_departed_export_check(p_tenant text) RETURNS void
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NULL OR NOT EXISTS (
        SELECT FROM member_departures d
          WHERE d.tenant_id = p_tenant AND d.user_id = br_user()
            AND d.left_at > now() - br_kb_personal_space_export_grace()
            AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = d.tenant_id AND m."userId" = d.user_id)) THEN
      RAISE EXCEPTION 'departed export: not within an export grace' USING ERRCODE = '42501';
    END IF;
  END $$;
REVOKE ALL ON FUNCTION br_departed_export_check(text) FROM PUBLIC;

-- Every document of the caller's own personal folder, in the order the parts are cut in: where it is and how large its
-- title and text are, never the text: the API plans the parts from it. A held document and a folder that is not set up
-- are left out, here and below; br_departed_export_held says how many are held.
CREATE FUNCTION br_departed_export_index(p_tenant text) RETURNS TABLE (id text, path text, bytes int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_departed_export_check(p_tenant);
    RETURN QUERY
      SELECT doc.id, doc.path, octet_length(doc.title) + octet_length(doc.body)
        FROM kb_docs doc JOIN kb_spaces s ON s.tenant_id = doc.tenant_id AND s.id = doc.space_id
        WHERE doc.tenant_id = p_tenant AND s.kind = 'personal' AND s.owner_id = br_user()
          AND NOT s.awaiting_setup
          AND NOT doc.held
        ORDER BY doc.path, doc.id;
  END $$;
REVOKE ALL ON FUNCTION br_departed_export_index(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_departed_export_index(text) TO brain_ripple_app;

-- The documents asked for, in the same order. An id that is not in the list above gives no row: every condition is
-- repeated here, because the ids come from the caller.
CREATE FUNCTION br_departed_export(p_tenant text, p_ids text[])
  RETURNS TABLE (path text, title text, body text, frontmatter jsonb, updated_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM br_departed_export_check(p_tenant);
    RETURN QUERY
      SELECT doc.path, doc.title, doc.body,
          jsonb_build_object('title', doc.title, 'classification', doc.declared_level), doc.updated_at
        FROM kb_docs doc JOIN kb_spaces s ON s.tenant_id = doc.tenant_id AND s.id = doc.space_id
        WHERE doc.tenant_id = p_tenant AND doc.id = ANY (p_ids) AND s.kind = 'personal' AND s.owner_id = br_user()
          AND NOT s.awaiting_setup
          AND NOT doc.held
        ORDER BY doc.path, doc.id;
  END $$;
REVOKE ALL ON FUNCTION br_departed_export(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_departed_export(text, text[]) TO brain_ripple_app;

