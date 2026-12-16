
-- ---- (1) ----
CREATE OR REPLACE FUNCTION br_dispatch_card_mover_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    me text := public.br_user();
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
    IF NEW.status = 'stopped' AND OLD.assignee_kind = 'user' AND OLD.assignee_id = me THEN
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
-- 114's function with the card lock NOWAIT (above); the API holds the card already, so only a direct write can fail here.
CREATE OR REPLACE FUNCTION br_dispatch_transfer_card_state() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    card_status text;
  BEGIN
    SELECT c.status INTO card_status FROM public.dispatch_cards c
      WHERE (c.tenant_id, c.id) = (NEW.tenant_id, NEW.card_id) FOR NO KEY UPDATE NOWAIT;
    IF NOT FOUND OR card_status IN ('done', 'stopped')
        OR (TG_OP = 'UPDATE' AND card_status <> 'transfer_pending') THEN
      RAISE EXCEPTION 'the card is not in a state that allows this transfer request change' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
