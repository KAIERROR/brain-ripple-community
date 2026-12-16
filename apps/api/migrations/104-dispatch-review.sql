
ALTER TABLE dispatch_cards
  ADD COLUMN reviewer_kind text CHECK (reviewer_kind IN ('user', 'agent')),
  ADD COLUMN reviewer_id text CHECK (length(reviewer_id) BETWEEN 1 AND 128),
  ADD COLUMN review_asked_origin_at timestamptz,
  ADD COLUMN redo_count int NOT NULL DEFAULT 0 CHECK (redo_count >= 0),
  ADD COLUMN accepted_by_kind text CHECK (accepted_by_kind IN ('user', 'agent', 'auto', 'self')),
  ADD COLUMN accepted_by_id text CHECK (length(accepted_by_id) BETWEEN 1 AND 128),
  ADD COLUMN accepted_at timestamptz;
UPDATE dispatch_cards SET reviewer_kind = CASE WHEN (dispatcher_kind, dispatcher_id) = (assignee_kind, assignee_id)
    THEN 'user' ELSE dispatcher_kind END,
  reviewer_id = CASE WHEN (dispatcher_kind, dispatcher_id) = (assignee_kind, assignee_id)
    THEN origin_user_id ELSE dispatcher_id END
  WHERE status = 'submitted';
ALTER TABLE dispatch_cards
  ADD CONSTRAINT dispatch_cards_reviewer_when_submitted CHECK ((status = 'submitted') = (reviewer_kind IS NOT NULL)),
  ADD CONSTRAINT dispatch_cards_reviewer_pair CHECK ((reviewer_kind IS NULL) = (reviewer_id IS NULL)),
  ADD CONSTRAINT dispatch_cards_review_asked_origin CHECK (review_asked_origin_at IS NULL
    OR (status = 'submitted' AND reviewer_kind = 'user' AND reviewer_id = origin_user_id)),
  -- Who accepted and when: only on a done card.
  ADD CONSTRAINT dispatch_cards_accepted_when_done CHECK (accepted_by_kind IS NULL OR status = 'done'),
  ADD CONSTRAINT dispatch_cards_accepted_pair CHECK ((accepted_by_kind IS NULL) = (accepted_at IS NULL)),
  ADD CONSTRAINT dispatch_cards_accepted_by_id CHECK (CASE WHEN accepted_by_kind IN ('user', 'agent', 'self')
    THEN accepted_by_id IS NOT NULL ELSE accepted_by_id IS NULL END);
CREATE INDEX dispatch_cards_auto_accept ON dispatch_cards (tenant_id, auto_accept_at) WHERE status = 'submitted';
CREATE INDEX dispatch_cards_parent_item ON dispatch_cards (tenant_id, parent_work_item_id) WHERE parent_work_item_id IS NOT NULL;

-- New event types. auto_accepted is the system's (actor 'system'); a redo carries its reason (1..1000).
ALTER TABLE dispatch_card_events DROP CONSTRAINT dispatch_card_events_type_check;
ALTER TABLE dispatch_card_events ADD CONSTRAINT dispatch_card_events_type_check CHECK (type IN ('created', 'needs_confirm',
  'confirmed', 'accepted', 'returned', 'redispatched', 'transfer_requested', 'transfer_approved', 'transfer_rejected',
  'transfer_withdrawn', 'submitted', 'stopped', 'cap_blocked', 'reviewed', 'redo', 'review_asked_origin', 'auto_accepted',
  'self_completed'));
ALTER TABLE dispatch_card_events DROP CONSTRAINT dispatch_card_events_actor_kind_check;
ALTER TABLE dispatch_card_events ADD CONSTRAINT dispatch_card_events_actor_kind_check CHECK (actor_kind IN ('user', 'agent', 'system'));
ALTER TABLE dispatch_card_events ADD CONSTRAINT dispatch_card_events_system_actor CHECK ((actor_kind = 'system') = (type = 'auto_accepted')
  AND (actor_kind <> 'system' OR actor_id = 'system'));
ALTER TABLE dispatch_card_events ADD CONSTRAINT dispatch_card_events_redo_reason CHECK (type <> 'redo'
  OR (note IS NOT NULL AND length(btrim(note)) BETWEEN 1 AND 1000));

-- The accepted result of a child work item: one per card, written once (br_dispatch_archive), never changed.
CREATE TABLE dispatch_results (
  id text NOT NULL CHECK (id ~ '^dres_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  card_id text NOT NULL,
  work_item_id text NOT NULL,
  space_id text,
  summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 4000),
  accepted_by_kind text NOT NULL CHECK (accepted_by_kind IN ('user', 'agent', 'auto', 'self')),
  accepted_by_id text CHECK (length(accepted_by_id) BETWEEN 1 AND 128),
  accepted_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, card_id),
  FOREIGN KEY (tenant_id, card_id) REFERENCES dispatch_cards (tenant_id, id),
  FOREIGN KEY (tenant_id, work_item_id) REFERENCES work_items (tenant_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces (tenant_id, id),
  CHECK ((accepted_by_kind = 'auto') = (accepted_by_id IS NULL))
);
CREATE INDEX dispatch_results_space ON dispatch_results (tenant_id, space_id) WHERE space_id IS NOT NULL;

-- The parent work item's rollup: a note and nothing else. The links are computed on read from dispatch_cards
-- (parent_work_item_id) and dispatch_results, so no content is copied.
CREATE TABLE dispatch_rollups (
  id text NOT NULL CHECK (id ~ '^drl_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  parent_work_item_id text NOT NULL,
  space_id text,
  note text CHECK (length(note) BETWEEN 1 AND 4000),
  note_by_kind text CHECK (note_by_kind IN ('user', 'agent')),
  note_by_id text CHECK (length(note_by_id) BETWEEN 1 AND 128),
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, parent_work_item_id),
  FOREIGN KEY (tenant_id, parent_work_item_id) REFERENCES work_items (tenant_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces (tenant_id, id),
  CHECK ((note_by_kind IS NULL) = (note_by_id IS NULL)),
  CHECK (note IS NULL OR note_by_kind IS NOT NULL)
);

-- ---- Helpers (definer, about the session's own company: br_tenant() only, never a tenant argument) ----

CREATE FUNCTION br_dispatch_rollup_reader(p_parent text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tenant() IS NOT NULL AND br_user() IS NOT NULL AND EXISTS (SELECT FROM work_items w
          WHERE w.tenant_id = br_tenant() AND w.id = p_parent
          AND br_dispatch_tier_reads(w.tenant_id, br_user(), w.data_level, w.id) AND (
            w.owner_id = br_user()
            OR EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = w.tenant_id AND c.parent_work_item_id = w.id
              AND (c.origin_user_id = br_user() OR (c.dispatcher_kind = 'user' AND c.dispatcher_id = br_user())
                OR (c.dispatcher_kind = 'agent' AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = c.tenant_id
                  AND a.id = c.dispatcher_id AND a.owner_id = br_user()))))
            OR EXISTS (SELECT FROM dispatch_cards p WHERE p.tenant_id = w.tenant_id AND p.work_item_id = w.id
              AND br_dispatch_party(p.tenant_id, p.id)))) $$;
REVOKE ALL ON FUNCTION br_dispatch_rollup_reader(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_rollup_reader(text) TO brain_ripple_app;

-- Archive an accepted card (spec §3): one dispatch_results row with the card's acceptance, the child work item's space
-- now and the summary of the last submission (from the events, never from the caller); for a child of a parent work
-- item, an empty rollup the first time. Only a card of the session's company that is done and was accepted in this same
-- transaction (the acceptance and its archive are one write); a signed-in caller must be a party of the card, the
-- system job (no user: br_dispatch_auto_accept) may archive what it accepted. Running it twice changes nothing.
-- The app and the system job both run as brain_ripple_app (withSystemTenant sets only the company).
CREATE FUNCTION br_dispatch_archive(p_card text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    t text := br_tenant();
    c dispatch_cards%ROWTYPE;
    last_summary text;
  BEGIN
    IF t IS NULL OR (br_user() IS NOT NULL AND NOT br_dispatch_party(t, p_card)) THEN
      RAISE EXCEPTION 'no such dispatch card' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO c FROM dispatch_cards WHERE tenant_id = t AND id = p_card;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'no such dispatch card' USING ERRCODE = '42501';
    END IF;
    IF c.status IS DISTINCT FROM 'done' OR c.accepted_at IS NULL OR c.accepted_at < now() THEN
      RAISE EXCEPTION 'only a card accepted in this transaction is archived' USING ERRCODE = '23514';
    END IF;
    SELECT e.note INTO last_summary FROM dispatch_card_events e
      WHERE e.tenant_id = t AND e.card_id = c.id AND e.type IN ('submitted', 'self_completed') AND e.note IS NOT NULL
      ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
    IF last_summary IS NULL OR length(btrim(last_summary)) = 0 THEN
      RAISE EXCEPTION 'an accepted card has a submission summary' USING ERRCODE = '23514';
    END IF;
    INSERT INTO dispatch_results (id, tenant_id, card_id, work_item_id, space_id, summary, accepted_by_kind, accepted_by_id,
        accepted_at)
      SELECT 'dres_' || replace(gen_random_uuid()::text, '-', ''), t, c.id, c.work_item_id, w.space_id, last_summary,
        c.accepted_by_kind, c.accepted_by_id, c.accepted_at
      FROM work_items w WHERE w.tenant_id = t AND w.id = c.work_item_id
      ON CONFLICT (tenant_id, card_id) DO NOTHING;
    IF c.parent_work_item_id IS NOT NULL THEN
      INSERT INTO dispatch_rollups (id, tenant_id, parent_work_item_id, space_id)
        SELECT 'drl_' || replace(gen_random_uuid()::text, '-', ''), t, w.id, w.space_id
        FROM work_items w WHERE w.tenant_id = t AND w.id = c.parent_work_item_id
        ON CONFLICT (tenant_id, parent_work_item_id) DO NOTHING;
    END IF;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_archive(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_archive(text) TO brain_ripple_app;

-- The 72-hour job (03c, pg-boss dispatch-auto-accept) runs per company with no user (withSystemTenant). RLS shows such a
-- session no card, so it lists and accepts through these two. Due: submitted and auto_accept_at reached, oldest first,
-- at most 200 per call. Ids only.
CREATE FUNCTION br_dispatch_auto_accept_due(p_limit int) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT c.id FROM dispatch_cards c
          WHERE br_tenant() IS NOT NULL AND br_user() IS NULL AND c.tenant_id = br_tenant() AND c.status = 'submitted'
            AND c.auto_accept_at <= clock_timestamp()
          ORDER BY c.auto_accept_at, c.id LIMIT least(greatest(p_limit, 0), 200) $$;
REVOKE ALL ON FUNCTION br_dispatch_auto_accept_due(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_auto_accept_due(int) TO brain_ripple_app;

-- Accept one card automatically: only from the system job (no user), only a submitted card of the session's company
-- whose auto_accept_at has come (the server clock), under the row lock. Writes done / 'auto' / version + 1, the
-- auto_accepted event and the archive in the caller's transaction; true when it did, false when there was nothing to do
-- (someone accepted or sent it back first, or it is not due), so the job can run again safely. The only way to write 'auto'.
CREATE FUNCTION br_dispatch_auto_accept(p_card text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    t text := br_tenant();
    c dispatch_cards%ROWTYPE;
    v_at timestamptz := clock_timestamp();
  BEGIN
    IF t IS NULL OR br_user() IS NOT NULL THEN
      RAISE EXCEPTION 'only the system job accepts a card automatically' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO c FROM dispatch_cards WHERE tenant_id = t AND id = p_card FOR UPDATE;
    IF NOT FOUND OR c.status <> 'submitted' OR c.auto_accept_at IS NULL OR c.auto_accept_at > v_at THEN
      RETURN false;
    END IF;
    UPDATE dispatch_cards SET status = 'done', reviewer_kind = NULL, reviewer_id = NULL, review_asked_origin_at = NULL,
        accepted_by_kind = 'auto', accepted_by_id = NULL, accepted_at = v_at, version = c.version + 1, updated_at = v_at
      WHERE tenant_id = t AND id = p_card;
    INSERT INTO dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, occurred_at)
      VALUES ('dce_' || replace(gen_random_uuid()::text, '-', ''), t, p_card, 'auto_accepted', 'system', 'system', v_at);
    PERFORM br_dispatch_archive(p_card);
    RETURN true;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_auto_accept(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_auto_accept(text) TO brain_ripple_app;

-- ---- Guards (invoker: they run as the app role; the owner and superusers keep what they write) ----

-- The review rules (spec §2), after 091's guard has checked the transition and set the submission time.
CREATE FUNCTION br_dispatch_review_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    me text := public.br_user();
    to_self boolean;
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF NEW.accepted_by_kind IS NOT DISTINCT FROM 'auto' AND (TG_OP = 'INSERT' OR OLD.accepted_by_kind IS DISTINCT FROM 'auto') THEN
      RAISE EXCEPTION 'only the 72-hour job accepts a card automatically' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      NEW.reviewer_kind := NULL;
      NEW.reviewer_id := NULL;
      NEW.review_asked_origin_at := NULL;
      NEW.redo_count := 0;
      NEW.accepted_by_kind := NULL;
      NEW.accepted_by_id := NULL;
      NEW.accepted_at := NULL;
      RETURN NEW;
    END IF;

    -- Unless a step below sets them, these keep the stored values (the app's are ignored).
    NEW.redo_count := OLD.redo_count;
    NEW.accepted_by_kind := OLD.accepted_by_kind;
    NEW.accepted_by_id := OLD.accepted_by_id;
    NEW.accepted_at := OLD.accepted_at;

    IF OLD.status = 'in_progress' AND NEW.status = 'submitted' THEN
      -- A card the asker gave themselves (decided now, not stored: a transfer changes the executor): the executor is the
      -- asker, and the dispatcher is the asker too or an Agent the asker had split the work. Done at once, no review.
      to_self := OLD.assignee_kind = 'user' AND OLD.assignee_id = OLD.origin_user_id
        AND (OLD.dispatcher_kind = 'agent' OR OLD.dispatcher_id = OLD.origin_user_id);
      IF to_self THEN
        IF me IS DISTINCT FROM OLD.assignee_id THEN
          RAISE EXCEPTION 'only the executor completes a card they gave themselves' USING ERRCODE = '42501';
        END IF;
        NEW.status := 'done';
        NEW.submitted_at := NULL;
        NEW.auto_accept_at := NULL;
        NEW.reviewer_kind := NULL;
        NEW.reviewer_id := NULL;
        NEW.accepted_by_kind := 'self';
        NEW.accepted_by_id := OLD.origin_user_id;
        NEW.accepted_at := clock_timestamp();
      ELSE
        NEW.reviewer_kind := OLD.dispatcher_kind;
        NEW.reviewer_id := OLD.dispatcher_id;
        IF (NEW.reviewer_kind, NEW.reviewer_id) = (NEW.assignee_kind, NEW.assignee_id) THEN
          NEW.reviewer_kind := 'user';
          NEW.reviewer_id := OLD.origin_user_id;
        END IF;
        -- Nor through an Agent: a dispatching Agent owned by the person executing would let them accept their own work
        -- as its owner, so the asker reviews (not to_self here, so the asker is not the executor).
        IF NEW.reviewer_kind = 'agent' AND NEW.assignee_kind = 'user' AND EXISTS (SELECT FROM agents a
            WHERE a.tenant_id = OLD.tenant_id AND a.id = NEW.reviewer_id AND a.owner_id = NEW.assignee_id) THEN
          NEW.reviewer_kind := 'user';
          NEW.reviewer_id := OLD.origin_user_id;
        END IF;
      END IF;
      NEW.review_asked_origin_at := NULL;

    ELSIF OLD.status = 'submitted' AND NEW.status IN ('done', 'in_progress') THEN
      IF NOT ((OLD.reviewer_kind = 'user' AND OLD.reviewer_id = me)
          OR (OLD.reviewer_kind = 'agent' AND (OLD.origin_user_id = me OR EXISTS (SELECT FROM agents a
            WHERE a.tenant_id = OLD.tenant_id AND a.id = OLD.reviewer_id AND a.owner_id = me)))) THEN
        RAISE EXCEPTION 'only the current reviewer accepts or sends back a card' USING ERRCODE = '42501';
      END IF;
      -- The person executing never judges their own work, also not as the owner of the reviewing Agent (spec §2).
      IF OLD.assignee_kind = 'user' AND OLD.assignee_id = me THEN
        RAISE EXCEPTION 'the executor never accepts or sends back their own card' USING ERRCODE = '42501';
      END IF;
      IF NEW.status = 'done' THEN
        NEW.accepted_by_kind := OLD.reviewer_kind;
        NEW.accepted_by_id := OLD.reviewer_id;
        NEW.accepted_at := clock_timestamp();
      ELSE
        IF NOT EXISTS (SELECT FROM dispatch_card_events e WHERE e.tenant_id = OLD.tenant_id AND e.card_id = OLD.id
            AND e.type = 'redo' AND e.occurred_at >= now()
            AND ((e.actor_kind = 'user' AND e.actor_id = me) OR (e.actor_kind = 'agent' AND OLD.reviewer_kind = 'agent'
              AND e.actor_id = OLD.reviewer_id))) THEN
          RAISE EXCEPTION 'sending work back needs a reason' USING ERRCODE = '23514';
        END IF;
        NEW.redo_count := OLD.redo_count + 1;
      END IF;
      NEW.reviewer_kind := NULL;
      NEW.reviewer_id := NULL;
      NEW.review_asked_origin_at := NULL;

    ELSIF OLD.status = 'submitted' AND NEW.status = 'submitted'
        AND (NEW.reviewer_kind, NEW.reviewer_id) IS DISTINCT FROM (OLD.reviewer_kind, OLD.reviewer_id) THEN
      -- 「問原提問人」: the dispatching Agent hands the review to the asker, once; auto_accept_at stays (091 keeps it).
      IF NOT (OLD.reviewer_kind = 'agent' AND NEW.reviewer_kind = 'user' AND NEW.reviewer_id = OLD.origin_user_id) THEN
        RAISE EXCEPTION 'the review moves only from the dispatching Agent to the asker' USING ERRCODE = '23514';
      END IF;
      IF NOT (OLD.origin_user_id = me OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = OLD.tenant_id
          AND a.id = OLD.reviewer_id AND a.owner_id = me)) THEN
        RAISE EXCEPTION 'only the reviewing Agent asks the asker' USING ERRCODE = '42501';
      END IF;
      NEW.review_asked_origin_at := clock_timestamp();

    ELSIF NEW.status = 'submitted' THEN
      NEW.reviewer_kind := OLD.reviewer_kind;
      NEW.reviewer_id := OLD.reviewer_id;
      NEW.review_asked_origin_at := OLD.review_asked_origin_at;
    ELSE
      NEW.reviewer_kind := NULL;
      NEW.reviewer_id := NULL;
      NEW.review_asked_origin_at := NULL;
    END IF;

    IF NEW.status = 'submitted' AND (NEW.reviewer_kind, NEW.reviewer_id) IS NOT DISTINCT FROM (NEW.assignee_kind, NEW.assignee_id) THEN
      RAISE EXCEPTION 'the reviewer is never the current executor' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_review_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_cards_review_guard BEFORE INSERT OR UPDATE ON dispatch_cards
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_review_guard();

-- Events: the system's automatic acceptance is written only by br_dispatch_auto_accept (as the owner).
CREATE FUNCTION br_dispatch_review_event_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF NEW.actor_kind = 'system' THEN
      RAISE EXCEPTION 'only the 72-hour job records an automatic acceptance' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_review_event_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_card_events_review_guard BEFORE INSERT ON dispatch_card_events
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_review_event_guard();

-- Results are written once and never changed, by anyone (the owner too): the app has no UPDATE or DELETE right, and this
-- refuses them for every role.
CREATE FUNCTION br_dispatch_result_frozen() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    RAISE EXCEPTION 'an accepted result is never changed or removed' USING ERRCODE = '42501';
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_result_frozen() FROM PUBLIC;
CREATE TRIGGER dispatch_results_frozen BEFORE UPDATE OR DELETE ON dispatch_results
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_result_frozen();
CREATE TRIGGER dispatch_results_no_truncate BEFORE TRUNCATE ON dispatch_results
  FOR EACH STATEMENT EXECUTE FUNCTION br_dispatch_result_frozen();

-- The rollup note: the parent work item's owner, or who dispatched one of its child cards (a person as themselves; an
-- Agent through its owner or the asker the server acts as). Who wrote it and when are the server's; version + 1.
CREATE FUNCTION br_dispatch_rollup_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    me text := public.br_user();
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF me IS NULL THEN
      RAISE EXCEPTION 'only a signed-in session writes a rollup note' USING ERRCODE = '42501';
    END IF;
    IF NOT ((NEW.note_by_kind = 'user' AND NEW.note_by_id = me AND (
          EXISTS (SELECT FROM work_items w WHERE w.tenant_id = OLD.tenant_id AND w.id = OLD.parent_work_item_id AND w.owner_id = me)
          OR EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = OLD.tenant_id AND c.parent_work_item_id = OLD.parent_work_item_id
            AND c.dispatcher_kind = 'user' AND c.dispatcher_id = me)))
        OR (NEW.note_by_kind = 'agent' AND EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = OLD.tenant_id
          AND c.parent_work_item_id = OLD.parent_work_item_id AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = NEW.note_by_id
          AND (c.origin_user_id = me OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = c.tenant_id AND a.id = c.dispatcher_id
            AND a.owner_id = me))))) THEN
      RAISE EXCEPTION 'only the parent work''s owner or a dispatcher of its work writes the rollup note' USING ERRCODE = '42501';
    END IF;
    NEW.version := OLD.version + 1;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_rollup_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_rollups_guard BEFORE UPDATE ON dispatch_rollups
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_rollup_guard();

-- ---- Row security and narrow grants ----
ALTER TABLE dispatch_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_results FORCE ROW LEVEL SECURITY;
ALTER TABLE dispatch_rollups ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_rollups FORCE ROW LEVEL SECURITY;
REVOKE ALL ON dispatch_results, dispatch_rollups FROM PUBLIC;
GRANT SELECT ON dispatch_results, dispatch_rollups TO brain_ripple_app;
GRANT UPDATE (note, note_by_kind, note_by_id, version, updated_at) ON dispatch_rollups TO brain_ripple_app;
GRANT UPDATE (reviewer_kind, reviewer_id, review_asked_origin_at, redo_count, accepted_by_kind, accepted_by_id, accepted_at)
  ON dispatch_cards TO brain_ripple_app;

CREATE POLICY dispatch_result_read ON dispatch_results FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dispatch_party(tenant_id, card_id));
CREATE POLICY dispatch_rollup_read ON dispatch_rollups FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dispatch_rollup_reader(parent_work_item_id));
CREATE POLICY dispatch_rollup_change ON dispatch_rollups FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_dispatch_rollup_reader(parent_work_item_id))
  WITH CHECK (tenant_id = br_tenant() AND br_dispatch_rollup_reader(parent_work_item_id));
