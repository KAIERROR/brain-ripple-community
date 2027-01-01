-- A channel's creator reads it, and may put themselves in it as its owner, through created_by only until anyone has
-- ever been in it: the moment it is made, before the creator's own owner row. From then on a private channel is read by
-- being in it, so a creator who leaves it reads it no more and cannot add themselves back, also once everyone else has
-- gone. Public channels and the data level ceiling are as before (121).

-- Whether the channel has ever had a member row. The first row sets it in its own transaction, and nothing clears it:
-- the app role has no UPDATE on it. Channels made before this were made with their creator's owner row, so they start
-- with it set; a new channel starts without.
ALTER TABLE channels ADD COLUMN had_member boolean NOT NULL DEFAULT true;
ALTER TABLE channels ALTER COLUMN had_member SET DEFAULT false;

CREATE FUNCTION br_channel_had_member() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE channels SET had_member = true WHERE tenant_id = NEW.tenant_id AND id = NEW.channel_id AND NOT had_member;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_channel_had_member() FROM PUBLIC;
CREATE TRIGGER channel_members_had_member AFTER INSERT ON channel_members
  FOR EACH ROW EXECUTE FUNCTION br_channel_had_member();

CREATE OR REPLACE FUNCTION br_can_read_channel(p_tenant text, p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tier() IS NOT NULL AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant
        AND c.id = p_channel AND p_tenant = br_tenant()
        AND (((c.visibility = 'public' AND br_tier() <> 'guest') OR (c.created_by = br_user() AND c.unit_id IS NULL
              AND NOT c.had_member
              AND NOT EXISTS (SELECT FROM channel_members e WHERE e.tenant_id = c.tenant_id AND e.channel_id = c.id)))
            AND br_data_level_rank(c.data_level) <= coalesce(br_data_level_rank(br_tier_max_level(br_tier())), 0)
          OR EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id
            AND m.user_id = br_user()))) $$;

-- 081's body, with the same creation-only limit on the creator adding themselves as the first owner. It answers false,
-- not NULL, for someone the channel's rules do not name (outside the channel, no owner role there).
CREATE OR REPLACE FUNCTION br_can_add_member(p_tenant text, p_channel text, p_user text, p_role text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(p_tenant = br_tenant() AND br_user() IS NOT NULL AND CASE
          WHEN (SELECT c.unit_id FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel) IS NOT NULL THEN
            br_unit_manager(p_tenant, (SELECT c.unit_id FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel))
            AND EXISTS (SELECT FROM channels c JOIN org_unit_members m ON m.tenant_id = c.tenant_id AND m.unit_id = c.unit_id
              WHERE c.tenant_id = p_tenant AND c.id = p_channel AND m.member_kind = 'user' AND m.member_id = p_user
                AND ((m.role = 'lead' AND p_role = 'owner') OR (m.role = 'member' AND p_role = 'member')))
          ELSE (
            br_channel_role(p_tenant, p_channel) = 'owner'
            OR EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel AND (
              (c.created_by = br_user() AND p_user = br_user() AND p_role = 'owner'
                AND NOT c.had_member
                AND NOT EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id))
              -- Outer and above may join a public channel as a plain member; guests only by invitation.
              OR (c.visibility = 'public' AND p_user = br_user() AND p_role = 'member'
                AND br_tier() <> 'guest')))) END, false) $$;

