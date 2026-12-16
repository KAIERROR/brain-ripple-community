
-- ---- Tables ----
CREATE TABLE notifications (
  id text NOT NULL CHECK (id ~ '^ntf_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  recipient_id text NOT NULL CHECK (length(recipient_id) BETWEEN 1 AND 128),
  kind text NOT NULL CHECK (kind IN ('dispatch.created', 'dispatch.returned', 'dispatch.return_asked_origin',
    'dispatch.transfer_requested', 'dispatch.transfer_asked_origin', 'dispatch.transfer_decided', 'dispatch.transfer_approved',
    'dispatch.submitted', 'dispatch.redo', 'dispatch.redo_twice', 'dispatch.done', 'dispatch.auto_accepted', 'dispatch.stopped',
    'dispatch.overdue', 'dispatch.overdue_origin', 'dispatch.cap_streak', 'task.stuck_twice', 'task.taken_over',
    'mention.other_conversation')),
  category text NOT NULL CHECK (category IN ('done', 'needs_person', 'stuck_twice', 'info')),
  delivery text NOT NULL CHECK (delivery IN ('now', 'digest')),
  object_type text NOT NULL CHECK (object_type IN ('dispatch_card', 'task', 'approval', 'decision', 'level_raise', 'message')),
  object_id text NOT NULL CHECK (length(object_id) BETWEEN 1 AND 128),
  occurrence text NOT NULL DEFAULT '' CHECK (length(occurrence) <= 200),
  -- The 幕僚 message a 'now' notification wrote (owner = recipient), in the same transaction.
  staff_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Set by the digest job only (br_mark_digested).
  digested_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT notifications_once UNIQUE (tenant_id, recipient_id, kind, object_id, occurrence),
  -- For staff_messages' FK: a message points only at its own owner's notification.
  CONSTRAINT notifications_recipient_key UNIQUE (tenant_id, id, recipient_id),
  -- §3.1: info is never sent at once.
  CONSTRAINT notifications_now_not_info CHECK (delivery <> 'now' OR category <> 'info'),
  CONSTRAINT notifications_now_has_message CHECK ((delivery = 'now') = (staff_message_id IS NOT NULL)),
  CONSTRAINT notifications_digest_only CHECK (digested_at IS NULL OR delivery = 'digest'),
  CONSTRAINT notifications_kind_object CHECK (CASE split_part(kind, '.', 1)
    WHEN 'dispatch' THEN object_type = 'dispatch_card'
    WHEN 'task' THEN object_type = 'task'
    WHEN 'mention' THEN object_type = 'message'
    ELSE false END),
  CONSTRAINT notifications_staff_message FOREIGN KEY (tenant_id, staff_message_id) REFERENCES staff_messages (tenant_id, id)
    DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX notifications_recipient ON notifications (tenant_id, recipient_id, created_at, id);
CREATE INDEX notifications_digest_due ON notifications (tenant_id, created_at) WHERE delivery = 'digest' AND digested_at IS NULL;

ALTER TABLE staff_messages ADD COLUMN notification_id text;
ALTER TABLE staff_messages ADD CONSTRAINT staff_messages_notification FOREIGN KEY (tenant_id, notification_id, owner_id)
  REFERENCES notifications (tenant_id, id, recipient_id);

-- §3.3 (Q1): how many times a task entered each counted wait. Only br_task_wait_enter writes it.
CREATE TABLE task_wait_entries (
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting_bridge', 'waiting_quota')),
  entered smallint NOT NULL CHECK (entered BETWEEN 1 AND 32000),
  PRIMARY KEY (tenant_id, task_id, status),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id)
);

-- 04b's overdue job: open cards by due date.
CREATE INDEX dispatch_cards_open_due ON dispatch_cards (tenant_id, due_at)
  WHERE status IN ('pending', 'in_progress', 'transfer_pending');

CREATE FUNCTION br_dispatch_party_of(p_tenant text, p_card text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_user IS NOT NULL AND EXISTS (SELECT FROM dispatch_cards c
          WHERE c.tenant_id = p_tenant AND c.id = p_card
          AND br_dispatch_tier_reads(c.tenant_id, p_user, c.data_level, c.work_item_id) AND (
            c.origin_user_id = p_user
            OR (c.dispatcher_kind = 'user' AND c.dispatcher_id = p_user)
            OR (c.status <> 'needs_confirm' AND ('user:' || p_user) = ANY (c.handler_ids))
            OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = c.tenant_id AND a.owner_id = p_user
                 AND ((c.status <> 'needs_confirm' AND ('agent:' || a.id) = ANY (c.handler_ids))
                   OR (c.status <> 'needs_confirm' AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = a.id))))) $$;
REVOKE ALL ON FUNCTION br_dispatch_party_of(text, text, text) FROM PUBLIC;

CREATE FUNCTION br_notify_party(p_tenant text, p_user text, p_object_type text, p_object_id text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_user IS NOT NULL AND CASE p_object_type
          WHEN 'dispatch_card' THEN br_dispatch_party_of(p_tenant, p_object_id, p_user)
          WHEN 'task' THEN EXISTS (SELECT FROM agent_tasks t
            WHERE t.tenant_id = p_tenant AND t.id = p_object_id AND t.origin_user_id = p_user)
          WHEN 'approval' THEN EXISTS (SELECT FROM approvals c WHERE c.tenant_id = p_tenant AND c.id = p_object_id
            AND (c.origin_user_id = p_user OR EXISTS (SELECT FROM agent_tasks t
              WHERE t.tenant_id = c.tenant_id AND t.id = c.task_id AND t.origin_user_id = p_user)))
          WHEN 'decision' THEN EXISTS (SELECT FROM decision_cards c WHERE c.tenant_id = p_tenant AND c.id = p_object_id
            AND (c.origin_user_id = p_user OR EXISTS (SELECT FROM agent_tasks t
              WHERE t.tenant_id = c.tenant_id AND t.id = c.task_id AND t.origin_user_id = p_user)))
          WHEN 'level_raise' THEN EXISTS (SELECT FROM level_raises c WHERE c.tenant_id = p_tenant AND c.id = p_object_id
            AND (c.origin_user_id = p_user OR EXISTS (SELECT FROM agent_tasks t
              WHERE t.tenant_id = c.tenant_id AND t.id = c.task_id AND t.origin_user_id = p_user)))
          ELSE false END $$;
REVOKE ALL ON FUNCTION br_notify_party(text, text, text, text) FROM PUBLIC;

-- ---- Writers (definers) ----
-- A person's event notifies a party (§6): the caller and the recipient are both parties of the object, in the session's
-- company. A recipient who left the workspace gets nothing and nothing fails (test 9). The same notification twice
-- (same recipient, kind, object, occurrence) is written once: null the second time. p_staff_message_id is the id of the
-- 幕僚 message the caller writes next for a 'now' notification (null for a digest one); it must not exist yet, and the
-- deferred FK makes sure it exists at commit.
CREATE FUNCTION br_notify(p_recipient text, p_kind text, p_category text, p_delivery text, p_object_type text,
    p_object_id text, p_occurrence text, p_staff_message_id text DEFAULT NULL) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_id text;
  BEGIN
    IF br_tenant() IS NULL OR br_user() IS NULL THEN
      RAISE EXCEPTION 'br_notify needs a person in a company' USING ERRCODE = '42501';
    END IF;
    IF p_kind IS NULL OR p_kind NOT IN ('dispatch.created', 'dispatch.returned', 'dispatch.return_asked_origin',
        'dispatch.transfer_requested', 'dispatch.transfer_asked_origin', 'dispatch.transfer_decided',
        'dispatch.transfer_approved', 'dispatch.submitted', 'dispatch.redo', 'dispatch.redo_twice', 'dispatch.done',
        'dispatch.stopped', 'task.stuck_twice', 'task.taken_over', 'mention.other_conversation') THEN
      RAISE EXCEPTION 'A person does not send this kind of notification' USING ERRCODE = '42501';
    END IF;
    IF NOT br_notify_party(br_tenant(), br_user(), p_object_type, p_object_id) THEN
      RAISE EXCEPTION 'Only a party of the object notifies about it' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = br_tenant() AND m."userId" = p_recipient) THEN
      RETURN NULL;
    END IF;
    IF NOT br_notify_party(br_tenant(), p_recipient, p_object_type, p_object_id) THEN
      RAISE EXCEPTION 'The recipient is not a party of the object' USING ERRCODE = '42501';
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
REVOKE ALL ON FUNCTION br_notify(text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_notify(text, text, text, text, text, text, text, text) TO brain_ripple_app;

CREATE FUNCTION br_notify_system(p_recipient text, p_kind text, p_category text, p_delivery text, p_object_type text,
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
    IF p_kind IS NULL OR p_kind NOT IN ('dispatch.overdue', 'dispatch.overdue_origin') THEN
      RAISE EXCEPTION 'br_notify_system sends overdue reminders only' USING ERRCODE = '42501';
    END IF;
    IF p_object_type IS DISTINCT FROM 'dispatch_card' THEN
      RAISE EXCEPTION 'An overdue reminder is about a dispatch card' USING ERRCODE = '42501';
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
REVOKE ALL ON FUNCTION br_notify_system(text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_notify_system(text, text, text, text, text, text, text, text) TO brain_ripple_app;

CREATE FUNCTION br_notification_due(p_before timestamptz, p_limit integer)
    RETURNS TABLE (id text, recipient_id text, kind text, object_type text, object_id text, created_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_user() IS NOT NULL THEN
      RAISE EXCEPTION 'br_notification_due runs without a person' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT n.id, n.recipient_id, n.kind, n.object_type, n.object_id, n.created_at FROM notifications n
      WHERE n.tenant_id = br_tenant() AND n.delivery = 'digest' AND n.digested_at IS NULL AND n.created_at < p_before
      ORDER BY n.recipient_id, n.created_at, n.id
      LIMIT least(greatest(coalesce(p_limit, 0), 0), 1000)
      FOR UPDATE OF n SKIP LOCKED;
  END $$;
REVOKE ALL ON FUNCTION br_notification_due(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_notification_due(timestamptz, integer) TO brain_ripple_app;

CREATE FUNCTION br_mark_digested(p_ids text[]) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_count integer;
  BEGIN
    IF br_user() IS NOT NULL THEN
      RAISE EXCEPTION 'br_mark_digested runs without a person' USING ERRCODE = '42501';
    END IF;
    UPDATE notifications n SET digested_at = now()
      WHERE n.tenant_id = br_tenant() AND n.id = ANY (p_ids) AND n.delivery = 'digest' AND n.digested_at IS NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  END $$;
REVOKE ALL ON FUNCTION br_mark_digested(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_mark_digested(text[]) TO brain_ripple_app;

-- §3.3: the task just entered a counted wait (its row already has that status); returns how many times it has now.
-- Only the asker, in the session's company.
CREATE FUNCTION br_task_wait_enter(p_task text, p_status text) RETURNS smallint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE v_entered smallint;
  BEGIN
    IF p_status IS NULL OR p_status NOT IN ('waiting_bridge', 'waiting_quota') THEN
      RAISE EXCEPTION 'Only waiting_bridge and waiting_quota are counted' USING ERRCODE = '22023';
    END IF;
    IF br_tenant() IS NULL OR br_user() IS NULL OR NOT EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = br_tenant()
        AND t.id = p_task AND t.origin_user_id = br_user() AND t.status = p_status) THEN
      RAISE EXCEPTION 'Only the asker counts a wait their task is in' USING ERRCODE = '42501';
    END IF;
    INSERT INTO task_wait_entries AS w (tenant_id, task_id, status, entered) VALUES (br_tenant(), p_task, p_status, 1)
      ON CONFLICT (tenant_id, task_id, status) DO UPDATE SET entered = least(w.entered + 1, 32000)
      RETURNING w.entered INTO v_entered;
    RETURN v_entered;
  END $$;
REVOKE ALL ON FUNCTION br_task_wait_enter(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_task_wait_enter(text, text) TO brain_ripple_app;

-- ---- Row security and grants: the app reads its own, writes only through the definers ----
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
ALTER TABLE task_wait_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_wait_entries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON notifications, task_wait_entries FROM PUBLIC;
GRANT SELECT ON notifications, task_wait_entries TO brain_ripple_app;

CREATE POLICY notification_own ON notifications FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND recipient_id = br_user());
-- As agent_tasks (task_read): the asker only.
CREATE POLICY task_wait_entry_asker ON task_wait_entries FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM agent_tasks t
    WHERE t.tenant_id = task_wait_entries.tenant_id AND t.id = task_wait_entries.task_id AND t.origin_user_id = br_user()));
