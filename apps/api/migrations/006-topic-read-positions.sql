CREATE TABLE topic_read_positions (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  channel_id text NOT NULL,
  topic text NOT NULL CHECK (length(topic) BETWEEN 1 AND 60),
  last_read_seq bigint NOT NULL CHECK (last_read_seq >= 0),
  last_read_message_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, channel_id, topic),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels(tenant_id, id)
);

ALTER TABLE topic_read_positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE topic_read_positions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON topic_read_positions FROM PUBLIC;
-- Like read_positions: only the owner, and no grants at all for brain_ripple_knowledge.
GRANT SELECT, INSERT, UPDATE ON topic_read_positions TO brain_ripple_app;
CREATE POLICY topic_read_position_own ON topic_read_positions TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());
