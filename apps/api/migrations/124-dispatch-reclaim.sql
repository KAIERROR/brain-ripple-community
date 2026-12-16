
-- ---- (1) ----
CREATE FUNCTION br_dispatch_reclaimable(p_tenant text, p_card text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT coalesce(p_tenant = br_tenant() AND br_user() IS NOT NULL AND EXISTS (SELECT FROM dispatch_cards c
          WHERE c.tenant_id = p_tenant AND c.id = p_card
          AND c.origin_user_id = br_user()
          AND c.status IN ('pending', 'in_progress', 'transfer_pending')
          AND br_dispatch_tier_reads(c.tenant_id, br_user(), c.data_level, c.work_item_id)
          AND NOT coalesce(CASE c.assignee_kind
            WHEN 'user' THEN br_dispatch_tier_reads(c.tenant_id, c.assignee_id, c.data_level, c.work_item_id)
            ELSE (SELECT CASE WHEN a.kind = 'team' THEN
                  br_kb_tier_rank(a.position_tier) >= br_kb_tier_rank(br_kb_level_tier(c.data_level))
                  AND br_kb_tier_rank(a.position_tier) >= coalesce((SELECT br_kb_tier_rank(br_kb_level_tier(w.data_level))
                    FROM work_items w WHERE w.tenant_id = c.tenant_id AND w.id = c.work_item_id), 4)
                ELSE br_dispatch_tier_reads(c.tenant_id, a.owner_id, c.data_level, c.work_item_id) END
              FROM agents a WHERE a.tenant_id = c.tenant_id AND a.id = c.assignee_id) END, false)), false) $$;
REVOKE ALL ON FUNCTION br_dispatch_reclaimable(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_reclaimable(text, text) TO brain_ripple_app;

-- ---- (2) ----
CREATE FUNCTION br_dispatch_reclaim_withdraw(p_tenant text, p_card text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM FROM public.dispatch_cards c WHERE (c.tenant_id, c.id) = (p_tenant, p_card) AND c.tenant_id = public.br_tenant()
      AND c.origin_user_id = public.br_user() FOR UPDATE;
    IF NOT public.br_dispatch_reclaimable(p_tenant, p_card) OR NOT EXISTS (SELECT FROM public.dispatch_cards c
        WHERE (c.tenant_id, c.id) = (p_tenant, p_card) AND c.status = 'transfer_pending') THEN
      RETURN false;
    END IF;
    UPDATE public.dispatch_transfer_requests
      SET status = 'withdrawn', decided_at = clock_timestamp(), decided_by_kind = NULL, decided_by_id = NULL
      WHERE (tenant_id, card_id) = (p_tenant, p_card) AND status = 'pending';
    RETURN FOUND;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_reclaim_withdraw(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_reclaim_withdraw(text, text) TO brain_ripple_app;

-- ---- (3) ----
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
