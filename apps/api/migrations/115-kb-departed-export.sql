
-- The workspaces the caller left within the grace (and has not rejoined): name and the end of the grace only.
CREATE FUNCTION br_departed_tenants() RETURNS TABLE (tenant_id text, name text, export_until timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NULL THEN
      RAISE EXCEPTION 'departed export: no user' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT d.tenant_id, t.name, d.left_at + br_kb_personal_space_export_grace()
        FROM member_departures d JOIN tenants t ON t.id = d.tenant_id
        WHERE d.user_id = br_user() AND d.left_at > now() - br_kb_personal_space_export_grace()
          AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = d.tenant_id AND m."userId" = d.user_id)
        ORDER BY 3, 1;
  END $$;
REVOKE ALL ON FUNCTION br_departed_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_departed_tenants() TO brain_ripple_app;

-- The caller's own personal documents in p_tenant, only while the grace lasts. Never another space, a document
-- shared with them, channels, tasks or DMs. One refusal (42501) for everything else: no user, never a member, still a
-- member, rejoined, past the grace, or a workspace they never left; the API answers all of them with the same 404.
CREATE FUNCTION br_departed_export(p_tenant text)
  RETURNS TABLE (path text, title text, body text, frontmatter jsonb, updated_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NULL OR NOT EXISTS (
        SELECT FROM member_departures d
          WHERE d.tenant_id = p_tenant AND d.user_id = br_user()
            AND d.left_at > now() - br_kb_personal_space_export_grace()
            AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = d.tenant_id AND m."userId" = d.user_id)) THEN
      RAISE EXCEPTION 'departed export: not within an export grace' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT doc.path, doc.title, doc.body,
          jsonb_build_object('title', doc.title, 'classification', doc.declared_level), doc.updated_at
        FROM kb_docs doc JOIN kb_spaces s ON s.tenant_id = doc.tenant_id AND s.id = doc.space_id
        WHERE doc.tenant_id = p_tenant AND s.kind = 'personal' AND s.owner_id = br_user()
        ORDER BY doc.path
        LIMIT 5000;
  END $$;
REVOKE ALL ON FUNCTION br_departed_export(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_departed_export(text) TO brain_ripple_app;

-- Removing a member deletes their sessions, and sign-in (auth.ts maySignIn) admits only members and invitees, so without
-- this the departed person could never reach the export. Answers one yes or no, for the sign-in workspace (br_tenant()):
-- does this verified address belong to someone who left it within the grace? The session it opens has no workspace, as
-- for an invitee who has not accepted yet. Past the grace: no sign-in.
CREATE FUNCTION br_departed_may_sign_in(p_email text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (
    SELECT FROM member_departures d JOIN "user" u ON u.id = d.user_id
      WHERE d.tenant_id = br_tenant() AND lower(u.email) = lower(p_email) AND u."emailVerified"
        AND d.left_at > now() - br_kb_personal_space_export_grace()) $$;
REVOKE ALL ON FUNCTION br_departed_may_sign_in(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_departed_may_sign_in(text) TO brain_ripple_app;
