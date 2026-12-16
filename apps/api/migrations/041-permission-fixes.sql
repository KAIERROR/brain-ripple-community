
ALTER TABLE core_tier_changes DROP CONSTRAINT core_tier_changes_subject_shape;
ALTER TABLE core_tier_changes ADD CONSTRAINT core_tier_changes_subject_shape CHECK (
  (subject = 'user' AND kind IN ('downgrade', 'remove') AND target_id ~ '^usr_' AND (to_tier IS NULL OR to_tier <> 'core')
    AND from_channel_scope_id IS NULL AND to_channel_scope_id IS NULL)
  OR (subject = 'user' AND kind = 'promote' AND target_id ~ '^usr_' AND from_tier IN ('inner', 'outer', 'guest')
    AND to_tier = 'core' AND effective_at IS NULL AND from_channel_scope_id IS NULL AND to_channel_scope_id IS NULL)
  OR (subject = 'agent' AND kind = 'promote' AND target_id ~ '^agt_' AND to_tier IS NOT NULL AND effective_at IS NULL
    AND from_channel_scope_id IS NULL AND to_channel_scope_id IS NULL)
  OR (subject = 'agent' AND kind = 'scope' AND target_id ~ '^agt_' AND from_tier IS NULL AND to_tier IS NULL
    AND from_channel_scope_id IS NOT NULL AND effective_at IS NULL));

DROP POLICY channel_create ON channels;
CREATE POLICY channel_create ON channels FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND created_by = br_user() AND br_tier() IN ('core', 'inner'));

CREATE OR REPLACE FUNCTION br_remove_member(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_is_admin() OR p_user = br_user() THEN
      RAISE EXCEPTION 'member removal denied' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY DELETE FROM channel_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'channel'::text, m.channel_id;
    RETURN QUERY DELETE FROM group_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'group'::text, m.group_id;
    RETURN QUERY DELETE FROM agent_grants g WHERE g.tenant_id = br_tenant()
      AND g.subject = 'user' AND g.subject_id = p_user RETURNING 'agent'::text, g.agent_id;
    RETURN QUERY DELETE FROM agent_exclusions e WHERE e.tenant_id = br_tenant()
      AND e.subject = 'user' AND e.subject_id = p_user RETURNING 'agent'::text, e.agent_id;
    RETURN QUERY SELECT 'agent'::text, a.id FROM agents a
      WHERE a.tenant_id = br_tenant() AND a.kind = 'team' AND a.owner_id = p_user;
    RETURN QUERY DELETE FROM kb_doc_shares x USING kb_docs d, kb_spaces s
      WHERE x.tenant_id = br_tenant() AND d.tenant_id = x.tenant_id AND d.id = x.doc_id
        AND s.tenant_id = d.tenant_id AND s.id = d.space_id AND s.kind = 'personal' AND s.owner_id = p_user
      RETURNING 'kb_doc'::text, x.doc_id;
    RETURN QUERY DELETE FROM kb_doc_shares x WHERE x.tenant_id = br_tenant() AND x.subject = 'user'
      AND x.subject_id = p_user RETURNING 'kb_doc'::text, x.doc_id;
    UPDATE bridges b SET revoked_at = now() WHERE b.tenant_id = br_tenant() AND b.owner_id = p_user AND b.revoked_at IS NULL;
    DELETE FROM "session" WHERE "userId" = p_user;
    UPDATE "invitation" i SET status = 'canceled' FROM "user" u
      WHERE i."organizationId" = br_tenant() AND lower(i.email) = lower(u.email)
        AND u.id = p_user AND i.status = 'pending';
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;
REVOKE ALL ON FUNCTION br_remove_member(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_remove_member(text) TO brain_ripple_app;

ALTER TABLE kb_spaces ADD COLUMN awaiting_setup boolean NOT NULL DEFAULT false;

ALTER TABLE kb_docs ADD COLUMN unresolved_share text[] NOT NULL DEFAULT '{}';
ALTER TABLE kb_sync_runs ADD COLUMN new_folders text[] NOT NULL DEFAULT '{}';
ALTER TABLE kb_sync_runs ADD COLUMN unresolved_share_list jsonb NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(unresolved_share_list) = 'array' AND jsonb_array_length(unresolved_share_list) <= 200);

-- (5) The sync asks whether a personal space's owner is still a member before it writes that space's shares again.
CREATE FUNCTION br_kb_is_member(p_user text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = p_user) $$;
REVOKE ALL ON FUNCTION br_kb_is_member(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_is_member(text) TO brain_ripple_knowledge;

CREATE FUNCTION br_tier_change_agent(p_agent text) RETURNS TABLE (name text, position_tier text, channel_scope_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT a.name, a.position_tier, a.channel_scope_id FROM agents a
        WHERE a.tenant_id = br_tenant() AND a.id = p_agent AND a.kind = 'team'
          AND EXISTS (SELECT FROM core_tier_changes c WHERE c.tenant_id = a.tenant_id AND c.subject = 'agent'
            AND c.target_id = a.id AND c.status IN ('pending_confirmation', 'cooling_down')) $$;
REVOKE ALL ON FUNCTION br_tier_change_agent(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_tier_change_agent(text) TO brain_ripple_app;
