
-- Knowledge, capability and router services read through this role later. It never sees dm_* or read positions.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'brain_ripple_knowledge') THEN
    CREATE ROLE brain_ripple_knowledge NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

CREATE FUNCTION br_tenant() RETURNS text LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '') $$;
CREATE FUNCTION br_user() RETURNS text LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.user_id', true), '') $$;

CREATE TABLE channels (
  id text NOT NULL,
  tenant_id text NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  visibility text NOT NULL CHECK (visibility IN ('public','private')),
  archived boolean NOT NULL DEFAULT false,
  created_by text NOT NULL,
  last_seq bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX channels_name ON channels (tenant_id, lower(name));

CREATE TABLE channel_members (
  tenant_id text NOT NULL,
  channel_id text NOT NULL,
  user_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, channel_id, user_id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels(tenant_id, id)
);
CREATE INDEX channel_members_user ON channel_members (tenant_id, user_id);

CREATE TABLE messages (
  id text NOT NULL,
  tenant_id text NOT NULL,
  channel_id text NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  topic text NOT NULL CHECK (length(topic) BETWEEN 1 AND 60),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  author_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, channel_id, seq),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels(tenant_id, id)
);
CREATE INDEX messages_topic ON messages (tenant_id, channel_id, topic, seq);

CREATE TABLE message_edits (
  tenant_id text NOT NULL,
  message_id text NOT NULL,
  channel_id text NOT NULL,
  previous_body text NOT NULL,
  edited_at timestamptz NOT NULL DEFAULT now(),
  editor_id text NOT NULL,
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages(tenant_id, id)
);
CREATE INDEX message_edits_message ON message_edits (tenant_id, message_id, edited_at);

CREATE TABLE message_mentions (
  tenant_id text NOT NULL,
  message_id text NOT NULL,
  channel_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (tenant_id, message_id, user_id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages(tenant_id, id)
);
CREATE INDEX message_mentions_user ON message_mentions (tenant_id, user_id, channel_id);

CREATE TABLE read_positions (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('channel','dm')),
  conversation_id text NOT NULL,
  last_read_seq bigint NOT NULL CHECK (last_read_seq >= 0),
  last_read_message_id text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, scope, conversation_id)
);

CREATE TABLE dm_conversations (
  id text NOT NULL,
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_a text NOT NULL,
  user_b text NOT NULL,
  last_seq bigint NOT NULL DEFAULT 0,
  last_message_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE INDEX dm_conversations_b ON dm_conversations (tenant_id, user_b);

CREATE TABLE dm_messages (
  id text NOT NULL,
  tenant_id text NOT NULL,
  dm_id text NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  author_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, dm_id, seq),
  FOREIGN KEY (tenant_id, dm_id) REFERENCES dm_conversations(tenant_id, id)
);

-- Membership helpers run as the table owner so policies can look across tables without recursive RLS.
-- They only answer yes/no for the caller's own tenant and user.
CREATE FUNCTION br_channel_role(p_tenant text, p_channel text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT role FROM channel_members
        WHERE tenant_id = p_tenant AND channel_id = p_channel AND user_id = br_user() AND p_tenant = br_tenant() $$;
CREATE FUNCTION br_can_read_channel(p_tenant text, p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel
        AND p_tenant = br_tenant() AND br_user() IS NOT NULL
        AND (c.visibility = 'public' OR c.created_by = br_user() OR EXISTS (SELECT FROM channel_members m
          WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id AND m.user_id = br_user()))) $$;
CREATE FUNCTION br_can_add_member(p_tenant text, p_channel text, p_user text, p_role text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND (
          br_channel_role(p_tenant, p_channel) = 'owner'
          OR EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant AND c.id = p_channel AND (
            -- The creator bootstraps as owner of a channel that has no members yet.
            (c.created_by = br_user() AND p_user = br_user() AND p_role = 'owner'
              AND NOT EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id))
            -- Anyone in the tenant may join a public channel as a plain member.
            OR (c.visibility = 'public' AND p_user = br_user() AND p_role = 'member')))) $$;
CREATE FUNCTION br_is_dm_member(p_tenant text, p_dm text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT EXISTS (SELECT FROM dm_conversations d WHERE d.tenant_id = p_tenant AND d.id = p_dm
        AND p_tenant = br_tenant() AND br_user() IN (d.user_a, d.user_b)) $$;
REVOKE ALL ON FUNCTION br_channel_role(text,text), br_can_read_channel(text,text),
  br_can_add_member(text,text,text,text), br_is_dm_member(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_channel_role(text,text), br_can_read_channel(text,text),
  br_can_add_member(text,text,text,text), br_is_dm_member(text,text) TO brain_ripple_app;

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['channels','channel_members','messages','message_edits','message_mentions',
    'read_positions','dm_conversations','dm_messages']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', relation);
  END LOOP;
END $$;

-- Application role. No DELETE anywhere; message_edits and message_mentions are append only.
GRANT SELECT, INSERT ON channels, channel_members, messages, message_edits, message_mentions,
  dm_conversations, dm_messages TO brain_ripple_app;
GRANT UPDATE (last_seq, updated_at) ON channels TO brain_ripple_app;
GRANT UPDATE (body, edited_at) ON messages TO brain_ripple_app;
GRANT UPDATE (last_seq, last_message_at) ON dm_conversations TO brain_ripple_app;
GRANT SELECT, INSERT, UPDATE ON read_positions TO brain_ripple_app;

CREATE POLICY channel_read ON channels FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant()
  AND br_user() IS NOT NULL AND (visibility = 'public' OR created_by = br_user() OR br_channel_role(tenant_id, id) IS NOT NULL));
CREATE POLICY channel_create ON channels FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND created_by = br_user());
-- Members advance the per-channel message counter; column grants keep everything else read only.
CREATE POLICY channel_counter ON channels FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_channel_role(tenant_id, id) IS NOT NULL)
  WITH CHECK (tenant_id = br_tenant());

CREATE POLICY member_read ON channel_members FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_can_read_channel(tenant_id, channel_id));
CREATE POLICY member_add ON channel_members FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_can_add_member(tenant_id, channel_id, user_id, role));

CREATE POLICY message_read ON messages FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_can_read_channel(tenant_id, channel_id));
CREATE POLICY message_post ON messages FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND author_id = br_user() AND br_channel_role(tenant_id, channel_id) IS NOT NULL);
CREATE POLICY message_edit ON messages FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND author_id = br_user() AND br_can_read_channel(tenant_id, channel_id))
  WITH CHECK (tenant_id = br_tenant() AND author_id = br_user());

CREATE POLICY edit_read ON message_edits FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_can_read_channel(tenant_id, channel_id));
CREATE POLICY edit_add ON message_edits FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND editor_id = br_user() AND br_channel_role(tenant_id, channel_id) IS NOT NULL);

CREATE POLICY mention_read ON message_mentions FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_can_read_channel(tenant_id, channel_id));
CREATE POLICY mention_add ON message_mentions FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_channel_role(tenant_id, channel_id) IS NOT NULL);

CREATE POLICY read_position_own ON read_positions TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());

CREATE POLICY dm_read ON dm_conversations FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_user() IN (user_a, user_b));
CREATE POLICY dm_open ON dm_conversations FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_user() IN (user_a, user_b));
CREATE POLICY dm_counter ON dm_conversations FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_user() IN (user_a, user_b))
  WITH CHECK (tenant_id = br_tenant() AND br_user() IN (user_a, user_b));

CREATE POLICY dm_message_read ON dm_messages FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_dm_member(tenant_id, dm_id));
CREATE POLICY dm_message_post ON dm_messages FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND author_id = br_user() AND br_is_dm_member(tenant_id, dm_id));

-- Knowledge role: Work Graph and public channel content of its tenant, read only. Nothing on dm_* or read_positions.
GRANT SELECT ON tenants, goals, spaces, work_items, waits, decisions, sources, run_records, events,
  channels, channel_members, messages, message_edits, message_mentions TO brain_ripple_knowledge;
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['goals','spaces','work_items','waits','decisions','sources','run_records']
  LOOP
    EXECUTE format('CREATE POLICY knowledge_read ON %I FOR SELECT TO brain_ripple_knowledge USING (tenant_id = br_tenant())', relation);
  END LOOP;
END $$;
CREATE POLICY knowledge_read ON tenants FOR SELECT TO brain_ripple_knowledge USING (id = br_tenant());
CREATE POLICY knowledge_read ON events FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND object_type NOT LIKE 'dm%');
CREATE POLICY knowledge_read ON channels FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND visibility = 'public');
CREATE POLICY knowledge_read ON channel_members FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM channels c
    WHERE c.tenant_id = channel_members.tenant_id AND c.id = channel_id AND c.visibility = 'public'));
CREATE POLICY knowledge_read ON messages FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM channels c
    WHERE c.tenant_id = messages.tenant_id AND c.id = channel_id AND c.visibility = 'public'));
CREATE POLICY knowledge_read ON message_edits FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM channels c
    WHERE c.tenant_id = message_edits.tenant_id AND c.id = channel_id AND c.visibility = 'public'));
CREATE POLICY knowledge_read ON message_mentions FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM channels c
    WHERE c.tenant_id = message_mentions.tenant_id AND c.id = channel_id AND c.visibility = 'public'));
GRANT EXECUTE ON FUNCTION br_tenant(), br_user() TO brain_ripple_app, brain_ripple_knowledge;
