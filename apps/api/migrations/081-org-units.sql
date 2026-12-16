
CREATE TABLE org_units (
  id text NOT NULL CHECK (length(id) BETWEEN 5 AND 64),
  tenant_id text NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind IN ('department', 'project')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  archived boolean NOT NULL DEFAULT false,
  due_on date,
  data_level text NOT NULL DEFAULT 'internal' CHECK (data_level IN ('public', 'internal', 'confidential', 'secret')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (kind = 'project' OR due_on IS NULL)
);
CREATE UNIQUE INDEX org_units_department_name ON org_units (tenant_id, lower(name)) WHERE kind = 'department';

CREATE TABLE org_unit_members (
  tenant_id text NOT NULL,
  unit_id text NOT NULL,
  member_kind text NOT NULL CHECK (member_kind IN ('user', 'agent')),
  member_id text NOT NULL CHECK (length(member_id) BETWEEN 1 AND 128),
  role text NOT NULL CHECK (role IN ('lead', 'member')),
  added_by text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, unit_id, member_kind, member_id),
  FOREIGN KEY (tenant_id, unit_id) REFERENCES org_units(tenant_id, id),
  CHECK (member_kind = 'user' OR role = 'member')
);
CREATE INDEX org_unit_members_member ON org_unit_members (tenant_id, member_kind, member_id);

-- A unit has at most one channel and one knowledge space; a channel or space belongs to at most one unit.
ALTER TABLE channels ADD COLUMN unit_id text;
ALTER TABLE channels ADD FOREIGN KEY (tenant_id, unit_id) REFERENCES org_units(tenant_id, id);
CREATE UNIQUE INDEX channels_unit ON channels (tenant_id, unit_id) WHERE unit_id IS NOT NULL;

ALTER TABLE kb_spaces DROP CONSTRAINT kb_spaces_kind_check, DROP CONSTRAINT kb_spaces_check;
ALTER TABLE kb_spaces ADD COLUMN unit_id text;
ALTER TABLE kb_spaces ADD CONSTRAINT kb_spaces_kind_check CHECK (kind IN ('tenant', 'channel', 'personal', 'unit'));
ALTER TABLE kb_spaces ADD CONSTRAINT kb_spaces_check CHECK ((kind = 'channel') = (channel_id IS NOT NULL)
  AND (kind = 'personal') = (owner_id IS NOT NULL) AND (kind = 'unit') = (unit_id IS NOT NULL));
ALTER TABLE kb_spaces ADD FOREIGN KEY (tenant_id, unit_id) REFERENCES org_units(tenant_id, id);
CREATE UNIQUE INDEX kb_spaces_unit ON kb_spaces (tenant_id, unit_id) WHERE unit_id IS NOT NULL;

ALTER TABLE authz_sync DROP CONSTRAINT authz_sync_object_type_check;
ALTER TABLE authz_sync ADD CONSTRAINT authz_sync_object_type_check
  CHECK (object_type IN ('agent', 'channel', 'group', 'tenant', 'kb_space', 'kb_doc', 'org_unit'));

-- ---- Policy helpers (definer, read only: they read the unit tables without a policy loop; every answer is about the caller) ----
CREATE FUNCTION br_unit_member(p_tenant text, p_unit text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND EXISTS (SELECT FROM org_unit_members m
          WHERE m.tenant_id = p_tenant AND m.unit_id = p_unit AND m.member_kind = 'user' AND m.member_id = br_user()) $$;
CREATE FUNCTION br_unit_lead_of(p_tenant text, p_unit text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM org_unit_members m
          JOIN org_units u ON u.tenant_id = m.tenant_id AND u.id = m.unit_id
          JOIN member_tiers t ON t.tenant_id = m.tenant_id AND t.user_id = m.member_id
          WHERE m.tenant_id = p_tenant AND m.unit_id = p_unit AND m.member_kind = 'user' AND m.member_id = p_user
            AND m.role = 'lead'
            AND t.tier <> 'guest'
            AND br_kb_tier_rank(t.tier) >= br_kb_tier_rank(br_kb_level_tier(u.data_level))) $$;
-- The caller is an effective lead of the unit (t.tier above is then br_tier(): the caller's row in the caller's workspace).
CREATE FUNCTION br_unit_lead(p_tenant text, p_unit text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND br_unit_lead_of(p_tenant, p_unit, br_user()) $$;
CREATE FUNCTION br_unit_overseer(p_tenant text, p_unit text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND br_tier() IN ('core', 'inner')
          AND EXISTS (SELECT FROM org_units u
          WHERE u.tenant_id = p_tenant AND u.id = p_unit AND u.kind = 'project' AND u.created_by = br_user()) $$;
CREATE FUNCTION br_unit_leads(p_tenant text, p_unit text) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT m.member_id FROM org_unit_members m
        WHERE p_tenant = br_tenant() AND br_user() IS NOT NULL
          AND (br_tier() = 'core' OR br_unit_member(p_tenant, p_unit) OR br_unit_overseer(p_tenant, p_unit))
          AND m.tenant_id = p_tenant AND m.unit_id = p_unit AND m.member_kind = 'user' AND m.role = 'lead'
          AND br_unit_lead_of(p_tenant, p_unit, m.member_id) $$;
CREATE FUNCTION br_unit_open(p_tenant text, p_unit text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND EXISTS (SELECT FROM org_units u
          WHERE u.tenant_id = p_tenant AND u.id = p_unit AND NOT u.archived) $$;
-- Who runs the unit day to day: core, its lead, its overseer.
CREATE FUNCTION br_unit_manager(p_tenant text, p_unit text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL
          AND (br_tier() = 'core' OR br_unit_lead(p_tenant, p_unit) OR br_unit_overseer(p_tenant, p_unit)) $$;

CREATE FUNCTION br_can_list_unit(p_tenant text, p_unit text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND EXISTS (SELECT FROM org_units u
          WHERE u.tenant_id = p_tenant AND u.id = p_unit AND (
            br_tier() = 'core'
            OR (u.kind = 'department' AND br_tier() = 'inner')
            OR br_unit_overseer(p_tenant, p_unit)
            OR EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = u.tenant_id AND m.unit_id = u.id
                 AND m.member_kind = 'user' AND m.member_id = br_user()))) $$;

CREATE FUNCTION br_unit_add_ok(p_tenant text, p_unit text, p_kind text, p_id text, p_role text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND br_unit_open(p_tenant, p_unit) AND (
          (br_tier() = 'core' AND (
             (p_kind = 'user' AND EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_id))
             OR (p_kind = 'agent' AND p_role = 'member' AND EXISTS (SELECT FROM agents a
                   WHERE a.tenant_id = p_tenant AND a.id = p_id AND a.kind = 'team'))))
          OR (p_kind = 'user'
              AND EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_id AND t.tier <> 'guest')
              AND ((p_role = 'member' AND (br_unit_lead(p_tenant, p_unit) OR br_unit_overseer(p_tenant, p_unit)))
                   OR (p_role = 'lead' AND br_unit_overseer(p_tenant, p_unit))))) $$;
CREATE FUNCTION br_unit_remove_ok(p_tenant text, p_unit text, p_kind text, p_id text, p_role text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND (
          br_tier() = 'core'
          OR (p_kind = 'user'
              AND ((p_role = 'member' AND (br_unit_lead(p_tenant, p_unit) OR br_unit_overseer(p_tenant, p_unit)))
                   OR (p_role = 'lead' AND br_unit_overseer(p_tenant, p_unit))))) $$;

-- The unit's knowledge space id for the detail view: the app role has no right on kb_spaces, so this read only definer gives
-- it to core and the unit's people (the same readers as the member list), nobody else.
CREATE FUNCTION br_unit_space(p_tenant text, p_unit text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT s.id FROM kb_spaces s WHERE p_tenant = br_tenant() AND br_user() IS NOT NULL AND s.tenant_id = p_tenant
          AND s.unit_id = p_unit AND (br_tier() = 'core' OR br_unit_member(p_tenant, p_unit)) $$;
REVOKE ALL ON FUNCTION br_unit_space(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_unit_space(text, text) TO brain_ripple_app;

-- ---- Row security and narrow grants ----
ALTER TABLE org_units ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_units FORCE ROW LEVEL SECURITY;
ALTER TABLE org_unit_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_unit_members FORCE ROW LEVEL SECURITY;
REVOKE ALL ON org_units, org_unit_members FROM PUBLIC;
GRANT SELECT, INSERT ON org_units, org_unit_members TO brain_ripple_app;
-- app may change name, description, due date and the archive flag (core or the overseer, trigger below). Not the data level,
-- not the kind, not the creator. A member's role is never updated: change it by deleting and adding (lead rows: core or overseer).
GRANT UPDATE (name, description, due_on, archived, updated_at) ON org_units TO brain_ripple_app;
GRANT DELETE ON org_unit_members TO brain_ripple_app;

CREATE POLICY unit_read ON org_units FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant() AND br_can_list_unit(tenant_id, id));
CREATE POLICY unit_create ON org_units FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND created_by = br_user()
    AND (br_tier() = 'core' OR (br_tier() = 'inner' AND kind = 'project')));
CREATE POLICY unit_update ON org_units FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_unit_manager(tenant_id, id)) WITH CHECK (tenant_id = br_tenant());
CREATE POLICY unit_member_read ON org_unit_members FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_user() IS NOT NULL
    AND (br_tier() = 'core' OR br_unit_member(tenant_id, unit_id) OR br_unit_overseer(tenant_id, unit_id)));
CREATE POLICY unit_member_add ON org_unit_members FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND added_by = br_user() AND br_unit_add_ok(tenant_id, unit_id, member_kind, member_id, role));
CREATE POLICY unit_member_remove ON org_unit_members FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_unit_remove_ok(tenant_id, unit_id, member_kind, member_id, role));

CREATE FUNCTION br_org_unit_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE is_owner boolean := current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID);
  BEGIN
    IF TG_OP = 'UPDATE' AND NEW.kind IS DISTINCT FROM OLD.kind THEN
      RAISE EXCEPTION 'a unit never changes its kind' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' AND br_kb_level_rank(NEW.data_level) < br_kb_level_rank(OLD.data_level) THEN
      RAISE EXCEPTION 'a unit data level is only ever raised' USING ERRCODE = '23514';
    END IF;
    IF is_owner THEN RETURN NEW; END IF;
    IF TG_OP = 'INSERT' THEN
      IF br_kb_tier_rank(br_tier()) < br_kb_tier_rank(br_kb_level_tier(NEW.data_level)) THEN
        RAISE EXCEPTION 'a unit cannot be above the level its creator may read' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.archived IS DISTINCT FROM OLD.archived
        AND NOT (br_tier() = 'core' OR br_unit_overseer(OLD.tenant_id, OLD.id)) THEN
      RAISE EXCEPTION 'only core or the project overseer archives or restores a unit' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
CREATE FUNCTION br_kb_level_rank(p_level text) RETURNS int LANGUAGE sql IMMUTABLE
  AS $$ SELECT CASE p_level WHEN 'public' THEN 0 WHEN 'internal' THEN 1 WHEN 'confidential' THEN 2 WHEN 'secret' THEN 3 END $$;
CREATE TRIGGER org_units_guard BEFORE INSERT OR UPDATE ON org_units FOR EACH ROW EXECUTE FUNCTION br_org_unit_guard();

-- A unit is never above the level its lead can read (指定和換負責人時都檢查, also when the level is raised). Read only.
CREATE FUNCTION br_org_unit_level_check() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF EXISTS (SELECT FROM org_unit_members m JOIN member_tiers t ON t.tenant_id = m.tenant_id AND t.user_id = m.member_id
        WHERE m.tenant_id = NEW.tenant_id AND m.unit_id = NEW.id AND m.member_kind = 'user' AND m.role = 'lead'
          AND br_kb_tier_rank(t.tier) < br_kb_tier_rank(br_kb_level_tier(NEW.data_level))) THEN
      RAISE EXCEPTION 'a unit cannot be above the level its lead may read' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $$;
CREATE FUNCTION br_kb_space_project_only() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NEW.unit_id IS NOT NULL AND NOT EXISTS (SELECT FROM org_units u
        WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.unit_id AND u.kind = 'project') THEN
      RAISE EXCEPTION 'a knowledge space is bound to a project, never to a department' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER kb_spaces_project_only BEFORE INSERT OR UPDATE OF unit_id, kind ON kb_spaces
  FOR EACH ROW EXECUTE FUNCTION br_kb_space_project_only();

CREATE TRIGGER org_units_level_check BEFORE UPDATE OF data_level ON org_units FOR EACH ROW
  WHEN (NEW.data_level IS DISTINCT FROM OLD.data_level) EXECUTE FUNCTION br_org_unit_level_check();

CREATE FUNCTION br_org_unit_member_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE u record; tier text;
  BEGIN
    SELECT * INTO u FROM org_units WHERE tenant_id = NEW.tenant_id AND id = NEW.unit_id;
    IF NOT FOUND OR u.archived THEN
      RAISE EXCEPTION 'a unit that is archived takes no new members' USING ERRCODE = '23514';
    END IF;
    IF NEW.member_kind = 'user' THEN
      SELECT t.tier INTO tier FROM member_tiers t WHERE t.tenant_id = NEW.tenant_id AND t.user_id = NEW.member_id;
      IF tier IS NULL THEN
        RAISE EXCEPTION 'not a member of this workspace' USING ERRCODE = '23514';
      END IF;
      IF NEW.role = 'lead' AND (tier = 'guest'
          OR br_kb_tier_rank(tier) < br_kb_tier_rank(br_kb_level_tier(u.data_level))) THEN
        RAISE EXCEPTION 'a lead is not a guest and may read the unit level' USING ERRCODE = '23514';
      END IF;
    ELSIF NOT EXISTS (SELECT FROM agents a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.member_id AND a.kind = 'team') THEN
      RAISE EXCEPTION 'not a company agent of this workspace' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER org_unit_members_guard BEFORE INSERT ON org_unit_members FOR EACH ROW EXECUTE FUNCTION br_org_unit_member_guard();

CREATE FUNCTION br_org_unit_cascade() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE channels SET name = NEW.name, archived = NEW.archived WHERE tenant_id = NEW.tenant_id AND unit_id = NEW.id
      AND (name IS DISTINCT FROM NEW.name OR archived IS DISTINCT FROM NEW.archived);
    RETURN NEW;
  END $$;
CREATE TRIGGER org_units_cascade AFTER UPDATE OF name, archived ON org_units FOR EACH ROW EXECUTE FUNCTION br_org_unit_cascade();

GRANT UPDATE (name, archived) ON channels TO brain_ripple_app;
GRANT DELETE ON channel_members TO brain_ripple_app;

-- Core and a unit's managers must see the unit channel and its member rows to change them, without being members of it
-- (the channel list in the API still shows only channels the caller may read, br_can_read_channel).
CREATE POLICY unit_channel_read ON channels FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND unit_id IS NOT NULL AND br_unit_manager(tenant_id, unit_id));
CREATE POLICY unit_channel_change ON channels FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND unit_id IS NOT NULL AND br_unit_manager(tenant_id, unit_id))
  WITH CHECK (tenant_id = br_tenant() AND unit_id IS NOT NULL AND br_unit_manager(tenant_id, unit_id));
CREATE POLICY unit_channel_member_read ON channel_members FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = channel_members.tenant_id
    AND c.id = channel_members.channel_id AND c.unit_id IS NOT NULL AND br_unit_manager(c.tenant_id, c.unit_id)));
CREATE POLICY unit_channel_member_remove ON channel_members FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = channel_members.tenant_id
    AND c.id = channel_members.channel_id AND c.unit_id IS NOT NULL AND (
      br_tier() = 'core' OR br_unit_overseer(c.tenant_id, c.unit_id)
      OR (br_unit_lead(c.tenant_id, c.unit_id) AND channel_members.role = 'member'))));

-- The channel_counter UPDATE policy lets every member of any channel update a row, so the columns that now have a grant are
-- guarded here: name and archived change only on a unit channel, by core, lead or overseer; archived only by core or overseer.
CREATE FUNCTION br_channel_unit_change() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF (NEW.name IS DISTINCT FROM OLD.name OR NEW.archived IS DISTINCT FROM OLD.archived)
        AND current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) THEN
      IF OLD.unit_id IS NULL OR NOT br_unit_manager(OLD.tenant_id, OLD.unit_id) THEN
        RAISE EXCEPTION 'only a unit channel is renamed or archived, by its managers' USING ERRCODE = '42501';
      END IF;
      IF NEW.archived IS DISTINCT FROM OLD.archived
          AND NOT (br_tier() = 'core' OR br_unit_overseer(OLD.tenant_id, OLD.unit_id)) THEN
        RAISE EXCEPTION 'only core or the project overseer archives a unit channel' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER channels_unit_change BEFORE UPDATE ON channels FOR EACH ROW EXECUTE FUNCTION br_channel_unit_change();

-- A unit channel: private, made by the creator of the open unit (core, or the inner overseer of a project), at the unit's level.
-- unit_id never changes (no UPDATE grant).
CREATE FUNCTION br_channel_unit_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NEW.unit_id IS NOT NULL AND current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        AND NOT (NEW.visibility = 'private' AND NEW.created_by = br_user()
          AND EXISTS (SELECT FROM org_units u WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.unit_id AND NOT u.archived
            AND u.created_by = br_user() AND u.data_level = NEW.data_level)) THEN
      RAISE EXCEPTION 'a unit channel is private, at the unit level, and made by the creator of an open unit' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER channels_unit_guard BEFORE INSERT ON channels FOR EACH ROW EXECUTE FUNCTION br_channel_unit_guard();

CREATE FUNCTION br_channel_unit_member_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE unit text;
  BEGIN
    SELECT c.unit_id INTO unit FROM channels c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.channel_id;
    IF unit IS NOT NULL AND NOT EXISTS (SELECT FROM org_unit_members m WHERE m.tenant_id = NEW.tenant_id AND m.unit_id = unit
        AND m.member_kind = 'user' AND m.member_id = NEW.user_id
        AND NEW.role = CASE m.role WHEN 'lead' THEN 'owner' ELSE 'member' END) THEN
      RAISE EXCEPTION 'only the people of a unit are in its channel' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER channel_members_unit_guard BEFORE INSERT ON channel_members FOR EACH ROW
  EXECUTE FUNCTION br_channel_unit_member_guard();

CREATE OR REPLACE FUNCTION br_can_add_member(p_tenant text, p_channel text, p_user text, p_role text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND CASE
          WHEN (SELECT c.unit_id FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel) IS NOT NULL THEN
            br_unit_manager(p_tenant, (SELECT c.unit_id FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel))
            AND EXISTS (SELECT FROM channels c JOIN org_unit_members m ON m.tenant_id = c.tenant_id AND m.unit_id = c.unit_id
              WHERE c.tenant_id = p_tenant AND c.id = p_channel AND m.member_kind = 'user' AND m.member_id = p_user
                AND ((m.role = 'lead' AND p_role = 'owner') OR (m.role = 'member' AND p_role = 'member')))
          ELSE (
            br_channel_role(p_tenant, p_channel) = 'owner'
            OR EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel AND (
              (c.created_by = br_user() AND p_user = br_user() AND p_role = 'owner'
                AND NOT EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id))
              -- Outer and above may join a public channel as a plain member; guests only by invitation.
              OR (c.visibility = 'public' AND p_user = br_user() AND p_role = 'member'
                AND br_tier() <> 'guest')))) END $$;

CREATE OR REPLACE FUNCTION br_can_read_channel(p_tenant text, p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tier() IS NOT NULL AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant
        AND c.id = p_channel AND p_tenant = br_tenant()
        AND ((c.visibility = 'public' AND br_tier() <> 'guest') OR (c.created_by = br_user() AND c.unit_id IS NULL)
          OR EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id
            AND m.user_id = br_user()))) $$;

CREATE FUNCTION br_shares_unit(p_a text, p_a_kind text, p_b text, p_b_kind text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tenant() IS NOT NULL AND EXISTS (
          SELECT FROM org_unit_members a
          JOIN org_unit_members b ON b.tenant_id = a.tenant_id AND b.unit_id = a.unit_id
          JOIN org_units u ON u.tenant_id = a.tenant_id AND u.id = a.unit_id
          WHERE a.tenant_id = br_tenant() AND NOT u.archived
            AND a.member_kind = p_a_kind AND a.member_id = p_a AND b.member_kind = p_b_kind AND b.member_id = p_b) $$;
REVOKE ALL ON FUNCTION br_shares_unit(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_shares_unit(text, text, text, text) TO brain_ripple_app;

-- ---- OpenFGA push (brain_ripple_sync): the unit's tuples, and the unit id of a knowledge space ----
CREATE FUNCTION br_authz_org_unit(p_unit text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object(
          'leads', coalesce((SELECT jsonb_agg(m.member_id ORDER BY m.member_id) FROM org_unit_members m WHERE m.tenant_id = u.tenant_id
            AND m.unit_id = u.id AND m.member_kind = 'user' AND m.role = 'lead'), '[]'::jsonb),
          'members', coalesce((SELECT jsonb_agg(m.member_id ORDER BY m.member_id) FROM org_unit_members m WHERE m.tenant_id = u.tenant_id
            AND m.unit_id = u.id AND m.member_kind = 'user' AND m.role = 'member'), '[]'::jsonb),
          'agents', coalesce((SELECT jsonb_agg(m.member_id ORDER BY m.member_id) FROM org_unit_members m WHERE m.tenant_id = u.tenant_id
            AND m.unit_id = u.id AND m.member_kind = 'agent'), '[]'::jsonb))
        FROM org_units u WHERE u.tenant_id = br_tenant() AND u.id = p_unit $$;
REVOKE ALL ON FUNCTION br_authz_org_unit(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_authz_org_unit(text) TO brain_ripple_sync;

CREATE OR REPLACE FUNCTION br_authz_kb_space(p_space text) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT jsonb_build_object('kind', s.kind, 'channel_id', s.channel_id, 'owner_id', s.owner_id, 'unit_id', s.unit_id)
        FROM kb_spaces s WHERE s.tenant_id = br_tenant() AND s.id = p_space $$;

CREATE OR REPLACE FUNCTION br_kb_can_read(p_tenant text, p_doc text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH me AS (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = br_user()
                  AND p_tenant = br_tenant()),
         d AS (SELECT d.id, d.data_level, s.kind, s.channel_id, s.owner_id, s.unit_id FROM kb_docs d
                 JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
                WHERE d.tenant_id = p_tenant AND d.id = p_doc)
    SELECT coalesce((SELECT
      (d.kind = 'personal' AND d.owner_id = br_user())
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
          AND br_kb_tier_rank(me.tier) >= br_kb_tier_rank(br_kb_level_tier(d.data_level)))
      FROM d, me), false) $$;

CREATE OR REPLACE FUNCTION br_remove_member_rows(p_user text) RETURNS TABLE (object_type text, object_id text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN QUERY DELETE FROM channel_members m WHERE m.tenant_id = br_tenant() AND m.user_id = p_user
      RETURNING 'channel'::text, m.channel_id;
    RETURN QUERY WITH gone AS (DELETE FROM org_unit_members m WHERE m.tenant_id = br_tenant() AND m.member_kind = 'user'
        AND m.member_id = p_user RETURNING m.unit_id, m.role)
      SELECT 'org_unit'::text, g.unit_id FROM gone g
      UNION ALL
      SELECT 'org_unit_vacant'::text, g.unit_id FROM gone g WHERE g.role = 'lead' AND NOT EXISTS (
        SELECT FROM org_unit_members r WHERE r.tenant_id = br_tenant() AND r.unit_id = g.unit_id AND r.role = 'lead'
          AND NOT (r.member_kind = 'user' AND r.member_id = p_user)
          AND br_unit_lead_of(r.tenant_id, r.unit_id, r.member_id));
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

CREATE FUNCTION br_org_unit_agent_gone() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'DELETE' OR NEW.kind IS DISTINCT FROM 'team' THEN
      INSERT INTO authz_sync (tenant_id, object_type, object_id)
        SELECT m.tenant_id, 'org_unit', m.unit_id FROM org_unit_members m
        WHERE m.tenant_id = OLD.tenant_id AND m.member_kind = 'agent' AND m.member_id = OLD.id
      ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET version = authz_sync.version + 1, updated_at = now();
      DELETE FROM org_unit_members m WHERE m.tenant_id = OLD.tenant_id AND m.member_kind = 'agent' AND m.member_id = OLD.id;
    END IF;
    RETURN COALESCE(NEW, OLD);
  END $$;
CREATE TRIGGER agents_org_unit_gone AFTER DELETE OR UPDATE OF kind ON agents
  FOR EACH ROW EXECUTE FUNCTION br_org_unit_agent_gone();

-- Execute rights: only the app role runs the policy helpers (nobody else needs them); the trigger functions run as triggers.
REVOKE ALL ON FUNCTION br_unit_member(text, text), br_unit_lead_of(text, text, text), br_unit_lead(text, text), br_unit_leads(text, text),
  br_unit_overseer(text, text), br_unit_open(text, text),
  br_unit_manager(text, text), br_can_list_unit(text, text), br_unit_add_ok(text, text, text, text, text),
  br_unit_remove_ok(text, text, text, text, text), br_org_unit_guard(), br_kb_level_rank(text), br_org_unit_level_check(),
  br_org_unit_member_guard(), br_org_unit_cascade(), br_channel_unit_change(), br_channel_unit_guard(), br_channel_unit_member_guard(),
  br_org_unit_agent_gone(), br_kb_space_project_only()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_unit_member(text, text), br_unit_lead(text, text), br_unit_leads(text, text), br_unit_overseer(text, text),
  br_unit_open(text, text),
  br_unit_manager(text, text), br_can_list_unit(text, text), br_unit_add_ok(text, text, text, text, text),
  br_unit_remove_ok(text, text, text, text, text), br_kb_level_rank(text) TO brain_ripple_app;
