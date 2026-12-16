
CREATE TABLE member_departures (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  left_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX member_departures_due ON member_departures (left_at);
ALTER TABLE member_departures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON member_departures FROM PUBLIC;

ALTER TABLE dm_messages ADD COLUMN files_expired smallint NOT NULL DEFAULT 0 CHECK (files_expired BETWEEN 0 AND 5);
CREATE FUNCTION br_dm_files_expired_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF (CASE TG_OP WHEN 'INSERT' THEN NEW.files_expired <> 0 ELSE NEW.files_expired IS DISTINCT FROM OLD.files_expired END)
        AND current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) THEN
      RAISE EXCEPTION 'files_expired is set by the retention sweep only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER dm_messages_files_expired_guard BEFORE INSERT OR UPDATE ON dm_messages
  FOR EACH ROW EXECUTE FUNCTION br_dm_files_expired_guard();
CREATE INDEX dm_files_owner ON dm_files (tenant_id, owner_id);

-- Removal (br_remove_member) and leaving (br_leave_workspace) both run this: 059's body with the departure recorded.
CREATE OR REPLACE FUNCTION br_remove_member_rows(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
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
    DELETE FROM kb_unanswered_questions WHERE tenant_id = br_tenant() AND asker_id = p_user;
    DELETE FROM agent_folder_items WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM agent_folders WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM sidebar_prefs WHERE tenant_id = br_tenant() AND user_id = p_user;
    INSERT INTO member_departures (tenant_id, user_id, left_at) VALUES (br_tenant(), p_user, now())
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET left_at = excluded.left_at;
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;

-- Coming back through an invitation: 049's body with the departure dropped.
CREATE OR REPLACE FUNCTION br_apply_invitation(p_id text) RETURNS TABLE (channel_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE invited record;
  BEGIN
    SELECT i.* INTO STRICT invited FROM "invitation" i
      JOIN "user" u ON lower(u.email) = lower(i.email)
      JOIN "member" m ON m."userId" = u.id AND m."organizationId" = i."organizationId"
      WHERE i.id = p_id AND i."organizationId" = br_tenant() AND u.id = br_user()
        AND m.xmin = pg_current_xact_id()::xid AND u."emailVerified" AND i.status = 'accepted' AND i."expiresAt" > now();
    IF invited.tier = 'core' AND invited."inviterId" IS DISTINCT FROM br_workspace_admin() THEN
      RAISE EXCEPTION 'core invitation from someone who is not the admin' USING ERRCODE = '42501';
    END IF;
    DELETE FROM member_departures WHERE tenant_id = br_tenant() AND user_id = br_user();
    UPDATE member_tiers SET tier = invited.tier, updated_by = invited."inviterId", updated_at = now()
      WHERE tenant_id = br_tenant() AND user_id = br_user();
    RETURN QUERY
      INSERT INTO channel_members AS cm (tenant_id, channel_id, user_id, role)
        SELECT br_tenant(), unnest(string_to_array(invited."channelIds", ',')), br_user(), 'member'
        ON CONFLICT DO NOTHING RETURNING cm.channel_id;
  END $$;

-- The keep time after leaving: 365 days, the join notice's 「私訊附檔滿 1 年刪除」 (apps/web/src/join-notice-text.ts,
-- 「人與人的私訊」). contracts chat.ts dmFileDepartedKeepDays says the same; an integration test checks they match.
CREATE FUNCTION br_departed_dm_file_keep() RETURNS interval
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$ SELECT interval '365 days' $$;
GRANT EXECUTE ON FUNCTION br_departed_dm_file_keep() TO brain_ripple_app;

-- Workspaces with someone whose keep time is up (the sweep then works in each with withSystemTenant).
CREATE FUNCTION br_departed_dm_file_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT d.tenant_id FROM member_departures d WHERE d.left_at <= now() - br_departed_dm_file_keep() $$;
REVOKE ALL ON FUNCTION br_departed_dm_file_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_departed_dm_file_tenants() TO brain_ripple_app;

-- In the current workspace: deletes every DM file (sent or not) of each person whose keep time is up and who is not a
-- member again, adds the deleted ones to their messages' files_expired, and drops those departure rows. No parameter:
-- callers cannot shorten the keep time. Returns counts only.
CREATE FUNCTION br_purge_departed_dm_files() RETURNS TABLE (people bigint, files bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE due text[]; deleted bigint;
  BEGIN
    IF br_tenant() IS NULL OR br_tenant() = '' THEN
      RAISE EXCEPTION 'departed DM file sweep needs a tenant' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'departed DM file sweep: the function owner cannot bypass row security' USING ERRCODE = '42501';
    END IF;
    WITH gone AS (
      DELETE FROM member_departures d WHERE d.tenant_id = br_tenant() AND d.left_at <= now() - br_departed_dm_file_keep()
        AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = d.tenant_id AND m."userId" = d.user_id)
      RETURNING d.user_id)
      SELECT coalesce(array_agg(user_id), '{}') INTO due FROM gone;
    WITH removed AS (
      DELETE FROM dm_files f WHERE f.tenant_id = br_tenant() AND f.owner_id = ANY (due) RETURNING f.message_id),
    per_message AS (
      SELECT message_id, count(*)::integer AS n FROM removed WHERE message_id IS NOT NULL GROUP BY message_id),
    counted AS (
      UPDATE dm_messages m SET files_expired = least(5, m.files_expired + p.n)
        FROM per_message p WHERE m.tenant_id = br_tenant() AND m.id = p.message_id AND m.deleted_at IS NULL RETURNING 1)
      SELECT (SELECT count(*) FROM removed) INTO deleted FROM (SELECT count(*) FROM counted) AS done;
    RETURN QUERY SELECT cardinality(due)::bigint, deleted;
  END $$;
REVOKE ALL ON FUNCTION br_purge_departed_dm_files() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_purge_departed_dm_files() TO brain_ripple_app;
