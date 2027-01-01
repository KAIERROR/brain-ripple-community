-- Asking to see one channel or one personal document. The request goes to whoever owns it (an owner of the channel, or
-- the person whose document it is), never to core members, and it grants nothing until that owner says yes; then the
-- usual add-to-channel or share runs, and checks everything again.
-- Nobody but that owner may learn that the channel or document exists: the person who asks gets the same answers
-- whether it exists or not, and sees no name. An owner's no is kept on the owner's side only (refused_at): to the person
-- who asked the request stays open, counts toward the limits, can be withdrawn and ends when one for nothing would.
-- Nobody reads the table directly; every read and write is one of the functions below, which take the workspace and
-- the person from br_tenant() and br_user().
CREATE TABLE access_requests (
  id text NOT NULL CHECK (id ~ '^acr_[a-f0-9]{32}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind IN ('channel', 'doc')),
  -- No foreign key on purpose: an id that names nothing is kept like any other, so asking says nothing.
  target_id text NOT NULL CHECK (length(target_id) BETWEEN 1 AND 200),
  requested_by text NOT NULL REFERENCES "user"(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'granted', 'withdrawn', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- NULL on a request that expired: nobody decided it.
  decided_by text,
  decided_at timestamptz,
  -- The owner said no, or could not say yes because the facts changed (then refused_by is NULL). Only the owner's side
  -- reads it; the status stays as it was, so the person who asked sees nothing change.
  refused_at timestamptz,
  refused_by text,
  PRIMARY KEY (tenant_id, id),
  CHECK ((status = 'open') = (decided_at IS NULL)),
  CHECK (status <> 'open' OR decided_by IS NULL),
  CHECK (status <> 'granted' OR refused_at IS NULL),
  CHECK (refused_at IS NOT NULL OR refused_by IS NULL)
);
CREATE UNIQUE INDEX access_requests_one_open ON access_requests (tenant_id, requested_by, kind, target_id)
  WHERE status = 'open';
CREATE INDEX access_requests_mine ON access_requests (tenant_id, requested_by, created_at DESC, id DESC);
CREATE INDEX access_requests_target ON access_requests (tenant_id, kind, target_id) WHERE status = 'open';

ALTER TABLE access_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE access_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON access_requests FROM PUBLIC;

-- A share an owner gave by saying yes to a request. Kept apart from 'sync' (the document's own share list) and
-- 'mention', so a sync never takes it back.
ALTER TABLE kb_doc_shares DROP CONSTRAINT kb_doc_shares_via_check;
ALTER TABLE kb_doc_shares ADD CONSTRAINT kb_doc_shares_via_check CHECK (via IN ('sync', 'mention', 'request'));

-- Whether the caller owns this channel or personal document now. Read each time: an owner who stopped being one
-- loses the requests at once. It reads only who owns it, never the content.
CREATE FUNCTION br_access_target_owned(p_kind text, p_target text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tenant() IS NOT NULL AND br_user() IS NOT NULL AND CASE p_kind
          WHEN 'channel' THEN br_channel_role(br_tenant(), p_target) IS NOT DISTINCT FROM 'owner'
          WHEN 'doc' THEN EXISTS (SELECT FROM kb_docs d JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
            WHERE d.tenant_id = br_tenant() AND d.id = p_target AND s.kind = 'personal' AND s.owner_id = br_user())
          ELSE false END $$;

-- Asking. Guests may not. The answer never depends on whether the channel or document exists. The lock is the one
-- every tier change takes, so two requests sent at once are counted one after the other.
CREATE FUNCTION br_request_access(p_id text, p_kind text, p_target text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tenant() IS NULL OR br_user() IS NULL THEN RETURN 'forbidden'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('tenant-membership:' || br_tenant(), 0));
    IF coalesce(br_tier(), 'guest') NOT IN ('core', 'inner', 'outer') THEN RETURN 'forbidden'; END IF;
    IF EXISTS (SELECT FROM access_requests r WHERE r.tenant_id = br_tenant() AND r.requested_by = br_user()
        AND r.kind = p_kind AND r.target_id = p_target AND r.status = 'open') THEN RETURN 'duplicate'; END IF;
    IF (SELECT count(*) FILTER (WHERE r.status = 'open') >= 10
          OR count(*) FILTER (WHERE r.created_at > now() - interval '24 hours') >= 10
        FROM access_requests r WHERE r.tenant_id = br_tenant() AND r.requested_by = br_user()) THEN
      RETURN 'limit';
    END IF;
    INSERT INTO access_requests (id, tenant_id, kind, target_id, requested_by) VALUES (p_id, br_tenant(), p_kind, p_target, br_user());
    RETURN 'ok';
  END $$;

-- Who to tell about the caller's own open request: its owners now. Only for the server to send a notice after the
-- request is committed and answered; it is never shown to the person who asked.
CREATE FUNCTION br_access_request_owners(p_request text) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT m.user_id FROM access_requests r
          JOIN channel_members m ON m.tenant_id = r.tenant_id AND m.channel_id = r.target_id AND m.role = 'owner'
        WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.requested_by = br_user() AND r.status = 'open'
          AND r.refused_at IS NULL AND r.kind = 'channel'
        UNION
        SELECT s.owner_id FROM access_requests r
          JOIN kb_docs d ON d.tenant_id = r.tenant_id AND d.id = r.target_id
          JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id AND s.kind = 'personal'
        WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.requested_by = br_user() AND r.status = 'open'
          AND r.refused_at IS NULL AND r.kind = 'doc' AND s.owner_id <> br_user() $$;

-- The caller's own requests, newest first. An owner's no is not read here at all, so a refused request reads open
-- until it is withdrawn or expires, like one for nothing. Only a granted one has a date.
CREATE FUNCTION br_my_access_requests(p_request text, p_before text, p_limit int)
  RETURNS TABLE (id text, kind text, target_id text, state text, created_at timestamptz, granted_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT r.id, r.kind, r.target_id,
          CASE r.status WHEN 'open' THEN 'open' WHEN 'granted' THEN 'granted' WHEN 'withdrawn' THEN 'withdrawn' ELSE 'closed' END,
          r.created_at, CASE WHEN r.status = 'granted' THEN r.decided_at END
        FROM access_requests r
        WHERE r.tenant_id = br_tenant() AND r.requested_by = br_user() AND br_tier() IN ('core', 'inner', 'outer')
          AND (p_request IS NULL OR r.id = p_request)
          AND (p_before IS NULL OR (r.created_at, r.id) < (SELECT b.created_at, b.id FROM access_requests b
            WHERE b.tenant_id = br_tenant() AND b.id = p_before AND b.requested_by = br_user()))
        ORDER BY r.created_at DESC, r.id DESC LIMIT least(greatest(p_limit, 1), 51) $$;

CREATE FUNCTION br_withdraw_access_request(p_request text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM FROM access_requests r WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.requested_by = br_user()
      AND br_tier() IN ('core', 'inner', 'outer');
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    UPDATE access_requests r SET status = 'withdrawn', decided_by = br_user(), decided_at = now()
      WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.requested_by = br_user() AND r.status = 'open';
    RETURN CASE WHEN FOUND THEN 'ok' ELSE 'closed' END;
  END $$;

-- Open requests for what the caller owns now, from people still in the workspace. Core members see only their own.
CREATE FUNCTION br_access_requests_to_me(p_request text, p_before text, p_limit int)
  RETURNS TABLE (id text, kind text, target_id text, requested_by text, created_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT r.id, r.kind, r.target_id, r.requested_by, r.created_at FROM access_requests r
        WHERE r.tenant_id = br_tenant() AND r.status = 'open' AND r.refused_at IS NULL AND r.requested_by <> br_user()
          AND EXISTS (SELECT FROM "member" m WHERE m."organizationId" = r.tenant_id AND m."userId" = r.requested_by)
          AND br_access_target_owned(r.kind, r.target_id)
          AND (p_request IS NULL OR r.id = p_request)
          AND (p_before IS NULL OR (r.created_at, r.id) < (SELECT b.created_at, b.id FROM access_requests b
            WHERE b.tenant_id = br_tenant() AND b.id = p_before))
        ORDER BY r.created_at DESC, r.id DESC LIMIT least(greatest(p_limit, 1), 51) $$;

-- The open request an owner is about to decide, held until the transaction ends: of two owners at once, the second
-- finds it closed. Nothing for a request that is closed, refused, or for something the caller does not own.
CREATE FUNCTION br_hold_access_request(p_request text)
  RETURNS TABLE (id text, kind text, target_id text, requested_by text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RETURN QUERY SELECT r.id, r.kind, r.target_id, r.requested_by FROM access_requests r
      WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.status = 'open' AND r.refused_at IS NULL
        AND r.requested_by <> br_user() AND br_access_target_owned(r.kind, r.target_id)
      FOR UPDATE;
  END $$;

-- The owner decides it. A yes closes it as granted. A no ('declined'), or a yes the facts no longer allow ('void': the
-- person may no longer see this level or join), is written on the owner's side only and records nobody for 'void'.
CREATE FUNCTION br_close_access_request(p_request text, p_status text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF p_status NOT IN ('granted', 'declined', 'void') THEN
      RAISE EXCEPTION 'an owner grants, declines or voids an access request' USING ERRCODE = '22023';
    END IF;
    IF p_status = 'granted' THEN
      UPDATE access_requests r SET status = 'granted', decided_at = now(), decided_by = br_user()
        WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.status = 'open' AND r.refused_at IS NULL
          AND r.requested_by <> br_user() AND br_access_target_owned(r.kind, r.target_id);
    ELSE
      UPDATE access_requests r SET refused_at = now(), refused_by = CASE WHEN p_status = 'void' THEN NULL ELSE br_user() END
        WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.status = 'open' AND r.refused_at IS NULL
          AND r.requested_by <> br_user() AND br_access_target_owned(r.kind, r.target_id);
    END IF;
    RETURN FOUND;
  END $$;

-- The owner of a personal document shares it with the person who asked, as a share by @ does: only while the owner
-- can read it now (not in the trash, not in a frozen space or a folder that waits for its setup, not waiting for its
-- permissions to be pushed), and once the person's tier may read its level. 'shared', 'readable' (they can read it
-- already), 'too_low', 'unreadable' (the owner cannot read it now), or 'missing' (no such open request for this owner).
CREATE FUNCTION br_kb_share_on_request(p_request text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    v_doc text;
    v_user text;
    v_level text;
    v_tier text;
  BEGIN
    SELECT r.target_id, r.requested_by INTO v_doc, v_user FROM access_requests r
      WHERE r.tenant_id = br_tenant() AND r.id = p_request AND r.kind = 'doc' AND r.status = 'open'
        AND r.refused_at IS NULL AND r.requested_by <> br_user();
    IF v_doc IS NULL THEN RETURN 'missing'; END IF;
    SELECT d.data_level INTO v_level FROM kb_docs d JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
      WHERE d.tenant_id = br_tenant() AND d.id = v_doc AND s.kind = 'personal' AND s.owner_id = br_user()
      FOR UPDATE OF d;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    IF NOT br_kb_user_can_read(br_tenant(), v_doc, br_user()) THEN RETURN 'unreadable'; END IF;
    SELECT t.tier INTO v_tier FROM member_tiers t JOIN "member" m ON m."organizationId" = t.tenant_id AND m."userId" = t.user_id
      WHERE t.tenant_id = br_tenant() AND t.user_id = v_user;
    IF v_tier IS NULL OR br_kb_tier_rank(v_tier) < br_kb_tier_rank(br_kb_level_tier(v_level)) THEN RETURN 'too_low'; END IF;
    IF br_kb_user_can_read(br_tenant(), v_doc, v_user) THEN RETURN 'readable'; END IF;
    INSERT INTO kb_doc_shares (tenant_id, doc_id, subject, subject_id, via)
      VALUES (br_tenant(), v_doc, 'user', v_user, 'request') ON CONFLICT DO NOTHING;
    RETURN 'shared';
  END $$;

-- ---- Keeping and clearing ---------------------------------------------------
-- The same keep times as requests to raise a tier: open ones end after p_open_days, closed ones go after p_closed_days.
-- A refused request is open here, so it ends and goes exactly when one for nothing would.
CREATE FUNCTION br_access_request_tenants(p_open_days int, p_closed_days int) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT r.tenant_id FROM access_requests r
        WHERE (r.status = 'open' AND r.created_at <= now() - make_interval(days => p_open_days))
          OR (r.status <> 'open' AND r.decided_at <= now() - make_interval(days => p_closed_days)) $$;

CREATE FUNCTION br_sweep_access_requests(p_open_days int, p_closed_days int)
  RETURNS TABLE (id text, kind text, requested_by text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_tenant() IS NULL OR br_user() IS NOT NULL THEN
      RAISE EXCEPTION 'the access request sweep runs for a workspace, not for a person' USING ERRCODE = '42501';
    END IF;
    IF NOT coalesce(p_open_days BETWEEN 1 AND 90 AND p_closed_days BETWEEN 1 AND 30, false) THEN
      RAISE EXCEPTION 'access request keep times are 1 to 90 and 1 to 30 days' USING ERRCODE = '22023';
    END IF;
    DELETE FROM access_requests r WHERE r.tenant_id = br_tenant() AND r.status <> 'open'
      AND r.decided_at <= now() - make_interval(days => p_closed_days);
    RETURN QUERY UPDATE access_requests r SET status = 'expired', decided_at = now()
      WHERE r.tenant_id = br_tenant() AND r.status = 'open' AND r.created_at <= now() - make_interval(days => p_open_days)
      RETURNING r.id, r.kind, r.requested_by;
  END $$;

-- Somebody leaves the workspace, by whatever path: their own requests go. Requests to them stay and expire like any
-- other: taking them away would tell the person who asked that the owner, and so the document, was there.
CREATE FUNCTION br_access_requests_member_left() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    DELETE FROM access_requests r WHERE r.tenant_id = OLD."organizationId" AND r.requested_by = OLD."userId";
    RETURN OLD;
  END $$;
CREATE TRIGGER access_requests_member_left AFTER DELETE ON "member"
  FOR EACH ROW EXECUTE FUNCTION br_access_requests_member_left();

REVOKE ALL ON FUNCTION br_access_target_owned(text, text), br_request_access(text, text, text),
  br_access_request_owners(text), br_my_access_requests(text, text, int), br_withdraw_access_request(text),
  br_access_requests_to_me(text, text, int), br_hold_access_request(text), br_close_access_request(text, text),
  br_kb_share_on_request(text), br_access_request_tenants(int, int), br_sweep_access_requests(int, int),
  br_access_requests_member_left() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_request_access(text, text, text), br_access_request_owners(text),
  br_my_access_requests(text, text, int), br_withdraw_access_request(text), br_access_requests_to_me(text, text, int),
  br_hold_access_request(text), br_close_access_request(text, text), br_kb_share_on_request(text),
  br_sweep_access_requests(int, int) TO brain_ripple_app;
GRANT EXECUTE ON FUNCTION br_access_request_tenants(int, int) TO brain_ripple_sync;

CREATE OR REPLACE FUNCTION br_audit_system_actions() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT ARRAY[
    'access_request.expired',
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

