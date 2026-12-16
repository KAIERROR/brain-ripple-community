
CREATE TABLE dispatch_cards (
  id text NOT NULL CHECK (id ~ '^dsp_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  work_item_id text NOT NULL,
  dispatcher_kind text NOT NULL CHECK (dispatcher_kind IN ('user', 'agent')),
  dispatcher_id text NOT NULL CHECK (length(dispatcher_id) BETWEEN 1 AND 128),
  assignee_kind text NOT NULL CHECK (assignee_kind IN ('user', 'agent')),
  assignee_id text NOT NULL CHECK (length(assignee_id) BETWEEN 1 AND 128),
  origin_user_id text NOT NULL CHECK (length(origin_user_id) BETWEEN 1 AND 128),
  parent_task_id text,
  parent_work_item_id text,
  data_level text NOT NULL CHECK (data_level IN ('public', 'internal', 'confidential', 'secret')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  expected_output text NOT NULL CHECK (length(expected_output) BETWEEN 1 AND 2000),
  status text NOT NULL CHECK (status IN ('needs_confirm', 'pending', 'in_progress', 'transfer_pending', 'returned',
    'submitted', 'done', 'stopped')),
  status_before_request text CHECK (status_before_request IN ('pending', 'in_progress')),
  transfer_count int NOT NULL DEFAULT 0 CHECK (transfer_count BETWEEN 0 AND 3),
  handler_ids text[] NOT NULL CHECK (cardinality(handler_ids) BETWEEN 1 AND 16),
  returned_by text[] NOT NULL DEFAULT '{}' CHECK (cardinality(returned_by) <= 16),
  auto boolean NOT NULL,
  due_at timestamptz,
  submitted_at timestamptz,
  auto_accept_at timestamptz,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, work_item_id),
  FOREIGN KEY (tenant_id, work_item_id) REFERENCES work_items (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_task_id) REFERENCES agent_tasks (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_work_item_id) REFERENCES work_items (tenant_id, id),
  CHECK ((status = 'transfer_pending') = (status_before_request IS NOT NULL)),
  CHECK (status <> 'needs_confirm' OR auto),
  CHECK ((submitted_at IS NULL) = (auto_accept_at IS NULL)),
  CHECK (submitted_at IS NULL OR auto_accept_at = submitted_at + interval '72 hours'),
  CHECK (parent_work_item_id IS DISTINCT FROM work_item_id)
);
CREATE INDEX dispatch_cards_assignee ON dispatch_cards (tenant_id, assignee_kind, assignee_id, status);
CREATE INDEX dispatch_cards_origin ON dispatch_cards (tenant_id, origin_user_id, status);
CREATE INDEX dispatch_cards_auto ON dispatch_cards (tenant_id, origin_user_id, created_at) WHERE auto;
CREATE INDEX dispatch_cards_parent_task ON dispatch_cards (tenant_id, parent_task_id) WHERE parent_task_id IS NOT NULL;

CREATE TABLE dispatch_transfer_requests (
  id text NOT NULL CHECK (id ~ '^dtr_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  card_id text NOT NULL,
  from_kind text NOT NULL CHECK (from_kind IN ('user', 'agent')),
  from_id text NOT NULL CHECK (length(from_id) BETWEEN 1 AND 128),
  to_kind text NOT NULL CHECK (to_kind IN ('user', 'agent')),
  to_id text NOT NULL CHECK (length(to_id) BETWEEN 1 AND 128),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  decided_by_kind text CHECK (decided_by_kind IN ('agent_rule', 'user')),
  decided_by_id text CHECK (length(decided_by_id) BETWEEN 1 AND 128),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, card_id) REFERENCES dispatch_cards (tenant_id, id),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (status IN ('approved', 'rejected') OR decided_by_kind IS NULL),
  CHECK (status NOT IN ('approved', 'rejected') OR decided_by_kind IS NOT NULL),
  CHECK ((decided_by_kind = 'user') = (decided_by_id IS NOT NULL))
);
-- One card has at most one pending transfer request.
CREATE UNIQUE INDEX dispatch_transfer_one_pending ON dispatch_transfer_requests (tenant_id, card_id) WHERE status = 'pending';

CREATE TABLE dispatch_card_events (
  id text NOT NULL CHECK (id ~ '^dce_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  card_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('created', 'needs_confirm', 'confirmed', 'accepted', 'returned', 'redispatched',
    'transfer_requested', 'transfer_approved', 'transfer_rejected', 'transfer_withdrawn', 'submitted', 'stopped', 'cap_blocked')),
  actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'agent')),
  actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  return_code text CHECK (return_code IN ('no_access', 'no_time', 'unclear', 'not_mine', 'other')),
  note text CHECK (length(note) <= 4000),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, card_id) REFERENCES dispatch_cards (tenant_id, id),
  CHECK ((type = 'returned') = (return_code IS NOT NULL))
);
CREATE INDEX dispatch_card_events_card ON dispatch_card_events (tenant_id, card_id, occurred_at);

CREATE FUNCTION br_dispatch_tier_reads(p_tenant text, p_user text, p_level text, p_work_item text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT FROM member_tiers t WHERE t.tenant_id = p_tenant AND t.user_id = p_user
          AND br_kb_tier_rank(t.tier) >= br_kb_tier_rank(br_kb_level_tier(p_level))
          AND br_kb_tier_rank(t.tier) >= coalesce((SELECT br_kb_tier_rank(br_kb_level_tier(w.data_level)) FROM work_items w
                WHERE w.tenant_id = p_tenant AND w.id = p_work_item), 4)) $$;
REVOKE ALL ON FUNCTION br_dispatch_tier_reads(text, text, text, text) FROM PUBLIC;

-- The same, for the signed-in person (the card read policy: the asker too must still read the level). A boolean only.
CREATE FUNCTION br_dispatch_reads_level(p_tenant text, p_level text, p_work_item text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL
          AND br_dispatch_tier_reads(p_tenant, br_user(), p_level, p_work_item) $$;
REVOKE ALL ON FUNCTION br_dispatch_reads_level(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_reads_level(text, text, text) TO brain_ripple_app;

CREATE FUNCTION br_dispatch_party(p_tenant text, p_card text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND EXISTS (SELECT FROM dispatch_cards c
          WHERE c.tenant_id = p_tenant AND c.id = p_card
          AND br_dispatch_tier_reads(c.tenant_id, br_user(), c.data_level, c.work_item_id) AND (
            c.origin_user_id = br_user()
            OR (c.dispatcher_kind = 'user' AND c.dispatcher_id = br_user())
            OR (c.status <> 'needs_confirm' AND ('user:' || br_user()) = ANY (c.handler_ids))
            OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = c.tenant_id AND a.owner_id = br_user()
                 AND ((c.status <> 'needs_confirm' AND ('agent:' || a.id) = ANY (c.handler_ids))
                   OR (c.dispatcher_kind = 'agent' AND c.dispatcher_id = a.id))))) $$;
REVOKE ALL ON FUNCTION br_dispatch_party(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_party(text, text) TO brain_ripple_app;

CREATE FUNCTION br_dispatch_in_company(p_tenant text, p_kind text, p_id text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND CASE p_kind
          WHEN 'user' THEN EXISTS (SELECT FROM "member" m WHERE m."organizationId" = p_tenant AND m."userId" = p_id)
          WHEN 'agent' THEN EXISTS (SELECT FROM agents a WHERE a.tenant_id = p_tenant AND a.id = p_id)
          ELSE false END $$;
REVOKE ALL ON FUNCTION br_dispatch_in_company(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_in_company(text, text, text) TO brain_ripple_app;

CREATE FUNCTION br_dispatch_cap_hit(p_tenant text, p_origin text, p_assignee_kind text, p_assignee_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ WITH sent AS (
          SELECT c.assignee_kind, c.assignee_id, (c.created_at AT TIME ZONE 'Asia/Taipei') AS at
          FROM dispatch_cards c
          WHERE c.tenant_id = p_tenant AND c.origin_user_id = p_origin AND c.auto AND c.status <> 'needs_confirm'
            AND c.created_at >= (date_trunc('day', clock_timestamp() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei'))
        SELECT CASE
          WHEN p_tenant IS DISTINCT FROM br_tenant() OR p_origin IS DISTINCT FROM br_user() THEN 'denied'
          WHEN (SELECT count(*) FROM sent) >= 10 THEN 'day'
          WHEN (SELECT count(*) FROM sent WHERE at >= date_trunc('hour', clock_timestamp() AT TIME ZONE 'Asia/Taipei')) >= 3 THEN 'hour'
          WHEN (SELECT count(*) FROM sent WHERE assignee_kind = p_assignee_kind AND assignee_id = p_assignee_id) >= 3 THEN 'assignee'
          END $$;
REVOKE ALL ON FUNCTION br_dispatch_cap_hit(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_cap_hit(text, text, text, text) TO brain_ripple_app;

-- ---- Guards (invoker: they run as the app role; the owner and superusers keep what they write) ----
CREATE FUNCTION br_dispatch_card_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    new_key text := NEW.assignee_kind || ':' || NEW.assignee_id;
    old_key text;
    hit text;
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF public.br_user() IS NULL THEN
      RAISE EXCEPTION 'only a signed-in session changes a dispatch card' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'INSERT' THEN
      IF NEW.status NOT IN ('pending', 'needs_confirm') THEN
        RAISE EXCEPTION 'a dispatch card starts pending or waiting for confirmation' USING ERRCODE = '23514';
      END IF;
      IF NEW.dispatcher_kind = 'user' AND NEW.dispatcher_id <> public.br_user() THEN
        RAISE EXCEPTION 'a person dispatches only as themselves' USING ERRCODE = '42501';
      END IF;
      IF NOT public.br_dispatch_in_company(NEW.tenant_id, NEW.dispatcher_kind, NEW.dispatcher_id)
          OR NOT public.br_dispatch_in_company(NEW.tenant_id, NEW.assignee_kind, NEW.assignee_id)
          OR NOT public.br_dispatch_in_company(NEW.tenant_id, 'user', NEW.origin_user_id) THEN
        RAISE EXCEPTION 'every party of a dispatch card is in this company' USING ERRCODE = '23503';
      END IF;
      IF NEW.dispatcher_kind = NEW.assignee_kind AND NEW.dispatcher_id = NEW.assignee_id THEN
        RAISE EXCEPTION 'nobody dispatches to themselves' USING ERRCODE = '23514';
      END IF;
      IF NEW.auto AND NEW.status = 'pending' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('dispatch-cap:' || NEW.tenant_id || ':' || NEW.origin_user_id, 0));
        hit := public.br_dispatch_cap_hit(NEW.tenant_id, NEW.origin_user_id, NEW.assignee_kind, NEW.assignee_id);
        IF hit IS NOT NULL THEN
          RAISE EXCEPTION 'automatic dispatch is over the % cap', hit USING ERRCODE = '23514';
        END IF;
      END IF;
      NEW.handler_ids := ARRAY[new_key];
      NEW.returned_by := '{}';
      NEW.transfer_count := 0;
      NEW.status_before_request := NULL;
      NEW.submitted_at := NULL;
      NEW.auto_accept_at := NULL;
      NEW.version := 1;
      NEW.created_at := clock_timestamp();
      NEW.updated_at := NEW.created_at;
      RETURN NEW;
    END IF;

    old_key := OLD.assignee_kind || ':' || OLD.assignee_id;
    -- The state machine (packages/contracts/src/dispatch.ts dispatchTransitions).
    IF NEW.status <> OLD.status AND NOT (NEW.status = ANY (CASE OLD.status
        WHEN 'needs_confirm' THEN ARRAY['pending', 'stopped']
        WHEN 'pending' THEN ARRAY['in_progress', 'returned', 'transfer_pending', 'stopped']
        WHEN 'in_progress' THEN ARRAY['submitted', 'returned', 'transfer_pending', 'stopped']
        WHEN 'transfer_pending' THEN ARRAY['pending', 'in_progress', 'stopped']
        WHEN 'returned' THEN ARRAY['pending', 'stopped']
        WHEN 'submitted' THEN ARRAY['done', 'in_progress', 'stopped']
        ELSE ARRAY[]::text[] END)) THEN
      RAISE EXCEPTION 'a dispatch card does not go from % to %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;

    IF NEW.status <> OLD.status AND NEW.status IN ('stopped', 'done') AND NOT (OLD.origin_user_id = public.br_user()
        OR (OLD.dispatcher_kind = 'user' AND OLD.dispatcher_id = public.br_user())
        OR (OLD.dispatcher_kind = 'agent' AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = OLD.tenant_id
          AND a.id = OLD.dispatcher_id AND a.owner_id = public.br_user()))) THEN
      RAISE EXCEPTION 'only the asker or who dispatched stops or accepts a card' USING ERRCODE = '42501';
    END IF;

    -- A returned card leaves only when stopped or sent to someone new: never back to who returned it (spec §2 returned_by,
    -- acceptance 9). Keeping the executor would skip the handler check below.
    IF OLD.status = 'returned' AND NEW.status = 'pending'
        AND (NEW.assignee_kind, NEW.assignee_id) IS NOT DISTINCT FROM (OLD.assignee_kind, OLD.assignee_id) THEN
      RAISE EXCEPTION 'a returned card goes to someone new' USING ERRCODE = '23514';
    END IF;

    -- Waiting on a transfer remembers where it came from; leaving it goes back there, or to pending with the new executor.
    IF NEW.status = 'transfer_pending' AND OLD.status <> 'transfer_pending' THEN
      NEW.status_before_request := OLD.status;
    ELSIF NEW.status = 'transfer_pending' THEN
      NEW.status_before_request := OLD.status_before_request;
    ELSE
      IF OLD.status = 'transfer_pending' AND NEW.status NOT IN ('stopped', OLD.status_before_request)
          AND NOT (NEW.status = 'pending' AND (NEW.assignee_kind, NEW.assignee_id) IS DISTINCT FROM (OLD.assignee_kind, OLD.assignee_id)) THEN
        RAISE EXCEPTION 'a transfer that is not approved goes back to %', OLD.status_before_request USING ERRCODE = '23514';
      END IF;
      NEW.status_before_request := NULL;
    END IF;

    -- A new executor: only an approved transfer (counts once, at most 3) or the dispatcher sending a returned card again
    -- (does not count). Never someone who handled this card before, and only inside the company.
    IF (NEW.assignee_kind, NEW.assignee_id) IS DISTINCT FROM (OLD.assignee_kind, OLD.assignee_id) THEN
      IF NOT ((OLD.status = 'transfer_pending' AND NEW.status = 'pending' AND NEW.transfer_count = OLD.transfer_count + 1)
          OR (OLD.status = 'returned' AND NEW.status = 'pending' AND NEW.transfer_count = OLD.transfer_count)) THEN
        RAISE EXCEPTION 'the executor changes only through an approved transfer or a new dispatch' USING ERRCODE = '23514';
      END IF;
      -- A transfer moves the card only to whom a request approved in this same transaction named.
      IF OLD.status = 'transfer_pending' AND NOT EXISTS (SELECT FROM dispatch_transfer_requests r
          WHERE r.tenant_id = OLD.tenant_id AND r.card_id = OLD.id AND r.status = 'approved' AND r.decided_at >= now()
            AND (r.from_kind, r.from_id) = (OLD.assignee_kind, OLD.assignee_id)
            AND (r.to_kind, r.to_id) = (NEW.assignee_kind, NEW.assignee_id)) THEN
        RAISE EXCEPTION 'a card is transferred only by an approved request' USING ERRCODE = '23514';
      END IF;
      -- A returned card is sent again only by who dispatched it (for an Agent: its owner or the asker).
      IF OLD.status = 'returned' AND NOT ((OLD.dispatcher_kind = 'user' AND OLD.dispatcher_id = public.br_user())
          OR (OLD.dispatcher_kind = 'agent' AND (OLD.origin_user_id = public.br_user() OR EXISTS (SELECT FROM agents a
            WHERE a.tenant_id = OLD.tenant_id AND a.id = OLD.dispatcher_id AND a.owner_id = public.br_user())))) THEN
        RAISE EXCEPTION 'only who dispatched a returned card sends it again' USING ERRCODE = '42501';
      END IF;
      IF new_key = ANY (OLD.handler_ids) THEN
        RAISE EXCEPTION 'this card has been with them before' USING ERRCODE = '23514';
      END IF;
      IF NOT public.br_dispatch_in_company(NEW.tenant_id, NEW.assignee_kind, NEW.assignee_id) THEN
        RAISE EXCEPTION 'every party of a dispatch card is in this company' USING ERRCODE = '23503';
      END IF;
      NEW.handler_ids := OLD.handler_ids || new_key;
    ELSE
      IF NEW.transfer_count <> OLD.transfer_count THEN
        RAISE EXCEPTION 'the transfer count moves only with an approved transfer' USING ERRCODE = '23514';
      END IF;
      NEW.handler_ids := OLD.handler_ids;
    END IF;

    -- Who returned it stays on the card (the dispatcher cannot send it back to them).
    IF NEW.status = 'returned' AND OLD.status <> 'returned' THEN
      NEW.returned_by := OLD.returned_by || old_key;
    ELSE
      NEW.returned_by := OLD.returned_by;
    END IF;

    -- Confirming a capped dispatch makes it a person's dispatch; nothing else changes auto.
    IF OLD.status = 'needs_confirm' AND NEW.status = 'pending' THEN
      IF NEW.auto OR OLD.origin_user_id <> public.br_user() THEN
        RAISE EXCEPTION 'only the asker confirms, and a confirmed dispatch is not automatic' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.auto IS DISTINCT FROM OLD.auto THEN
      RAISE EXCEPTION 'auto changes only on confirmation' USING ERRCODE = '23514';
    END IF;

    -- Submission time is the server's; acceptance is 72 calendar hours later. A redo clears it.
    IF NEW.status = 'submitted' AND OLD.status <> 'submitted' THEN
      NEW.submitted_at := clock_timestamp();
      NEW.auto_accept_at := NEW.submitted_at + interval '72 hours';
    ELSIF OLD.status = 'submitted' AND NEW.status = 'in_progress' THEN
      NEW.submitted_at := NULL;
      NEW.auto_accept_at := NULL;
    ELSE
      NEW.submitted_at := OLD.submitted_at;
      NEW.auto_accept_at := OLD.auto_accept_at;
    END IF;

    NEW.version := OLD.version + 1;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_card_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_cards_guard BEFORE INSERT OR UPDATE ON dispatch_cards
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_card_guard();

CREATE FUNCTION br_dispatch_transfer_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    card dispatch_cards%ROWTYPE;
    me text := public.br_user();
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF public.br_user() IS NULL THEN
      RAISE EXCEPTION 'only a signed-in session changes a transfer request' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      SELECT * INTO card FROM dispatch_cards c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.card_id;
      IF NOT FOUND OR (NEW.from_kind, NEW.from_id) IS DISTINCT FROM (card.assignee_kind, card.assignee_id) THEN
        RAISE EXCEPTION 'only the current executor asks to transfer a card' USING ERRCODE = '42501';
      END IF;
      IF (NEW.from_kind = 'user' AND NEW.from_id <> public.br_user()) OR (NEW.from_kind = 'agent' AND NOT EXISTS (
          SELECT FROM agents a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.from_id AND a.owner_id = public.br_user())) THEN
        RAISE EXCEPTION 'a transfer is asked for only by the executor or its owner' USING ERRCODE = '42501';
      END IF;
      IF card.transfer_count >= 3 THEN
        RAISE EXCEPTION 'this card has been transferred 3 times' USING ERRCODE = '23514';
      END IF;
      IF (NEW.to_kind || ':' || NEW.to_id) = ANY (card.handler_ids) THEN
        RAISE EXCEPTION 'this card has been with them before' USING ERRCODE = '23514';
      END IF;
      IF NOT public.br_dispatch_in_company(NEW.tenant_id, NEW.to_kind, NEW.to_id) THEN
        RAISE EXCEPTION 'every party of a dispatch card is in this company' USING ERRCODE = '23503';
      END IF;
      NEW.status := 'pending';
      NEW.decided_by_kind := NULL;
      NEW.decided_by_id := NULL;
      NEW.decided_at := NULL;
      NEW.created_at := clock_timestamp();
      RETURN NEW;
    END IF;
    IF OLD.status <> 'pending' OR NEW.status NOT IN ('approved', 'rejected', 'withdrawn') THEN
      RAISE EXCEPTION 'a transfer request is decided or withdrawn once' USING ERRCODE = '23514';
    END IF;
    IF (NEW.id, NEW.tenant_id, NEW.card_id, NEW.from_kind, NEW.from_id, NEW.to_kind, NEW.to_id, NEW.reason, NEW.created_at)
        IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.card_id, OLD.from_kind, OLD.from_id, OLD.to_kind, OLD.to_id, OLD.reason,
          OLD.created_at) THEN
      RAISE EXCEPTION 'a transfer request keeps what was asked' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO card FROM dispatch_cards c WHERE c.tenant_id = OLD.tenant_id AND c.id = OLD.card_id;
    IF NEW.status = 'withdrawn' THEN
      IF NOT ((OLD.from_kind = 'user' AND OLD.from_id = me) OR (OLD.from_kind = 'agent' AND EXISTS (
          SELECT FROM agents a WHERE a.tenant_id = OLD.tenant_id AND a.id = OLD.from_id AND a.owner_id = me))) THEN
        RAISE EXCEPTION 'only who asked withdraws a transfer request' USING ERRCODE = '42501';
      END IF;
      NEW.decided_by_kind := NULL;
      NEW.decided_by_id := NULL;
    ELSIF NEW.decided_by_kind = 'user' THEN
      -- The person who dispatched; when an Agent dispatched, the asker (spec §1, B7).
      IF NOT ((card.dispatcher_kind = 'user' AND card.dispatcher_id = me) OR (card.dispatcher_kind = 'agent' AND card.origin_user_id = me)) THEN
        RAISE EXCEPTION 'only who dispatched decides a transfer' USING ERRCODE = '42501';
      END IF;
      NEW.decided_by_id := me;
    ELSE
      -- The three rules are only for an Agent that dispatched (spec §1); the route checks them before it writes this.
      IF card.dispatcher_kind IS DISTINCT FROM 'agent' THEN
        RAISE EXCEPTION 'only an Agent dispatcher approves by its rules' USING ERRCODE = '42501';
      END IF;
      IF OLD.to_kind IS DISTINCT FROM 'agent' THEN
        RAISE EXCEPTION 'the rules approve a transfer only to an Agent' USING ERRCODE = '42501';
      END IF;
      -- Written for the dispatching Agent: by the asker (the server acts as them) or the Agent's owner (the Bridge, 02c).
      IF NOT (card.origin_user_id = me OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = card.tenant_id
          AND a.id = card.dispatcher_id AND a.owner_id = me)) THEN
        RAISE EXCEPTION 'only the asker or the dispatching Agent''s owner records a rule approval' USING ERRCODE = '42501';
      END IF;
      -- Never by who asked for the transfer (or the owner of the Agent that asked): nobody approves their own request.
      IF (OLD.from_kind = 'user' AND OLD.from_id = me) OR (OLD.from_kind = 'agent' AND EXISTS (SELECT FROM agents a
          WHERE a.tenant_id = OLD.tenant_id AND a.id = OLD.from_id AND a.owner_id = me)) THEN
        RAISE EXCEPTION 'nobody approves their own transfer request' USING ERRCODE = '42501';
      END IF;
      NEW.decided_by_kind := 'agent_rule';
      NEW.decided_by_id := NULL;
    END IF;
    NEW.decided_at := clock_timestamp();
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_transfer_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_transfer_requests_guard BEFORE INSERT OR UPDATE ON dispatch_transfer_requests
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_transfer_guard();

-- Events: the server's clock; a person acts as themselves; an Agent actor is a party of the card.
CREATE FUNCTION br_dispatch_event_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF public.br_user() IS NULL OR (NEW.actor_kind = 'user' AND NEW.actor_id <> public.br_user()) THEN
      RAISE EXCEPTION 'a person records dispatch events only as themselves' USING ERRCODE = '42501';
    END IF;
    IF NEW.actor_kind = 'agent' AND NOT EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = NEW.tenant_id
        AND c.id = NEW.card_id AND (('agent:' || NEW.actor_id) = ANY (c.handler_ids)
          OR (c.dispatcher_kind = 'agent' AND c.dispatcher_id = NEW.actor_id))) THEN
      RAISE EXCEPTION 'an Agent records events only on cards it dispatched or handled' USING ERRCODE = '42501';
    END IF;
    NEW.occurred_at := clock_timestamp();
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_event_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_card_events_guard BEFORE INSERT ON dispatch_card_events
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_event_guard();

-- ---- Row security and narrow grants ----
ALTER TABLE dispatch_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_cards FORCE ROW LEVEL SECURITY;
ALTER TABLE dispatch_transfer_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_transfer_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE dispatch_card_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_card_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON dispatch_cards, dispatch_transfer_requests, dispatch_card_events FROM PUBLIC;
GRANT SELECT, INSERT ON dispatch_cards, dispatch_transfer_requests, dispatch_card_events TO brain_ripple_app;
GRANT UPDATE (status, status_before_request, transfer_count, handler_ids, returned_by, assignee_kind, assignee_id, auto,
  submitted_at, auto_accept_at, version, updated_at) ON dispatch_cards TO brain_ripple_app;
GRANT UPDATE (status, decided_by_kind, decided_by_id, decided_at) ON dispatch_transfer_requests TO brain_ripple_app;

CREATE POLICY dispatch_card_read ON dispatch_cards FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dispatch_reads_level(tenant_id, data_level, work_item_id)
    AND (origin_user_id = br_user() OR br_dispatch_party(tenant_id, id)));
CREATE POLICY dispatch_card_create ON dispatch_cards FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());
CREATE POLICY dispatch_card_change ON dispatch_cards FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, id))
  WITH CHECK (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, id));
CREATE POLICY dispatch_transfer_read ON dispatch_transfer_requests FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, card_id));
CREATE POLICY dispatch_transfer_create ON dispatch_transfer_requests FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, card_id));
CREATE POLICY dispatch_transfer_change ON dispatch_transfer_requests FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, card_id))
  WITH CHECK (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, card_id));
CREATE POLICY dispatch_event_read ON dispatch_card_events FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, card_id));
CREATE POLICY dispatch_event_add ON dispatch_card_events FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, card_id));
