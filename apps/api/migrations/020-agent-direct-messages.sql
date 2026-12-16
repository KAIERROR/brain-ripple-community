ALTER TABLE staff_messages ADD COLUMN agent_id text;
ALTER TABLE staff_messages ADD CONSTRAINT staff_messages_agent
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id);
CREATE INDEX staff_messages_direct ON staff_messages (tenant_id, owner_id, agent_id, seq)
  WHERE agent_id IS NOT NULL;
