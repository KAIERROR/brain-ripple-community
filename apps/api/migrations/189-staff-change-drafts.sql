-- A person's own staff agent prepares one change for one person; only that person can make it happen, by pressing its
-- card. A draft changes nothing by itself. The app role may only read its own open drafts; every write is one of the
-- functions below, which take the workspace and the person from br_tenant() and br_user() and never from the caller.

-- ---- (1) the mark on a task that looked people up ------------------------------------------------------------------
ALTER TABLE agent_tasks ADD COLUMN people_touched boolean NOT NULL DEFAULT false;
GRANT UPDATE (people_touched) ON agent_tasks TO brain_ripple_app;

CREATE FUNCTION br_task_people_stays() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.people_touched := OLD.people_touched OR NEW.people_touched;
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_tasks_people_stays BEFORE UPDATE OF people_touched ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION br_task_people_stays();

-- A task that takes over from a marked one starts marked, whatever the API wrote. Definer: the parent may belong to a
-- conversation the inserting session does not read.
CREATE FUNCTION br_task_people_inherited() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.people_touched := NEW.people_touched OR EXISTS (SELECT FROM handoffs h
      JOIN agent_tasks p ON p.tenant_id = h.tenant_id AND p.id = h.parent_task_id
      WHERE h.tenant_id = NEW.tenant_id AND h.id = NEW.handoff_id AND p.people_touched);
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_tasks_people_inherited BEFORE INSERT ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION br_task_people_inherited();
REVOKE ALL ON FUNCTION br_task_people_stays(), br_task_people_inherited() FROM PUBLIC;

-- ---- (2) the drafts --------------------------------------------------------------------------------------------------
CREATE TABLE staff_change_drafts (
  id text NOT NULL CHECK (id ~ '^chd_[a-f0-9]{32}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  requested_by text NOT NULL REFERENCES "user"(id),
  requester_tier text NOT NULL CHECK (requester_tier IN ('core', 'inner')),
  agent_id text NOT NULL,
  task_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('tier', 'channel', 'invite')),
  subject_id text REFERENCES "user"(id),
  -- The subject's tier when it was made. Core is here only for somebody added to a channel; nobody gets or loses core.
  from_tier text CHECK (from_tier IN ('core', 'inner', 'outer', 'guest')),
  to_tier text CHECK (to_tier IN ('inner', 'outer', 'guest')),
  channel_id text,
  email text,
  channel_ids text[],
  valid_days int CHECK (valid_days BETWEEN 1 AND 30),
  -- The facts the draft was made on (br_change_draft_facts) and what it is about, for one draft each.
  facts text,
  matter text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'cancelled', 'expired', 'void')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK ((kind = 'invite') = (subject_id IS NULL)),
  CHECK ((status = 'open') = (decided_at IS NULL)),
  CHECK (kind <> 'tier' OR (requester_tier = 'core' AND from_tier <> 'core' AND from_tier IS NOT NULL)),
  CHECK (CASE WHEN status <> 'open' THEN num_nonnulls(email, channel_id, channel_ids, facts, matter) = 0
    ELSE num_nonnulls(facts, matter) = 2 AND CASE kind
      WHEN 'tier' THEN to_tier IS NOT NULL AND num_nonnulls(email, channel_id, channel_ids) = 0
      WHEN 'channel' THEN channel_id IS NOT NULL AND num_nonnulls(email, channel_ids, to_tier) = 0
      ELSE num_nonnulls(email, channel_ids, to_tier, valid_days) = 4 AND channel_id IS NULL END END)
);
CREATE UNIQUE INDEX staff_change_drafts_one_open ON staff_change_drafts (tenant_id, requested_by, matter)
  WHERE status = 'open';
CREATE INDEX staff_change_drafts_mine ON staff_change_drafts (tenant_id, requested_by, created_at DESC, id DESC);

-- A closed draft keeps who, what kind and when; the address, the channels and the facts go in the same step.
CREATE FUNCTION br_change_draft_closed() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.decided_at := now();
    NEW.email := NULL;
    NEW.channel_id := NULL;
    NEW.channel_ids := NULL;
    NEW.facts := NULL;
    NEW.matter := NULL;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_change_draft_closed() FROM PUBLIC;
CREATE TRIGGER staff_change_drafts_closed BEFORE UPDATE OF status ON staff_change_drafts
  FOR EACH ROW WHEN (OLD.status = 'open' AND NEW.status <> 'open') EXECUTE FUNCTION br_change_draft_closed();

ALTER TABLE staff_change_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_change_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY staff_change_drafts_read ON staff_change_drafts FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND requested_by = br_user() AND br_tier() IN ('core', 'inner'));
REVOKE ALL ON staff_change_drafts FROM PUBLIC;
-- Not from_tier and not facts: a manager does not see the tier somebody has.
GRANT SELECT (id, tenant_id, requested_by, requester_tier, agent_id, task_id, kind, subject_id, to_tier, channel_id, email,
  channel_ids, valid_days, status, created_at, expires_at, decided_at) ON staff_change_drafts TO brain_ripple_app;

-- The facts a draft rests on, as one value: the subject's tier, whether they are in the channel, and each channel with
-- its visibility, its level and the caller's own role in it. The channels are held until the transaction ends. No grant.
CREATE FUNCTION br_change_draft_facts(p_subject text, p_channels text[]) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM FROM channels c WHERE c.tenant_id = br_tenant() AND c.id = ANY (p_channels) ORDER BY c.id FOR SHARE;
    RETURN encode(sha256(convert_to(jsonb_build_object(
      'tier', (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = br_tenant() AND t.user_id = p_subject),
      'channels', (SELECT jsonb_agg(jsonb_build_array(c.id, c.visibility, c.data_level, c.archived, c.unit_id,
          br_channel_role(c.tenant_id, c.id),
          EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id AND m.user_id = p_subject))
          ORDER BY c.id)
        FROM channels c WHERE c.tenant_id = br_tenant() AND c.id = ANY (p_channels)))::text, 'UTF8')), 'hex');
  END $$;

-- A channel the caller may prepare something for: they own it, it is in use and it is not a unit's own channel, and
-- p_tier reads its level. One answer for "no" and for "no such channel". No grant.
CREATE FUNCTION br_change_draft_channel_ok(p_channel text, p_tier text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM channels c WHERE c.tenant_id = br_tenant() AND c.id = p_channel
        AND br_channel_role(c.tenant_id, c.id) = 'owner' AND c.unit_id IS NULL AND NOT c.archived
        AND br_data_level_rank(c.data_level) <= coalesce(br_data_level_rank(br_tier_max_level(p_tier)), -1)) $$;

-- Preparing one: 'ok', 'not_here', 'limit', 'duplicate' or 'not_found'. The lock is the one every tier change takes, so the
-- tiers read here are current and two drafts sent at once are counted one after the other. The limits and the
-- caller's own drafts come before anything about the person or the channel, so no answer tells that one of them exists.
CREATE FUNCTION br_create_change_draft(p_id text, p_task text, p_kind text, p_subject text, p_to text, p_channel text,
  p_email text, p_channels text[], p_days int) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_tier text;
    v_from text;
    v_agent text;
    v_matter text;
  BEGIN
    IF br_tenant() IS NULL OR br_user() IS NULL THEN RETURN 'not_here'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('tenant-membership:' || br_tenant(), 0));
    v_tier := br_tier();
    IF coalesce(v_tier, 'guest') NOT IN ('core', 'inner') THEN RETURN 'not_here'; END IF;
    -- Second check of the task, after the API's: the caller's own staff agent, for the caller, and already marked.
    SELECT t.agent_id INTO v_agent FROM agent_tasks t
      JOIN agents a ON a.tenant_id = t.tenant_id AND a.id = t.agent_id
      WHERE t.tenant_id = br_tenant() AND t.id = p_task AND t.origin_user_id = br_user() AND t.people_touched
        AND a.kind = 'staff' AND a.owner_id = br_user();
    IF v_agent IS NULL THEN RETURN 'not_here'; END IF;

    v_matter := CASE p_kind WHEN 'tier' THEN 'tier:' || p_subject WHEN 'channel' THEN 'channel:' || p_channel || ':' || p_subject
      WHEN 'invite' THEN 'invite:' || lower(p_email) END;
    IF v_matter IS NULL THEN RETURN 'not_found'; END IF;
    IF (SELECT count(*) FILTER (WHERE d.status = 'open') >= 10
          OR count(*) FILTER (WHERE d.created_at > now() - interval '24 hours') >= 20
        FROM staff_change_drafts d WHERE d.tenant_id = br_tenant() AND d.requested_by = br_user()) THEN
      RETURN 'limit';
    END IF;
    IF EXISTS (SELECT FROM staff_change_drafts d WHERE d.tenant_id = br_tenant() AND d.requested_by = br_user()
        AND d.status = 'open' AND d.matter = v_matter) THEN RETURN 'duplicate'; END IF;

    IF p_kind <> 'channel' AND (p_to IS NULL OR p_to NOT IN ('inner', 'outer', 'guest')
        OR EXISTS (SELECT FROM tenant_settings s WHERE s.tenant_id = br_tenant() AND p_to = ANY (s.hidden_tiers))) THEN
      RETURN 'not_found';
    END IF;
    IF p_kind = 'invite' THEN
      IF br_tier_rank(v_tier) < br_tier_rank(br_invite_needs(p_to)) OR p_days IS NULL OR p_days NOT BETWEEN 1 AND 30
          OR p_channels IS NULL OR (p_to = 'guest' AND cardinality(p_channels) = 0) OR cardinality(p_channels) > 50
          OR EXISTS (SELECT FROM unnest(p_channels) c WHERE NOT br_change_draft_channel_ok(c, p_to)) THEN
        RETURN 'not_found';
      END IF;
      INSERT INTO staff_change_drafts (id, tenant_id, requested_by, requester_tier, agent_id, task_id, kind, to_tier, email,
          channel_ids, valid_days, facts, matter)
        VALUES (p_id, br_tenant(), br_user(), v_tier, v_agent, p_task, p_kind, p_to, lower(p_email), p_channels, p_days,
          br_change_draft_facts(NULL, p_channels), v_matter);
      RETURN 'ok';
    END IF;

    SELECT t.tier INTO v_from FROM member_tiers t JOIN "member" m ON m."organizationId" = t.tenant_id AND m."userId" = t.user_id
      WHERE t.tenant_id = br_tenant() AND t.user_id = p_subject;
    -- Nobody prepares a change of themselves. The checks below refuse it too: a core member's tier is never prepared, an
    -- inner member prepares no tier change, and whoever owns a channel is already in it. This stays as a second guard.
    IF v_from IS NULL OR p_subject = br_user() THEN RETURN 'not_found'; END IF;
    IF p_kind = 'tier' THEN
      IF v_tier <> 'core' OR v_from = 'core' OR v_from = p_to THEN RETURN 'not_found'; END IF;
      INSERT INTO staff_change_drafts (id, tenant_id, requested_by, requester_tier, agent_id, task_id, kind, subject_id,
          from_tier, to_tier, facts, matter)
        VALUES (p_id, br_tenant(), br_user(), v_tier, v_agent, p_task, p_kind, p_subject, v_from, p_to,
          br_change_draft_facts(p_subject, ARRAY[]::text[]), v_matter);
      RETURN 'ok';
    END IF;
    IF NOT br_change_draft_channel_ok(p_channel, v_from) OR EXISTS (SELECT FROM channel_members m
        WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel AND m.user_id = p_subject) THEN RETURN 'not_found'; END IF;
    INSERT INTO staff_change_drafts (id, tenant_id, requested_by, requester_tier, agent_id, task_id, kind, subject_id,
        from_tier, channel_id, facts, matter)
      VALUES (p_id, br_tenant(), br_user(), v_tier, v_agent, p_task, p_kind, p_subject, v_from, p_channel,
        br_change_draft_facts(p_subject, ARRAY[p_channel]), v_matter);
    RETURN 'ok';
  END $$;

-- Whether the facts one of the caller's open drafts rests on are still the same. The channels stay held until the end of
-- the transaction, so nothing changes between this answer and the change itself.
CREATE FUNCTION br_change_draft_holds(p_id text) RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce((SELECT d.facts = br_change_draft_facts(d.subject_id,
            CASE WHEN d.kind = 'channel' THEN ARRAY[d.channel_id] ELSE coalesce(d.channel_ids, ARRAY[]::text[]) END)
          FROM staff_change_drafts d
          WHERE d.tenant_id = br_tenant() AND d.id = p_id AND d.requested_by = br_user() AND d.status = 'open'), false) $$;

-- What somebody added to a channel would see there from the past, for the channel's owner. Counts are left out: a new
-- message would change them.
CREATE FUNCTION br_change_draft_channel_past(p_channel text)
  RETURNS TABLE (has_messages boolean, has_files boolean, folders text[], has_shared_docs boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tier() IS NULL OR br_tier() NOT IN ('core', 'inner')
        OR br_channel_role(br_tenant(), p_channel) IS DISTINCT FROM 'owner' THEN RETURN; END IF;
    PERFORM FROM channels c WHERE c.tenant_id = br_tenant() AND c.id = p_channel FOR SHARE;
    RETURN QUERY SELECT
      EXISTS (SELECT FROM messages m WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel AND m.deleted_at IS NULL),
      EXISTS (SELECT FROM channel_files f WHERE f.tenant_id = br_tenant() AND f.channel_id = p_channel AND f.message_id IS NOT NULL),
      ARRAY(SELECT DISTINCT s.folder FROM kb_spaces s WHERE s.tenant_id = br_tenant() AND s.kind = 'channel'
        AND s.channel_id = p_channel ORDER BY s.folder),
      EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = br_tenant() AND x.subject = 'channel' AND x.subject_id = p_channel);
  END $$;

-- The person who asked closes one. Only an open draft changes, so of two presses at once one gets false; a draft past its
-- 24 hours can still be cancelled, never applied.
CREATE FUNCTION br_close_change_draft(p_id text, p_status text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF p_status NOT IN ('applied', 'cancelled', 'void') THEN
      RAISE EXCEPTION 'a change draft does not end as %', p_status USING ERRCODE = '22023';
    END IF;
    UPDATE staff_change_drafts d SET status = p_status
      WHERE d.tenant_id = br_tenant() AND d.id = p_id AND d.requested_by = br_user() AND d.status = 'open'
        AND br_tier() IN ('core', 'inner') AND (p_status <> 'applied' OR d.expires_at > now());
    RETURN FOUND;
  END $$;

-- Closes every open draft whose people changed: the subject's tier is not the one it was made on, or the person who asked
-- stands lower than when they asked, or either of them left. Calling it again changes nothing.
CREATE FUNCTION br_void_stale_change_drafts() RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_count int;
  BEGIN
    UPDATE staff_change_drafts d SET status = 'void'
      WHERE d.tenant_id = br_tenant() AND d.status = 'open' AND (
        (d.subject_id IS NOT NULL AND (SELECT t.tier FROM member_tiers t
          WHERE t.tenant_id = d.tenant_id AND t.user_id = d.subject_id) IS DISTINCT FROM d.from_tier)
        OR br_tier_rank((SELECT t.tier FROM member_tiers t WHERE t.tenant_id = d.tenant_id AND t.user_id = d.requested_by))
          < br_tier_rank(d.requester_tier));
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  END $$;

-- The ones this transaction made void and that have no audit record yet, for the caller to write it.
CREATE FUNCTION br_voided_change_drafts() RETURNS TABLE (id text, kind text, agent_id text, subject_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT d.id, d.kind, d.agent_id, d.subject_id FROM staff_change_drafts d
        WHERE d.tenant_id = br_tenant() AND d.status = 'void' AND d.xmin = pg_current_xact_id()::xid
          AND NOT EXISTS (SELECT FROM audit_records a WHERE a.tenant_id = d.tenant_id AND a.action = 'change_draft.void'
            AND a.object_id = d.id)
        ORDER BY d.id $$;

-- ---- (3) keeping and clearing ---------------------------------------------------------------------------------------
-- Ends the drafts past their 24 hours and answers them, for the caller to write the audit records.
CREATE FUNCTION br_expire_change_drafts() RETURNS TABLE (id text, kind text, agent_id text, subject_id text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE staff_change_drafts d SET status = 'expired'
        WHERE d.tenant_id = br_tenant() AND d.status = 'open' AND d.expires_at <= now()
        RETURNING d.id, d.kind, d.agent_id, d.subject_id $$;

-- 30 days is the longest a closed draft stays, whatever the caller asks for; one day the shortest, so that the daily
-- limit still counts it.
CREATE FUNCTION br_drop_closed_change_drafts(p_days int) RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_count int;
  BEGIN
    DELETE FROM staff_change_drafts d WHERE d.tenant_id = br_tenant() AND d.status <> 'open'
      AND d.decided_at <= now() - make_interval(days => least(greatest(coalesce(p_days, 30), 1), 30));
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  END $$;

CREATE FUNCTION br_change_draft_tenants(p_days int) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT d.tenant_id FROM staff_change_drafts d
        WHERE (d.status = 'open' AND d.expires_at <= now())
          OR (d.status <> 'open' AND d.decided_at <= now() - make_interval(days => least(greatest(coalesce(p_days, 30), 1), 30))) $$;

REVOKE ALL ON FUNCTION br_change_draft_facts(text, text[]), br_change_draft_channel_ok(text, text),
  br_create_change_draft(text, text, text, text, text, text, text, text[], int), br_change_draft_holds(text),
  br_change_draft_channel_past(text), br_close_change_draft(text, text), br_void_stale_change_drafts(),
  br_voided_change_drafts(), br_expire_change_drafts(), br_drop_closed_change_drafts(int),
  br_change_draft_tenants(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_create_change_draft(text, text, text, text, text, text, text, text[], int),
  br_change_draft_holds(text), br_change_draft_channel_past(text), br_close_change_draft(text, text),
  br_void_stale_change_drafts(), br_voided_change_drafts(), br_expire_change_drafts(),
  br_drop_closed_change_drafts(int) TO brain_ripple_app;
GRANT EXECUTE ON FUNCTION br_change_draft_tenants(int) TO brain_ripple_sync;

-- 176's br_remove_member_rows with the change drafts added; definer and search_path unchanged, grants kept by
-- CREATE OR REPLACE. Any later CREATE OR REPLACE builds on this version.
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
    DELETE FROM agent_read_positions WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM agent_memories WHERE tenant_id = br_tenant() AND owner_id = p_user;
    DELETE FROM staff_plans WHERE tenant_id = br_tenant() AND owner_id = p_user;
    DELETE FROM staff_ai_usage WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM mcp_changes WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM mcp_tool_marks WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM mcp_servers WHERE tenant_id = br_tenant() AND user_id = p_user;
    INSERT INTO member_departures (tenant_id, user_id, left_at) VALUES (br_tenant(), p_user, now())
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET left_at = excluded.left_at;
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    -- After member_tiers, so every request naming them counts as stale. The comments go after the requests are locked: one
    -- being written then finds its request closed.
    PERFORM br_void_stale_member_changes();
    DELETE FROM member_change_comments c USING member_change_requests r WHERE c.tenant_id = br_tenant()
      AND r.tenant_id = c.tenant_id AND r.id = c.request_id AND p_user IN (r.subject_id, r.requested_by);
    DELETE FROM member_change_snoozes WHERE tenant_id = br_tenant() AND user_id = p_user;
    -- Drafts this person asked for or is named in, and an invitation prepared for their address.
    PERFORM br_void_stale_change_drafts();
    UPDATE staff_change_drafts d SET status = 'void' WHERE d.tenant_id = br_tenant() AND d.status = 'open'
      AND d.email = (SELECT lower(u.email) FROM "user" u WHERE u.id = p_user);
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;

CREATE OR REPLACE FUNCTION br_audit_system_actions() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT ARRAY[
    'access_request.expired',
    'agent.position_change_expired',
    'agent.position_change_void',
    'change_draft.expired',
    'change_draft.void',
    'decision_card.timed_out',
    'member.tier_change_expired',
    'member.tier_change_void',
    'member_request.expired',
    'member_request.void',
    'message.removal_expired',
    'schedule.fired'
  ]::text[] $$;

