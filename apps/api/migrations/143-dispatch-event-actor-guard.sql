
CREATE FUNCTION br_xact_wrote(row_xmin xid) RETURNS boolean
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(pg_xact_status((cur + ((row_xmin::text::bigint - (cur & 4294967295) + 2147483648) & 4294967295)
        - 2147483648)::text::xid8) = 'in progress', false)
    FROM (SELECT pg_current_xact_id()::text::bigint AS cur) AS now_
  $$;

CREATE OR REPLACE FUNCTION br_dispatch_event_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF public.br_user() IS NULL OR (NEW.actor_kind = 'user' AND NEW.actor_id <> public.br_user()) THEN
      RAISE EXCEPTION 'a person records dispatch events only as themselves' USING ERRCODE = '42501';
    END IF;
    IF NEW.actor_kind = 'agent' AND NOT (
        -- (1) your own Agent, on a card it dispatched or handled
        (EXISTS (SELECT FROM agents a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.actor_id
            AND a.owner_id = public.br_user())
          AND EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.card_id
            AND (('agent:' || NEW.actor_id) = ANY (c.handler_ids)
              OR (c.dispatcher_kind = 'agent' AND c.dispatcher_id = NEW.actor_id))))
        -- (2) the dispatching Agent, for the rule approval of a transfer of this card made in this transaction
        OR (NEW.type = 'transfer_approved' AND EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = NEW.tenant_id
            AND c.id = NEW.card_id AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = NEW.actor_id
            AND EXISTS (SELECT FROM dispatch_transfer_requests r WHERE r.tenant_id = c.tenant_id AND r.card_id = c.id
              AND r.status = 'approved' AND r.decided_by_kind = 'agent_rule' AND public.br_xact_wrote(r.xmin))))
        OR EXISTS (SELECT FROM dispatch_cards c
            WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.card_id AND c.origin_user_id = public.br_user()
              AND CASE NEW.type
                WHEN 'redo' THEN c.status = 'submitted' AND c.reviewer_kind = 'agent' AND c.reviewer_id = NEW.actor_id
                WHEN 'reviewed' THEN c.status = 'done' AND c.accepted_by_kind = 'agent' AND c.accepted_by_id = NEW.actor_id
                  AND c.accepted_at >= now()
                WHEN 'review_asked_origin' THEN c.status = 'submitted' AND c.dispatcher_kind = 'agent'
                  AND c.dispatcher_id = NEW.actor_id AND c.reviewer_kind = 'user' AND c.reviewer_id = c.origin_user_id
                  AND c.review_asked_origin_at >= now()
                ELSE false
              END)
        -- (4) the dispatching Agent, during the running task of the asker that dispatched the card
        OR (NEW.type IN ('created', 'needs_confirm', 'redispatched') AND EXISTS (SELECT FROM dispatch_cards c
            JOIN agent_tasks t ON t.tenant_id = c.tenant_id AND t.id = c.parent_task_id
            WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.card_id
              AND c.origin_user_id = public.br_user() AND t.origin_user_id = public.br_user()
              AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = NEW.actor_id AND t.agent_id = NEW.actor_id
              AND t.status = 'running'))) THEN
      RAISE EXCEPTION 'an Agent records events only as its owner on cards it dispatched or handled, for a rule approval, for its review by the asker, or during its dispatching task'
        USING ERRCODE = '42501';
    END IF;
    NEW.occurred_at := clock_timestamp();
    RETURN NEW;
  END $$;
