-- the web route checks the session, records the audit entry and notifies on a committed change.
-- The app role still has no direct UPDATE privilege on these columns (119).
CREATE FUNCTION br_set_channel_agent_auto_speak(p_channel text, p_enabled boolean) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_actor text := br_user();
  v_enabled boolean;
BEGIN
  IF p_enabled IS NULL OR v_actor IS NULL OR br_channel_role(v_tenant, p_channel) IS DISTINCT FROM 'owner' THEN
    RETURN 'forbidden';
  END IF;
  SELECT c.agent_auto_speak INTO v_enabled FROM channels c
    WHERE c.tenant_id = v_tenant AND c.id = p_channel
    FOR NO KEY UPDATE;
  IF NOT FOUND OR br_channel_role(v_tenant, p_channel) IS DISTINCT FROM 'owner' THEN
    RETURN 'forbidden';
  END IF;
  -- Check after locking the row shared with the guest-join trigger.
  IF p_enabled AND br_channel_has_guest(p_channel) IS DISTINCT FROM false THEN
    RETURN 'guest_present';
  END IF;
  IF v_enabled = p_enabled THEN
    RETURN 'unchanged';
  END IF;
  UPDATE channels SET agent_auto_speak = p_enabled, agent_auto_speak_by = v_actor,
    agent_auto_speak_at = now(), updated_at = now()
    WHERE tenant_id = v_tenant AND id = p_channel;
  RETURN 'changed';
END $$;

REVOKE ALL ON FUNCTION br_set_channel_agent_auto_speak(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_set_channel_agent_auto_speak(text, boolean) TO brain_ripple_app;

-- Serialize a guest joining and the owner enabling. A missing tier is treated as guest as in 119.
CREATE FUNCTION br_disable_auto_speak_on_guest_join() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_actor text := br_user();
BEGIN
  IF EXISTS (SELECT FROM member_tiers t
    WHERE t.tenant_id = NEW.tenant_id AND t.user_id = NEW.user_id AND t.tier <> 'guest') THEN
    RETURN NEW;
  END IF;
  -- Take the same lock even if the switch currently appears off; an enable can be in flight.
  PERFORM FROM channels WHERE tenant_id = NEW.tenant_id AND id = NEW.channel_id FOR NO KEY UPDATE;
  UPDATE channels SET agent_auto_speak = false, agent_auto_speak_by = v_actor,
    agent_auto_speak_at = CASE WHEN v_actor IS NOT NULL THEN now() END, updated_at = now()
    WHERE tenant_id = NEW.tenant_id AND id = NEW.channel_id AND agent_auto_speak;
  IF FOUND THEN
    PERFORM pg_notify('br_realtime', json_build_object('tenant_id', NEW.tenant_id, 'scope', 'channel',
      'conversation_id', NEW.channel_id, 'kind', 'channel.agent_auto_speak_changed')::text);
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION br_disable_auto_speak_on_guest_join() FROM PUBLIC;
CREATE TRIGGER channel_members_disable_auto_speak_on_guest
  AFTER INSERT ON channel_members FOR EACH ROW EXECUTE FUNCTION br_disable_auto_speak_on_guest_join();

-- W-7: count each distinct, validated person the Agent would notify. The caller keeps this in the same
-- transaction (or savepoint) as the message and the other limits. A rejected write consumes no quota.
ALTER TABLE agent_usage_counters DROP CONSTRAINT agent_usage_counters_subject_kind_check;
ALTER TABLE agent_usage_counters ADD CONSTRAINT agent_usage_counters_subject_kind_check
  CHECK (subject_kind IN ('agent', 'owner', 'asker_pair', 'agent_mention'));

CREATE FUNCTION br_count_agent_mentions(p_task text, p_mentions integer) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_asker text := br_user();
  v_agent text;
  v_owner text;
  v_count integer;
  r record;
BEGIN
  SELECT k.agent_id, a.owner_id INTO v_agent, v_owner
    FROM agent_tasks k JOIN agents a ON a.tenant_id = k.tenant_id AND a.id = k.agent_id
    WHERE k.tenant_id = v_tenant AND k.id = p_task AND k.origin_user_id = v_asker AND k.status = 'running'
    FOR UPDATE OF k;
  IF v_agent IS NULL THEN
    RAISE EXCEPTION 'not your running task' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_mentions IS NULL OR p_mentions < 0 THEN
    RAISE EXCEPTION 'invalid personal mention count' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_mentions = 0 THEN RETURN; END IF;

  FOR r IN SELECT * FROM (VALUES
      ('day', date_trunc('day', now() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei', 10),
      ('hour', date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 3)
    ) AS w(kind, start_at, cap) ORDER BY kind
  LOOP
    INSERT INTO agent_usage_counters AS c (tenant_id, subject_kind, subject_id, window_start, window_kind, owner_id, count)
      VALUES (v_tenant, 'agent_mention', v_agent, r.start_at, r.kind, v_owner, p_mentions)
      ON CONFLICT (tenant_id, subject_kind, subject_id, window_start, window_kind)
      DO UPDATE SET count = c.count + EXCLUDED.count
      RETURNING c.count INTO v_count;
    IF v_count > r.cap THEN
      RAISE EXCEPTION 'agent personal mention limit reached'
        USING ERRCODE = 'program_limit_exceeded',
          DETAIL = CASE r.kind WHEN 'day' THEN 'daily_limit' ELSE 'hourly_limit' END;
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION br_count_agent_mentions(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_count_agent_mentions(text, integer) TO brain_ripple_app;

-- The existing personal inbox holds the held draft separately from the message and card description. Its column
-- has the normal table SELECT/INSERT grants. UPDATE stays limited to the decision's status and answer fields.
ALTER TABLE decision_cards ADD COLUMN speech_draft text
  CHECK (speech_draft IS NULL OR char_length(speech_draft) BETWEEN 1 AND 4000);

-- The main card policy already checks company and asker. A speech draft additionally belongs to the speaking Agent's owner.
CREATE POLICY decision_card_speech_owner ON decision_cards AS RESTRICTIVE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (speech_draft IS NULL OR EXISTS (SELECT FROM agents a
    WHERE a.tenant_id = decision_cards.tenant_id AND a.id = decision_cards.agent_id AND a.owner_id = br_user())))
  WITH CHECK (tenant_id = br_tenant() AND (speech_draft IS NULL OR EXISTS (SELECT FROM agent_tasks k
    JOIN agents a ON a.tenant_id = k.tenant_id AND a.id = k.agent_id
    WHERE k.tenant_id = decision_cards.tenant_id AND k.id = decision_cards.task_id
      AND k.origin_user_id = br_user() AND k.agent_id = decision_cards.agent_id AND a.owner_id = br_user())));

