
CREATE OR REPLACE FUNCTION br_dispatch_party(p_tenant text, p_card text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND EXISTS (SELECT FROM dispatch_cards c
          WHERE c.tenant_id = p_tenant AND c.id = p_card
          AND br_dispatch_tier_reads(c.tenant_id, br_user(), c.data_level, c.work_item_id) AND (
            c.origin_user_id = br_user()
            OR (c.dispatcher_kind = 'user' AND c.dispatcher_id = br_user())
            OR (c.status <> 'needs_confirm' AND ('user:' || br_user()) = ANY (c.handler_ids))
            OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = c.tenant_id AND a.owner_id = br_user()
                 AND ((c.status <> 'needs_confirm' AND ('agent:' || a.id) = ANY (c.handler_ids))
                   OR (c.status <> 'needs_confirm' AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = a.id))))) $$;
REVOKE ALL ON FUNCTION br_dispatch_party(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_party(text, text) TO brain_ripple_app;

CREATE FUNCTION br_dispatch_card_mover_guard() RETURNS trigger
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
            AND a.id = OLD.assignee_id AND a.owner_id = me))) THEN
        RAISE EXCEPTION 'only the executor (or its Agent''s owner) moves the work on' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_card_mover_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_cards_guard_mover BEFORE UPDATE ON dispatch_cards
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_card_mover_guard();

-- The card and its pending request must agree at commit. The API locks the card before writing a request.
-- Lock it here too for direct writes so creating or deciding a request cannot race with stopping the card.
CREATE FUNCTION br_dispatch_transfer_card_state() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    card_status text;
  BEGIN
    SELECT c.status INTO card_status FROM public.dispatch_cards c
      WHERE (c.tenant_id, c.id) = (NEW.tenant_id, NEW.card_id) FOR NO KEY UPDATE;
    IF NOT FOUND OR card_status IN ('done', 'stopped')
        OR (TG_OP = 'UPDATE' AND card_status <> 'transfer_pending') THEN
      RAISE EXCEPTION 'the card is not in a state that allows this transfer request change' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_transfer_card_state() FROM PUBLIC;
CREATE TRIGGER dispatch_transfer_requests_card_state_insert BEFORE INSERT ON dispatch_transfer_requests
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_transfer_card_state();
CREATE TRIGGER dispatch_transfer_requests_card_state_decide BEFORE UPDATE OF status ON dispatch_transfer_requests
  FOR EACH ROW WHEN (NEW.status IN ('approved', 'rejected')) EXECUTE FUNCTION br_dispatch_transfer_card_state();

-- The authorized card update has already run its guards. The requester may be someone else, so this trigger
-- acts as the table owner for this card's pending request only. The app cannot call it directly.
CREATE FUNCTION br_dispatch_withdraw_on_close() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE public.dispatch_transfer_requests
      SET status = 'withdrawn', decided_at = clock_timestamp(), decided_by_kind = NULL, decided_by_id = NULL
      WHERE (tenant_id, card_id) = (NEW.tenant_id, NEW.id) AND status = 'pending';
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_withdraw_on_close() FROM PUBLIC;
CREATE TRIGGER dispatch_cards_withdraw_on_close AFTER UPDATE OF status ON dispatch_cards
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('stopped', 'done'))
  EXECUTE FUNCTION br_dispatch_withdraw_on_close();

CREATE FUNCTION br_dispatch_rule_approval_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    card dispatch_cards%ROWTYPE;
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF NEW.status IS DISTINCT FROM 'approved' OR NEW.decided_by_kind IS DISTINCT FROM 'agent_rule'
        OR OLD.to_kind IS DISTINCT FROM 'agent' THEN
      RETURN NEW;
    END IF;
    SELECT * INTO card FROM dispatch_cards c WHERE c.tenant_id = OLD.tenant_id AND c.id = OLD.card_id;
    IF NOT FOUND OR card.dispatcher_kind IS DISTINCT FROM 'agent' THEN
      RAISE EXCEPTION 'only an Agent dispatcher approves by its rules' USING ERRCODE = '42501';
    END IF;
    IF NOT coalesce(public.br_shares_unit(card.dispatcher_id, 'agent', OLD.to_id, 'agent'), false) THEN
      RAISE EXCEPTION 'the rules approve a transfer only inside the dispatching Agent''s unit' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM agents a WHERE a.tenant_id = OLD.tenant_id AND a.id = OLD.to_id AND a.kind = 'team'
        AND public.br_kb_tier_rank(a.position_tier) >= public.br_kb_tier_rank(public.br_kb_level_tier(card.data_level))
        AND public.br_kb_tier_rank(a.position_tier) >= coalesce((SELECT public.br_kb_tier_rank(public.br_kb_level_tier(w.data_level))
          FROM work_items w WHERE w.tenant_id = card.tenant_id AND w.id = card.work_item_id), 4)) THEN
      RAISE EXCEPTION 'the rules approve a transfer only to an Agent that holds the level' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_rule_approval_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_transfer_requests_guard_rules BEFORE UPDATE ON dispatch_transfer_requests
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_rule_approval_guard();

CREATE FUNCTION br_dispatch_card_origin_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    me text := public.br_user();
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF NEW.dispatcher_kind = 'agent' THEN
      IF me IS NULL OR NOT (EXISTS (SELECT FROM agents a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.dispatcher_id
            AND a.owner_id = me)
          OR (NEW.parent_task_id IS NOT NULL AND EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = NEW.tenant_id
            AND t.id = NEW.parent_task_id AND t.agent_id = NEW.dispatcher_id AND t.origin_user_id = me
            AND t.status IN ('queued', 'waiting_bridge', 'running', 'awaiting_approval', 'awaiting_decision')))) THEN
        RAISE EXCEPTION 'an Agent dispatches only for its owner or inside an open task of it you asked' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF NEW.parent_task_id IS NOT NULL AND NOT EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = NEW.tenant_id
        AND t.id = NEW.parent_task_id AND t.origin_user_id = NEW.origin_user_id) THEN
      RAISE EXCEPTION 'a dispatch card hangs only under a task of its own asker' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_card_origin_guard() FROM PUBLIC;
CREATE TRIGGER dispatch_cards_guard_origin BEFORE INSERT ON dispatch_cards
  FOR EACH ROW EXECUTE FUNCTION br_dispatch_card_origin_guard();
