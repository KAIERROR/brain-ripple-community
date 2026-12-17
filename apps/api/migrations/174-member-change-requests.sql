-- Requests to raise someone's tier, with a comment thread. A request grants nothing: a core member applies it, and the
-- server checks everything again then. The app role may only read these tables; every write is one of the functions
-- below, which take the workspace and the person from br_tenant() and br_user() and never from the caller.
CREATE TABLE member_change_requests (
  id text NOT NULL CHECK (id ~ '^mcr_[a-f0-9]{32}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  subject_id text NOT NULL REFERENCES "user"(id),
  requested_by text NOT NULL REFERENCES "user"(id),
  requester_tier text NOT NULL CHECK (requester_tier IN ('inner', 'outer')),
  from_tier text NOT NULL CHECK (from_tier IN ('core', 'inner', 'outer', 'guest')),
  to_tier text NOT NULL CHECK (to_tier IN ('core', 'inner', 'outer')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'declined', 'withdrawn', 'expired', 'void')),
  outcome text CHECK (outcome IN ('tier', 'channel')),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- NULL on a request that expired or became void: nobody decided it.
  decided_by text,
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK ((status = 'applied') = (outcome IS NOT NULL)),
  CHECK ((status = 'open') = (decided_at IS NULL)),
  CHECK (status <> 'open' OR decided_by IS NULL)
);
-- Per person who asks: that somebody else asked for the same thing is never an answer to them.
CREATE UNIQUE INDEX member_change_requests_one_open ON member_change_requests (tenant_id, requested_by, subject_id)
  WHERE status = 'open';
CREATE INDEX member_change_requests_recent ON member_change_requests (tenant_id, created_at DESC, id DESC);
CREATE INDEX member_change_requests_mine ON member_change_requests (tenant_id, requested_by, created_at DESC, id DESC);

CREATE TABLE member_change_comments (
  id text NOT NULL CHECK (id ~ '^mcc_[a-f0-9]{32}$'),
  tenant_id text NOT NULL,
  request_id text NOT NULL,
  author_id text NOT NULL REFERENCES "user"(id),
  body text NOT NULL CHECK (length(body) <= 2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  removed_at timestamptz,
  removed_by text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES member_change_requests (tenant_id, id) ON DELETE CASCADE,
  CHECK ((removed_at IS NULL) = (removed_by IS NULL)),
  CHECK ((removed_at IS NULL) = (body <> ''))
);
CREATE INDEX member_change_comments_thread ON member_change_comments (tenant_id, request_id, created_at, id);

CREATE TABLE member_change_snoozes (
  tenant_id text NOT NULL,
  request_id text NOT NULL,
  user_id text NOT NULL REFERENCES "user"(id),
  until timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, request_id, user_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES member_change_requests (tenant_id, id) ON DELETE CASCADE
);

-- What the caller may do with one request now: 'open' (read and comment), 'closed' (read), or NULL (it does not exist
-- for them). Their tier is read each time, so somebody who became a guest loses their own requests too.
CREATE FUNCTION br_member_change_access(p_request text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE WHEN r.status = 'open' THEN 'open' ELSE 'closed' END FROM member_change_requests r
        WHERE r.tenant_id = br_tenant() AND r.id = p_request
          AND (br_is_admin() OR (r.requested_by = br_user() AND br_tier() IN ('inner', 'outer'))) $$;

ALTER TABLE member_change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_change_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE member_change_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_change_comments FORCE ROW LEVEL SECURITY;
ALTER TABLE member_change_snoozes ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_change_snoozes FORCE ROW LEVEL SECURITY;
-- Core only: the row holds the tier somebody has. The person who asked reads br_my_member_change_requests().
CREATE POLICY member_change_requests_read ON member_change_requests FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin());
CREATE POLICY member_change_comments_read ON member_change_comments FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_member_change_access(request_id) IS NOT NULL);
CREATE POLICY member_change_snoozes_read ON member_change_snoozes FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user() AND br_is_admin());
REVOKE ALL ON member_change_requests, member_change_comments, member_change_snoozes FROM PUBLIC;
GRANT SELECT ON member_change_requests, member_change_comments, member_change_snoozes TO brain_ripple_app;

-- Asking. The lock is the one every tier change takes (members.ts lockMembership), so the tiers read here are current and
-- two requests sent at once are counted one after the other.
CREATE FUNCTION br_request_member_change(p_id text, p_subject text, p_to text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_tier text;
    v_from text;
  BEGIN
    IF br_tenant() IS NULL OR br_user() IS NULL THEN RETURN 'forbidden'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('tenant-membership:' || br_tenant(), 0));
    v_tier := br_tier();
    IF NOT coalesce(CASE
      WHEN p_subject = br_user() THEN (v_tier = 'outer' AND p_to = 'inner') OR (v_tier = 'inner' AND p_to = 'core')
      ELSE v_tier = 'inner' AND p_to IN ('outer', 'inner', 'core') END, false) THEN RETURN 'forbidden'; END IF;
    -- Before anything about the subject, so it says nothing about them.
    IF EXISTS (SELECT FROM tenant_settings s WHERE s.tenant_id = br_tenant() AND p_to = ANY (s.hidden_tiers)) THEN
      RETURN 'hidden';
    END IF;
    SELECT t.tier INTO v_from FROM member_tiers t JOIN "member" m ON m."organizationId" = t.tenant_id AND m."userId" = t.user_id
      WHERE t.tenant_id = br_tenant() AND t.user_id = p_subject;
    IF v_from IS NULL THEN RETURN 'missing'; END IF;
    IF EXISTS (SELECT FROM member_change_requests r WHERE r.tenant_id = br_tenant() AND r.requested_by = br_user()
        AND r.subject_id = p_subject AND r.status = 'open') THEN RETURN 'duplicate'; END IF;
    IF (SELECT count(*) FILTER (WHERE r.status = 'open') >= 10
          OR count(*) FILTER (WHERE r.created_at > now() - interval '24 hours') >= 10
        FROM member_change_requests r WHERE r.tenant_id = br_tenant() AND r.requested_by = br_user()) THEN
      RETURN 'limit';
    END IF;
    INSERT INTO member_change_requests (id, tenant_id, subject_id, requested_by, requester_tier, from_tier, to_tier)
      VALUES (p_id, br_tenant(), p_subject, br_user(), v_tier, v_from, p_to);
    RETURN 'ok';
  END $$;

-- The caller's own requests, newest first, without anybody's tier and without who decided. How one ended says only:
-- tier_changed, closed, or (about oneself) channel_added. Asking for somebody else never tells that a channel exists.
CREATE FUNCTION br_my_member_change_requests(p_request text, p_before text, p_open boolean, p_limit int)
  RETURNS TABLE (id text, subject_id text, to_tier text, state text, created_at timestamptz, decided_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT r.id, r.subject_id, r.to_tier,
          CASE WHEN r.status = 'open' THEN 'open'
            WHEN r.outcome = 'tier' THEN 'tier_changed'
            WHEN r.outcome = 'channel' AND r.subject_id = r.requested_by THEN 'channel_added'
            ELSE 'closed' END,
          r.created_at, r.decided_at
        FROM member_change_requests r
        WHERE r.tenant_id = br_tenant() AND r.requested_by = br_user() AND br_tier() IN ('inner', 'outer')
          AND (p_request IS NULL OR r.id = p_request)
          AND (p_open IS NULL OR (r.status = 'open') = p_open)
          AND (p_before IS NULL OR (r.created_at, r.id) < (SELECT b.created_at, b.id FROM member_change_requests b
            WHERE b.tenant_id = br_tenant() AND b.id = p_before AND b.requested_by = br_user()))
        ORDER BY r.created_at DESC, r.id DESC LIMIT least(greatest(p_limit, 1), 51) $$;

CREATE FUNCTION br_withdraw_member_change(p_request text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF coalesce(br_tier(), 'guest') NOT IN ('inner', 'outer') THEN RETURN 'missing'; END IF;
    PERFORM FROM member_change_requests r WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.requested_by = br_user();
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    UPDATE member_change_requests r SET status = 'withdrawn', decided_by = br_user(), decided_at = now()
      WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.requested_by = br_user() AND r.status = 'open';
    RETURN CASE WHEN FOUND THEN 'ok' ELSE 'closed' END;
  END $$;

-- Core closes one. Only an open request changes, so of two people at once one gets false.
CREATE FUNCTION br_decide_member_change(p_request text, p_status text, p_outcome text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_is_admin() OR p_status NOT IN ('applied', 'declined') THEN
      RAISE EXCEPTION 'only core members decide a member change' USING ERRCODE = '42501';
    END IF;
    UPDATE member_change_requests r SET status = p_status, outcome = p_outcome, decided_by = br_user(), decided_at = now()
      WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.status = 'open';
    RETURN FOUND;
  END $$;

-- The request row is locked first, so comments sent at once are counted one after the other.
CREATE FUNCTION br_comment_member_change(p_id text, p_request text, p_body text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_status text;
  BEGIN
    IF br_member_change_access(p_request) IS NULL THEN RETURN 'missing'; END IF;
    SELECT r.status INTO v_status FROM member_change_requests r
      WHERE r.tenant_id = br_tenant() AND r.id = p_request FOR UPDATE;
    IF v_status IS NULL THEN RETURN 'missing'; END IF;
    IF v_status <> 'open' THEN RETURN 'closed'; END IF;
    IF (SELECT count(*) FROM member_change_comments c WHERE c.tenant_id = br_tenant() AND c.request_id = p_request) >= 100 THEN
      RETURN 'limit';
    END IF;
    INSERT INTO member_change_comments (id, tenant_id, request_id, author_id, body)
      VALUES (p_id, br_tenant(), p_request, br_user(), p_body);
    RETURN 'ok';
  END $$;

-- The author or a core member empties a comment, also on a closed request. Nothing brings it back. Returns its author.
CREATE FUNCTION br_remove_member_change_comment(p_request text, p_id text) RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ UPDATE member_change_comments c SET body = '', removed_at = now(), removed_by = br_user()
        WHERE c.tenant_id = br_tenant() AND c.request_id = p_request AND c.id = p_id AND c.removed_at IS NULL
          AND br_member_change_access(p_request) IS NOT NULL AND (br_is_admin() OR c.author_id = br_user())
        RETURNING c.author_id $$;

-- "Decide later": hides it from the caller's own list for a day.
CREATE FUNCTION br_snooze_member_change(p_request text) RETURNS timestamptz
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ INSERT INTO member_change_snoozes AS s (tenant_id, request_id, user_id, until)
        SELECT r.tenant_id, r.id, br_user(), now() + interval '24 hours' FROM member_change_requests r
          WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.status = 'open' AND br_is_admin()
        ON CONFLICT (tenant_id, request_id, user_id) DO UPDATE SET until = excluded.until
        RETURNING s.until $$;

-- Closes every open request whose facts no longer hold: the subject's tier changed, or the person who asked stands lower
-- than when they asked, or either of them left. It decides from the tables alone, so calling it again changes nothing.
CREATE FUNCTION br_void_stale_member_changes() RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_count int;
  BEGIN
    UPDATE member_change_requests r SET status = 'void', decided_at = now()
      WHERE r.tenant_id = br_tenant() AND r.status = 'open' AND (
        (SELECT t.tier FROM member_tiers t WHERE t.tenant_id = r.tenant_id AND t.user_id = r.subject_id) IS DISTINCT FROM r.from_tier
        OR br_tier_rank((SELECT t.tier FROM member_tiers t WHERE t.tenant_id = r.tenant_id AND t.user_id = r.requested_by))
          < br_tier_rank(r.requester_tier));
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  END $$;

-- The ones this transaction closed that way and that have no audit record yet, for the caller to write it.
CREATE FUNCTION br_voided_member_changes() RETURNS TABLE (id text, subject_id text, requested_by text, to_tier text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT r.id, r.subject_id, r.requested_by, r.to_tier FROM member_change_requests r
        WHERE r.tenant_id = br_tenant() AND r.status = 'void' AND r.xmin = pg_current_xact_id()::xid
          AND NOT EXISTS (SELECT FROM audit_records a WHERE a.tenant_id = r.tenant_id AND a.action = 'member_request.void'
            AND a.object_id = r.id)
        ORDER BY r.id $$;

-- What somebody added to a channel would see there, for its owner when core. Counts are left out: a new message would
-- change them. The channel row is held, so its level and visibility stay as read until the transaction ends.
CREATE FUNCTION br_member_change_channel_facts(p_channel text)
  RETURNS TABLE (has_messages boolean, has_files boolean, folders text[], has_shared_docs boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NOT br_is_admin() OR br_channel_role(br_tenant(), p_channel) IS DISTINCT FROM 'owner' THEN RETURN; END IF;
    PERFORM FROM channels c WHERE c.tenant_id = br_tenant() AND c.id = p_channel FOR SHARE;
    RETURN QUERY SELECT
      EXISTS (SELECT FROM messages m WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel AND m.deleted_at IS NULL),
      EXISTS (SELECT FROM channel_files f WHERE f.tenant_id = br_tenant() AND f.channel_id = p_channel AND f.message_id IS NOT NULL),
      ARRAY(SELECT DISTINCT s.folder FROM kb_spaces s WHERE s.tenant_id = br_tenant() AND s.kind = 'channel'
        AND s.channel_id = p_channel ORDER BY s.folder),
      EXISTS (SELECT FROM kb_doc_shares x WHERE x.tenant_id = br_tenant() AND x.subject = 'channel' AND x.subject_id = p_channel);
  END $$;

-- ---- Keeping and clearing ---------------------------------------------------
-- An open request ends after p_open_days and loses its comments at once; a closed one goes after p_closed_days.
CREATE FUNCTION br_member_change_tenants(p_open_days int, p_closed_days int) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT r.tenant_id FROM member_change_requests r
        WHERE (r.status = 'open' AND r.created_at <= now() - make_interval(days => p_open_days))
          OR (r.status <> 'open' AND r.decided_at <= now() - make_interval(days => p_closed_days)) $$;

CREATE FUNCTION br_sweep_member_changes(p_open_days int, p_closed_days int)
  RETURNS TABLE (id text, subject_id text, requested_by text, to_tier text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tenant() IS NULL OR br_user() IS NOT NULL THEN
      RAISE EXCEPTION 'the member change sweep runs for a workspace, not for a person' USING ERRCODE = '42501';
    END IF;
    IF NOT coalesce(p_open_days BETWEEN 1 AND 90 AND p_closed_days BETWEEN 1 AND 30, false) THEN
      RAISE EXCEPTION 'member change keep times are 1 to 90 and 1 to 30 days' USING ERRCODE = '22023';
    END IF;
    DELETE FROM member_change_requests r WHERE r.tenant_id = br_tenant() AND r.status <> 'open'
      AND r.decided_at <= now() - make_interval(days => p_closed_days);
    RETURN QUERY UPDATE member_change_requests r SET status = 'expired', decided_at = now()
      WHERE r.tenant_id = br_tenant() AND r.status = 'open' AND r.created_at <= now() - make_interval(days => p_open_days)
      RETURNING r.id, r.subject_id, r.requested_by, r.to_tier;
    DELETE FROM member_change_comments c USING member_change_requests r WHERE c.tenant_id = br_tenant()
      AND r.tenant_id = c.tenant_id AND r.id = c.request_id AND r.status = 'expired';
  END $$;

-- The latest version (147) whole, plus the last three statements before its final RETURN QUERY.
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
    INSERT INTO member_departures (tenant_id, user_id, left_at) VALUES (br_tenant(), p_user, now())
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET left_at = excluded.left_at;
    DELETE FROM member_tiers WHERE tenant_id = br_tenant() AND user_id = p_user;
    DELETE FROM "member" WHERE "organizationId" = br_tenant() AND "userId" = p_user;
    -- After the tier row is gone, so every request naming them counts as stale. The comments go after the requests are
    -- locked: a comment being written waits on that lock and then finds the request closed.
    PERFORM br_void_stale_member_changes();
    DELETE FROM member_change_comments c USING member_change_requests r WHERE c.tenant_id = br_tenant()
      AND r.tenant_id = c.tenant_id AND r.id = c.request_id AND p_user IN (r.subject_id, r.requested_by);
    DELETE FROM member_change_snoozes WHERE tenant_id = br_tenant() AND user_id = p_user;
    RETURN QUERY SELECT 'tenant'::text, br_tenant();
  END $$;

REVOKE ALL ON FUNCTION br_member_change_access(text), br_request_member_change(text, text, text),
  br_my_member_change_requests(text, text, boolean, int), br_withdraw_member_change(text),
  br_decide_member_change(text, text, text), br_comment_member_change(text, text, text),
  br_remove_member_change_comment(text, text), br_snooze_member_change(text), br_void_stale_member_changes(),
  br_voided_member_changes(), br_member_change_channel_facts(text), br_member_change_tenants(int, int),
  br_sweep_member_changes(int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_member_change_access(text), br_request_member_change(text, text, text),
  br_my_member_change_requests(text, text, boolean, int), br_withdraw_member_change(text),
  br_decide_member_change(text, text, text), br_comment_member_change(text, text, text),
  br_remove_member_change_comment(text, text), br_snooze_member_change(text), br_void_stale_member_changes(),
  br_voided_member_changes(), br_member_change_channel_facts(text), br_sweep_member_changes(int, int) TO brain_ripple_app;
GRANT EXECUTE ON FUNCTION br_member_change_tenants(int, int) TO brain_ripple_sync;

CREATE OR REPLACE FUNCTION br_audit_system_actions() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT ARRAY[
    'agent.position_change_expired',
    'agent.position_change_void',
    'decision_card.timed_out',
    'member.tier_change_expired',
    'member.tier_change_void',
    'member_request.expired',
    'member_request.void',
    'message.removal_expired',
    'schedule.fired'
  ]::text[] $$;
