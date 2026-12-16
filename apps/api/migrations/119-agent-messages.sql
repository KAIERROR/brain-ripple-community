
-- ---- messages -------------------------------------------------------------------------------------------------------
ALTER TABLE messages DROP CONSTRAINT messages_kind_check;
ALTER TABLE messages
  ADD CONSTRAINT messages_kind_check CHECK (kind IN ('user', 'agent_summary', 'agent_message')),
  ADD COLUMN agent_id text,
  ADD COLUMN agent_owner_id text,
  ADD COLUMN task_id text,
  ADD COLUMN expects_reply boolean,
  ADD COLUMN reply_to text,
  ADD COLUMN depth smallint,
  ADD COLUMN ask_group_id text,
  ADD COLUMN work_item_id text,
  ADD CONSTRAINT messages_agent_fkey FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  ADD CONSTRAINT messages_task_fkey FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id),
  ADD CONSTRAINT messages_reply_to_fkey FOREIGN KEY (tenant_id, reply_to) REFERENCES messages (tenant_id, id),
  ADD CONSTRAINT messages_work_item_fkey FOREIGN KEY (tenant_id, work_item_id) REFERENCES work_items (tenant_id, id),
  -- An Agent message has its Agent, owner, task, reply flag and depth; a first message (no reply_to) is depth 1 and a
  -- reply is not. A person's message and a 幕僚 summary have none of the new columns.
  ADD CONSTRAINT messages_agent_message_fields CHECK (CASE WHEN kind = 'agent_message' THEN
      agent_id IS NOT NULL AND agent_owner_id IS NOT NULL AND task_id IS NOT NULL AND expects_reply IS NOT NULL
      AND depth IS NOT NULL AND (depth = 1) = (reply_to IS NULL)
    ELSE agent_id IS NULL AND agent_owner_id IS NULL AND task_id IS NULL AND expects_reply IS NULL AND reply_to IS NULL
      AND depth IS NULL AND ask_group_id IS NULL AND work_item_id IS NULL END),
  -- 3 round trips at most (a2aMaxDepth); the last level asks for nothing (W-2).
  ADD CONSTRAINT messages_agent_depth CHECK (depth BETWEEN 1 AND 3),
  ADD CONSTRAINT messages_agent_last_depth_closed CHECK (depth IS DISTINCT FROM 3 OR expects_reply IS FALSE);
-- W-2: one reply per Agent to one message (another Agent of the same owner may still answer).
CREATE UNIQUE INDEX messages_agent_one_reply ON messages (tenant_id, reply_to, agent_id) WHERE reply_to IS NOT NULL;
-- Counting and lookups (§2.1).
CREATE INDEX messages_agent_created ON messages (tenant_id, agent_id, created_at) WHERE agent_id IS NOT NULL;
CREATE INDEX messages_agent_owner_created ON messages (tenant_id, agent_owner_id, created_at)
  WHERE agent_owner_id IS NOT NULL;
CREATE INDEX messages_reply_to ON messages (tenant_id, reply_to) WHERE reply_to IS NOT NULL;

-- The second guard behind the function: the owner is the Agent's (stamped), and a reply answers an open Agent
-- message in the same channel, one level deeper. Plain (not a definer): only the migration owner's definers insert
-- Agent messages, and the API role cannot (policy message_post_not_agent).
CREATE FUNCTION br_agent_message_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_parent record;
BEGIN
  NEW.agent_owner_id := (SELECT a.owner_id FROM agents a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.agent_id);
  IF NEW.reply_to IS NOT NULL THEN
    SELECT m.channel_id, m.kind, m.expects_reply, m.depth, m.deleted_at INTO v_parent
      FROM messages m WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.reply_to;
    IF NOT FOUND OR v_parent.kind <> 'agent_message' OR v_parent.channel_id <> NEW.channel_id THEN
      RAISE EXCEPTION 'reply_elsewhere: a reply answers an Agent message in the same channel'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_parent.expects_reply IS NOT TRUE OR v_parent.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'reply_closed: the message asks for no reply' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.depth IS DISTINCT FROM v_parent.depth + 1 THEN
      RAISE EXCEPTION 'reply_depth: a reply is one level below the message it answers' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_agent_message_guard BEFORE INSERT ON messages
  FOR EACH ROW WHEN (NEW.kind = 'agent_message') EXECUTE FUNCTION br_agent_message_guard();

-- The API role posts people's messages only (message_post, 004); an Agent message goes through the definer.
CREATE POLICY message_post_not_agent ON messages AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND kind <> 'agent_message');

-- ---- agent_ask_groups: one question to several Agents, merged for the asker (§2.3) ---------------------------------
CREATE TABLE agent_ask_groups (
  id text NOT NULL CHECK (id ~ '^agg_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  message_id text NOT NULL,
  asker_task_id text NOT NULL,
  expected smallint NOT NULL CHECK (expected BETWEEN 1 AND 5),
  replied smallint NOT NULL DEFAULT 0,
  deadline_at timestamptz NOT NULL,
  merged_task_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, message_id),
  CONSTRAINT agent_ask_groups_replied CHECK (replied BETWEEN 0 AND expected),
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages (tenant_id, id),
  FOREIGN KEY (tenant_id, asker_task_id) REFERENCES agent_tasks (tenant_id, id),
  FOREIGN KEY (tenant_id, merged_task_id) REFERENCES agent_tasks (tenant_id, id)
);
-- The group's message is inserted in the same transaction, after or before it.
ALTER TABLE messages ADD CONSTRAINT messages_ask_group_fkey FOREIGN KEY (tenant_id, ask_group_id)
  REFERENCES agent_ask_groups (tenant_id, id) DEFERRABLE INITIALLY DEFERRED;

-- Once merged, the asker's merged run is the one; it is never pointed elsewhere.
CREATE FUNCTION br_agent_ask_group_merged_once() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF OLD.merged_task_id IS NOT NULL AND NEW.merged_task_id IS DISTINCT FROM OLD.merged_task_id THEN
      RAISE EXCEPTION 'merged_task_id is set once' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_ask_groups_merged_once BEFORE UPDATE ON agent_ask_groups
  FOR EACH ROW EXECUTE FUNCTION br_agent_ask_group_merged_once();

-- ---- agent_message_targets: which Agents one Agent message asks (§2.2) ---------------------------------------------
CREATE TABLE agent_message_targets (
  tenant_id text NOT NULL REFERENCES tenants(id),
  message_id text NOT NULL,
  agent_id text NOT NULL,
  owner_id text NOT NULL,
  reply_task_id text,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'replied', 'refused', 'late', 'timeout')),
  refused_reason text CHECK (refused_reason IN ('not_usable', 'not_accepting', 'agent_paused', 'daily_limit',
    'hourly_limit', 'thread_limit', 'level', 'guest_present', 'auto_speak_off', 'removed', 'stopped')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, message_id, agent_id),
  CONSTRAINT agent_message_targets_refused CHECK ((state = 'refused') = (refused_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  FOREIGN KEY (tenant_id, reply_task_id) REFERENCES agent_tasks (tenant_id, id)
);
CREATE UNIQUE INDEX agent_message_targets_reply_task ON agent_message_targets (tenant_id, reply_task_id)
  WHERE reply_task_id IS NOT NULL;
CREATE INDEX agent_message_targets_owner ON agent_message_targets (tenant_id, owner_id, created_at);

-- At most 5 per message (maxFanOut), counted under a per-message lock so two concurrent inserts cannot both pass;
-- only an Agent message has targets; the owner is the Agent's.
CREATE FUNCTION br_agent_message_targets_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('agent_message_targets'), hashtext(NEW.tenant_id || '/' || NEW.message_id));
    IF NOT EXISTS (SELECT FROM messages m WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.message_id
        AND m.kind = 'agent_message') THEN
      RAISE EXCEPTION 'targets belong to an agent message only' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT count(*) FROM agent_message_targets t WHERE t.tenant_id = NEW.tenant_id
        AND t.message_id = NEW.message_id) >= 5 THEN
      RAISE EXCEPTION 'an agent message asks at most 5 agents' USING ERRCODE = 'program_limit_exceeded';
    END IF;
    NEW.owner_id := (SELECT a.owner_id FROM agents a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.agent_id);
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_message_targets_guard BEFORE INSERT ON agent_message_targets
  FOR EACH ROW EXECUTE FUNCTION br_agent_message_targets_guard();

ALTER TABLE agent_tasks DROP CONSTRAINT agent_tasks_origin_check;
ALTER TABLE agent_tasks
  ADD CONSTRAINT agent_tasks_origin_check CHECK (origin IN ('person', 'schedule', 'a2a', 'staff_plan')),
  ADD COLUMN a2a_asker_id text,
  ADD COLUMN a2a_message_id text,
  ADD COLUMN a2a_data_ceiling text CHECK (a2a_data_ceiling IN ('public', 'internal', 'confidential', 'secret')),
  ADD CONSTRAINT agent_tasks_a2a_message_fkey FOREIGN KEY (tenant_id, a2a_message_id) REFERENCES messages (tenant_id, id),
  ADD CONSTRAINT agent_tasks_a2a_fields CHECK (CASE WHEN origin = 'a2a' THEN
      a2a_asker_id IS NOT NULL AND a2a_message_id IS NOT NULL AND a2a_data_ceiling IS NOT NULL
    ELSE a2a_asker_id IS NULL AND a2a_message_id IS NULL AND a2a_data_ceiling IS NULL END),
  -- SF-3: a reply task never runs above its ceiling (the API may raise data_level, never past this).
  ADD CONSTRAINT agent_tasks_a2a_within_ceiling CHECK (a2a_data_ceiling IS NULL
    OR br_data_level_rank(data_level) <= br_data_level_rank(a2a_data_ceiling));
CREATE INDEX agent_tasks_a2a_message ON agent_tasks (tenant_id, a2a_message_id) WHERE a2a_message_id IS NOT NULL;
-- The API role starts people's tasks (task_create, 008); a reply task is started by its own definer. No UPDATE grant
-- on the a2a columns.
CREATE POLICY task_create_not_a2a ON agent_tasks AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND origin <> 'a2a');

ALTER TABLE task_events DROP CONSTRAINT task_events_type_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_type_check CHECK (type IN ('text', 'step', 'usage', 'action_request',
  'handoff_request', 'engine_changed', 'text_delta', 'level_raise_request', 'decision_request', 'agent_message',
  'takeover_request', 'payment_request',
  'dispatch_request', 'dispatch_accept', 'dispatch_return', 'dispatch_transfer', 'dispatch_submit',
  'dispatch_redispatch', 'dispatch_review', 'dispatch_rollup_note', 'dispatch_update'));

-- ---- settings (§2.5) ------------------------------------------------------------------------------------------------
-- "Allow Agents to speak here": off until a channel owner turns it on through the definer (guests re-checked,
-- audited). No UPDATE grant; a new channel cannot start with it on.
ALTER TABLE channels
  ADD COLUMN agent_auto_speak boolean NOT NULL DEFAULT false,
  ADD COLUMN agent_auto_speak_by text,
  ADD COLUMN agent_auto_speak_at timestamptz,
  ADD CONSTRAINT channels_agent_auto_speak_changed CHECK ((agent_auto_speak_by IS NULL) = (agent_auto_speak_at IS NULL));
CREATE POLICY channel_create_no_auto_speak ON channels AS RESTRICTIVE FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND agent_auto_speak = false AND agent_auto_speak_by IS NULL);

ALTER TABLE agents ADD COLUMN accept_agent_questions boolean NOT NULL DEFAULT true;
GRANT UPDATE (accept_agent_questions) ON agents TO brain_ripple_app;

-- Pauses: an owner pauses their Agents, a channel owner pauses Agents in that channel, core pauses the company.
-- agent_id NULL means every Agent in that scope.
CREATE TABLE agent_auto_pauses (
  id text NOT NULL CHECK (id ~ '^aps_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  scope text NOT NULL CHECK (scope IN ('owner', 'channel', 'tenant')),
  agent_id text,
  owner_id text,
  channel_id text,
  paused_by text NOT NULL,
  paused_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT agent_auto_pauses_scope CHECK (CASE scope
    WHEN 'owner' THEN owner_id IS NOT NULL AND channel_id IS NULL
    WHEN 'channel' THEN channel_id IS NOT NULL AND owner_id IS NULL
    ELSE owner_id IS NULL AND channel_id IS NULL END),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id)
);
CREATE UNIQUE INDEX agent_auto_pauses_once ON agent_auto_pauses (tenant_id, scope, coalesce(agent_id, ''),
  coalesce(owner_id, ''), coalesce(channel_id, ''));

-- Usage counters: one row per subject and window. subject_kind agent (subject_id = the speaking Agent), owner (its
-- owner) or asker_pair (subject_id = asker || '>' || the asked Agents' owner). A company (team) Agent's owner here is
-- the company pool '@company', never its creator. owner_id is whose usage it is (the asker for a pair, '@company' for
-- the pool). window_start: the Asia/Taipei midnight for day, the hour for hour.
CREATE TABLE agent_usage_counters (
  tenant_id text NOT NULL REFERENCES tenants(id),
  subject_kind text NOT NULL CHECK (subject_kind IN ('agent', 'owner', 'asker_pair')),
  subject_id text NOT NULL,
  window_start timestamptz NOT NULL,
  window_kind text NOT NULL CHECK (window_kind IN ('day', 'hour')),
  owner_id text NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (tenant_id, subject_kind, subject_id, window_start, window_kind)
);
CREATE INDEX agent_usage_counters_owner ON agent_usage_counters (tenant_id, owner_id, window_start);

-- The days a person hit a limit (3 days in a row). Written by a definer. The company pool's days are
-- user_id '@company' (company_daily, company_hourly); core reads them and is the one reminded, not the creator.
CREATE TABLE agent_limit_hits (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  day date NOT NULL,
  limit_kind text NOT NULL CHECK (limit_kind IN ('agent_daily', 'owner_daily', 'owner_hourly', 'asker_pair_daily',
    'asker_pair_hourly', 'company_daily', 'company_hourly')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, day)
);

-- ---- row level security ---------------------------------------------------------------------------------------------
ALTER TABLE agent_ask_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_ask_groups FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_message_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_message_targets FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_auto_pauses ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_auto_pauses FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_usage_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_usage_counters FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_limit_hits ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_limit_hits FORCE ROW LEVEL SECURITY;
REVOKE ALL ON agent_ask_groups, agent_message_targets, agent_auto_pauses, agent_usage_counters, agent_limit_hits
  FROM PUBLIC;

-- Targets and groups: read by the asker (the message's author) and by the owner of an asked Agent; written only by
-- definers (WO-55c/d).
GRANT SELECT ON agent_message_targets, agent_ask_groups TO brain_ripple_app;
CREATE POLICY agent_target_read ON agent_message_targets FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (owner_id = br_user() OR EXISTS (SELECT FROM messages m
    WHERE m.tenant_id = agent_message_targets.tenant_id AND m.id = agent_message_targets.message_id
      AND m.author_id = br_user())));
CREATE POLICY agent_ask_group_read ON agent_ask_groups FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (EXISTS (SELECT FROM messages m
      WHERE m.tenant_id = agent_ask_groups.tenant_id AND m.id = agent_ask_groups.message_id AND m.author_id = br_user())
    OR EXISTS (SELECT FROM agent_message_targets t WHERE t.tenant_id = agent_ask_groups.tenant_id
      AND t.message_id = agent_ask_groups.message_id AND t.owner_id = br_user())));

-- Counters and limit hits: each person reads their own, core also the company pool's; written only by definers.
GRANT SELECT ON agent_usage_counters, agent_limit_hits TO brain_ripple_app;
CREATE POLICY agent_usage_read ON agent_usage_counters FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (owner_id = br_user() OR (owner_id = '@company' AND br_is_admin())));
CREATE POLICY agent_limit_hit_read ON agent_limit_hits FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (user_id = br_user() OR (user_id = '@company' AND br_is_admin())));

-- Pauses: written in one's own name, by scope (the owner for their Agents, the channel owner, core for the company);
-- lifted by the same authority; read by who paused, the owner or Agent owner concerned, the channel owner and core.
GRANT SELECT, DELETE ON agent_auto_pauses TO brain_ripple_app;
GRANT INSERT (id, tenant_id, scope, agent_id, owner_id, channel_id, paused_by) ON agent_auto_pauses TO brain_ripple_app;
CREATE POLICY agent_pause_read ON agent_auto_pauses FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (paused_by = br_user() OR owner_id = br_user()
    OR (agent_id IS NOT NULL AND br_owns_agent(tenant_id, agent_id))
    OR (channel_id IS NOT NULL AND br_channel_role(tenant_id, channel_id) = 'owner') OR br_is_admin()));
CREATE POLICY agent_pause_create ON agent_auto_pauses FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND paused_by = br_user() AND (
    (scope = 'owner' AND owner_id = br_user() AND (agent_id IS NULL OR br_owns_agent(tenant_id, agent_id)))
    OR (scope = 'channel' AND br_channel_role(tenant_id, channel_id) = 'owner')
    OR (scope = 'tenant' AND br_is_admin())));
CREATE POLICY agent_pause_lift ON agent_auto_pauses FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND (
    (scope = 'owner' AND owner_id = br_user())
    OR (scope = 'channel' AND br_channel_role(tenant_id, channel_id) = 'owner')
    OR (scope = 'tenant' AND br_is_admin())));

CREATE FUNCTION br_channel_floor(p_channel text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT (ARRAY['public', 'internal', 'confidential', 'secret'])[least(
      br_data_level_rank(c.data_level),
      CASE WHEN c.visibility = 'public' THEN br_data_level_rank('internal') END,
      (SELECT min(br_data_level_rank(coalesce(br_tier_max_level(t.tier), 'public')))
        FROM channel_members m LEFT JOIN member_tiers t ON t.tenant_id = m.tenant_id AND t.user_id = m.user_id
        WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id))]
    FROM channels c
    WHERE c.tenant_id = br_tenant() AND c.id = p_channel AND br_can_read_channel(c.tenant_id, c.id) $$;

CREATE FUNCTION br_channel_has_guest(p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE WHEN coalesce(br_can_read_channel(br_tenant(), p_channel), false) THEN EXISTS (
      SELECT FROM channel_members m LEFT JOIN member_tiers t ON t.tenant_id = m.tenant_id AND t.user_id = m.user_id
      WHERE m.tenant_id = br_tenant() AND m.channel_id = p_channel AND coalesce(t.tier, 'guest') = 'guest')
    ELSE true END $$;

-- An asked Agent as the dispatch needs it, which agent_read hides when it is another person's: only these fields and
-- whether a pause applies (the owner's, the company's, and the given channel's). Inside the caller's company, for a
-- signed-in person only. Not exposed by any route.
CREATE FUNCTION br_a2a_target(p_agent text, p_channel text DEFAULT NULL)
  RETURNS TABLE (id text, kind text, owner_id text, channel_scope_id text, accept_agent_questions boolean, name text,
    paused boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT a.id, a.kind, a.owner_id, a.channel_scope_id, a.accept_agent_questions, a.name,
      EXISTS (SELECT FROM agent_auto_pauses p WHERE p.tenant_id = a.tenant_id
        AND (p.agent_id IS NULL OR p.agent_id = a.id)
        AND ((p.owner_id IS NULL AND p.channel_id IS NULL) OR p.owner_id = a.owner_id
          OR (p_channel IS NOT NULL AND p.channel_id = p_channel)))
    FROM agents a
    WHERE a.tenant_id = br_tenant() AND br_user() IS NOT NULL AND a.id = p_agent $$;

CREATE FUNCTION br_count_agent_usage(p_task_id text, p_target_agent_ids text[] DEFAULT '{}') RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_tenant text := br_tenant();
  v_asker text := br_user();
  v_agent text;
  v_owner text;
  v_pool text;
  v_day timestamptz := date_trunc('day', now() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei';
  v_hour timestamptz := date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_count integer;
  r record;
BEGIN
  SELECT k.agent_id, a.owner_id, CASE WHEN a.kind = 'team' THEN '@company' ELSE a.owner_id END
    INTO v_agent, v_owner, v_pool
    FROM agent_tasks k JOIN agents a ON a.tenant_id = k.tenant_id AND a.id = k.agent_id
    WHERE k.tenant_id = v_tenant AND k.id = p_task_id AND k.origin_user_id = v_asker;
  IF v_tenant IS NULL OR v_asker IS NULL OR v_agent IS NULL THEN
    RAISE EXCEPTION 'not your task' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (SELECT count(DISTINCT x) FROM unnest(coalesce(p_target_agent_ids, '{}')) AS x) > 5 THEN
    RAISE EXCEPTION 'an agent message asks at most 5 agents' USING ERRCODE = 'program_limit_exceeded';
  END IF;
  FOR r IN
    SELECT q.subject_kind, q.subject_id, q.window_kind, q.window_start, q.cap
    FROM (
      VALUES (1, 'agent', v_agent, 'day', v_day, 15, ''), (2, 'owner', v_pool, 'day', v_day, 30, ''),
        (3, 'owner', v_pool, 'hour', v_hour, 10, '')
      UNION ALL
      SELECT 4, 'asker_pair', v_asker || '>' || o.owner_id, w.kind, w.start, w.cap, o.owner_id
      FROM (SELECT DISTINCT CASE WHEN a.kind = 'team' THEN '@company' ELSE a.owner_id END AS owner_id
          FROM agents a WHERE a.tenant_id = v_tenant
          AND a.id = ANY (coalesce(p_target_agent_ids, '{}')) AND (a.kind = 'team' OR a.owner_id <> v_asker)) o
        CROSS JOIN (VALUES ('day', v_day, 10), ('hour', v_hour, 5)) AS w (kind, start, cap)
    ) AS q (ord, subject_kind, subject_id, window_kind, window_start, cap, pair_owner)
    ORDER BY q.ord, q.pair_owner, q.window_kind
  LOOP
    INSERT INTO agent_usage_counters AS c (tenant_id, subject_kind, subject_id, window_start, window_kind, owner_id,
        count)
      VALUES (v_tenant, r.subject_kind, r.subject_id, r.window_start, r.window_kind,
        CASE r.subject_kind WHEN 'asker_pair' THEN v_asker WHEN 'owner' THEN v_pool ELSE v_owner END, 1)
      ON CONFLICT (tenant_id, subject_kind, subject_id, window_start, window_kind)
        DO UPDATE SET count = c.count + 1
      RETURNING c.count INTO v_count;
    IF v_count > r.cap THEN
      RAISE EXCEPTION 'agent message limit reached (% %)', r.subject_kind, r.window_kind
        USING ERRCODE = 'program_limit_exceeded',
          DETAIL = CASE r.window_kind WHEN 'day' THEN 'daily_limit' ELSE 'hourly_limit' END;
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION br_channel_floor(text), br_channel_has_guest(text), br_a2a_target(text, text),
  br_count_agent_usage(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_channel_floor(text), br_channel_has_guest(text), br_a2a_target(text, text),
  br_count_agent_usage(text, text[]) TO brain_ripple_app;
