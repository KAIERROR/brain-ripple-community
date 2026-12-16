
CREATE FUNCTION br_dispatch_overdue(p_limit integer)
    RETURNS TABLE (card_id text, recipient_id text, kind text, occurrence text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NOT NULL THEN
      RAISE EXCEPTION 'br_dispatch_overdue runs without a person' USING ERRCODE = '42501';
    END IF;
    IF br_tenant() IS NULL THEN
      RAISE EXCEPTION 'br_dispatch_overdue needs a company' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      WITH due AS (
        SELECT c.tenant_id, c.id, c.work_item_id, c.data_level, c.due_at, c.dispatcher_kind, c.dispatcher_id,
            c.assignee_kind, c.assignee_id, c.origin_user_id, c.handler_ids,
            to_char(c.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS due_iso
          FROM dispatch_cards c
          WHERE c.tenant_id = br_tenant() AND c.due_at <= now()
            AND c.status IN ('pending', 'in_progress', 'transfer_pending')
      ), routes AS (
        -- The person above the card: its dispatcher when a person (a party as dispatcher), else the asker (a party as
        -- origin_user_id).
        SELECT d.tenant_id, d.id, d.work_item_id, d.data_level, d.due_at, d.due_iso,
            CASE WHEN d.dispatcher_kind = 'user' THEN d.dispatcher_id ELSE d.origin_user_id END AS recipient,
            CASE WHEN d.dispatcher_kind = 'user' THEN 'dispatch.overdue' ELSE 'dispatch.overdue_origin' END AS route_kind
          FROM due d
        UNION
        -- The executor, when a person who holds the card (a party as a handler; none of these statuses is needs_confirm).
        SELECT d.tenant_id, d.id, d.work_item_id, d.data_level, d.due_at, d.due_iso, d.assignee_id, 'dispatch.overdue'
          FROM due d
          WHERE d.assignee_kind = 'user' AND ('user:' || d.assignee_id) = ANY (d.handler_ids)
      )
      SELECT r.id, r.recipient, r.route_kind, r.due_iso FROM routes r
        WHERE EXISTS (SELECT FROM "member" m WHERE m."organizationId" = r.tenant_id AND m."userId" = r.recipient)
          AND br_dispatch_tier_reads(r.tenant_id, r.recipient, r.data_level, r.work_item_id)
          AND NOT EXISTS (SELECT FROM notifications n WHERE n.tenant_id = r.tenant_id AND n.recipient_id = r.recipient
            AND n.kind = r.route_kind AND n.object_id = r.id AND n.occurrence = r.due_iso)
        ORDER BY r.due_at, r.id, r.route_kind, r.recipient
        LIMIT least(greatest(coalesce(p_limit, 1), 1), 200);
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_overdue(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_overdue(integer) TO brain_ripple_app;

CREATE FUNCTION br_dispatch_auto_accepted_people(p_card text) RETURNS SETOF text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NOT NULL THEN
      RAISE EXCEPTION 'br_dispatch_auto_accepted_people runs without a person' USING ERRCODE = '42501';
    END IF;
    IF br_tenant() IS NULL THEN
      RAISE EXCEPTION 'br_dispatch_auto_accepted_people needs a company' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT p.id FROM dispatch_cards c
        CROSS JOIN LATERAL (
          SELECT c.assignee_id WHERE c.assignee_kind = 'user'
          UNION
          SELECT CASE WHEN c.dispatcher_kind = 'user' THEN c.dispatcher_id ELSE c.origin_user_id END
        ) AS p (id)
        WHERE c.tenant_id = br_tenant() AND c.id = p_card AND c.status = 'done' AND c.accepted_by_kind = 'auto'
          AND EXISTS (SELECT FROM "member" m WHERE m."organizationId" = c.tenant_id AND m."userId" = p.id)
          AND br_dispatch_party_of(c.tenant_id, c.id, p.id)
        ORDER BY p.id;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_auto_accepted_people(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_auto_accepted_people(text) TO brain_ripple_app;

-- br_notify_system (108) again, word for word, with one more kind: dispatch.auto_accepted, about a card in this company
-- that the job accepted (done, accepted by auto). Its grants stay as 108 set them.
CREATE OR REPLACE FUNCTION br_notify_system(p_recipient text, p_kind text, p_category text, p_delivery text, p_object_type text,
    p_object_id text, p_occurrence text, p_staff_message_id text DEFAULT NULL) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_id text;
  BEGIN
    IF br_user() IS NOT NULL THEN
      RAISE EXCEPTION 'br_notify_system runs without a person' USING ERRCODE = '42501';
    END IF;
    IF br_tenant() IS NULL THEN
      RAISE EXCEPTION 'br_notify_system needs a company' USING ERRCODE = '42501';
    END IF;
    IF p_kind IS NULL OR p_kind NOT IN ('dispatch.overdue', 'dispatch.overdue_origin', 'dispatch.auto_accepted') THEN
      RAISE EXCEPTION 'br_notify_system sends overdue reminders and automatic acceptances only' USING ERRCODE = '42501';
    END IF;
    IF p_object_type IS DISTINCT FROM 'dispatch_card' THEN
      RAISE EXCEPTION 'The system notifies about a dispatch card only' USING ERRCODE = '42501';
    END IF;
    IF p_kind = 'dispatch.auto_accepted' AND NOT EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = br_tenant()
        AND c.id = p_object_id AND c.status = 'done' AND c.accepted_by_kind = 'auto') THEN
      RAISE EXCEPTION 'The card was not accepted automatically' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = br_tenant() AND m."userId" = p_recipient) THEN
      RETURN NULL;
    END IF;
    IF NOT br_dispatch_party_of(br_tenant(), p_object_id, p_recipient) THEN
      RAISE EXCEPTION 'The recipient is not a party of the card' USING ERRCODE = '42501';
    END IF;
    IF p_staff_message_id IS NOT NULL AND EXISTS (SELECT FROM staff_messages s
        WHERE s.tenant_id = br_tenant() AND s.id = p_staff_message_id) THEN
      RAISE EXCEPTION 'The staff message must be new' USING ERRCODE = '42501';
    END IF;
    INSERT INTO notifications (id, tenant_id, recipient_id, kind, category, delivery, object_type, object_id, occurrence,
        staff_message_id)
      VALUES ('ntf_' || gen_random_uuid(), br_tenant(), p_recipient, p_kind, p_category, p_delivery, p_object_type,
        p_object_id, coalesce(p_occurrence, ''), p_staff_message_id)
      ON CONFLICT (tenant_id, recipient_id, kind, object_id, occurrence) DO NOTHING
      RETURNING id INTO v_id;
    RETURN v_id;
  END $$;

ALTER TABLE staff_messages ADD COLUMN digest jsonb;
ALTER TABLE staff_messages ADD CONSTRAINT staff_messages_digest
  CHECK (digest IS NULL OR (role = 'staff' AND jsonb_typeof(digest) = 'object'));
