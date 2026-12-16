
-- ---- (1) ----
CREATE OR REPLACE FUNCTION br_dispatch_card_mover_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    me text := public.br_user();
    to_self boolean;
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
    to_self := OLD.assignee_kind = 'user' AND OLD.assignee_id = OLD.origin_user_id
      AND (OLD.dispatcher_kind = 'agent' OR OLD.dispatcher_id = OLD.origin_user_id);
    IF NEW.status = 'stopped' AND OLD.assignee_kind = 'user' AND OLD.assignee_id = me AND NOT coalesce(to_self, false) THEN
      RAISE EXCEPTION 'the executor never stops their own card' USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'transfer_pending' THEN
      IF NEW.status <> 'stopped' AND EXISTS (SELECT FROM dispatch_transfer_requests r WHERE r.tenant_id = OLD.tenant_id
          AND r.card_id = OLD.id AND r.status = 'pending') THEN
        RAISE EXCEPTION 'a card leaves a transfer only once its request is withdrawn or decided' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status = 'submitted' AND NEW.status = 'in_progress' THEN
      IF me IS NULL OR NOT (OLD.origin_user_id = me
          OR (OLD.dispatcher_kind = 'user' AND OLD.dispatcher_id = me)
          OR (OLD.dispatcher_kind = 'agent' AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = OLD.tenant_id
            AND a.id = OLD.dispatcher_id AND a.owner_id = me))) THEN
        RAISE EXCEPTION 'only the asker or who dispatched sends submitted work back' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.status IN ('in_progress', 'submitted', 'returned', 'transfer_pending') THEN
      IF me IS NULL OR NOT ((OLD.assignee_kind = 'user' AND OLD.assignee_id = me)
          OR (OLD.assignee_kind = 'agent' AND EXISTS (SELECT FROM agents a WHERE a.tenant_id = OLD.tenant_id
            AND a.id = OLD.assignee_id AND a.owner_id = me))
          OR (NEW.status = 'returned' AND coalesce(public.br_dispatch_reclaimable(OLD.tenant_id, OLD.id), false))) THEN
        RAISE EXCEPTION 'only the executor (or its Agent''s owner) moves the work on' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END $$;

-- ---- (2) ----
CREATE OR REPLACE FUNCTION br_dispatch_card_guard() RETURNS trigger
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
    ELSIF OLD.status = 'submitted' AND NEW.status IN ('in_progress', 'stopped') THEN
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
