-- A message with a key is stored once. An app makes the key (client_key, a UUID), so one that is sent again can be told
-- from a new one. These indexes are the last line: a second row with the same key, from the same person in the same place,
-- cannot be stored, whatever the API did.
-- NULL: a row without a key. Those are never compared with each other.
ALTER TABLE staff_messages ADD COLUMN client_key text;
ALTER TABLE messages ADD COLUMN client_key text;
ALTER TABLE dm_messages ADD COLUMN client_key text;

-- In staff_messages the key may also be that of another attempt at a task: it names the task and the number of the
-- attempt. It is never a UUID, so the two kinds of key cannot be taken for each other.
ALTER TABLE staff_messages ADD CONSTRAINT staff_messages_client_key_shape CHECK (
  client_key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  OR client_key ~ '^retry:tsk_[A-Za-z0-9_-]{1,64}:[1-9][0-9]{0,8}$');
ALTER TABLE messages ADD CONSTRAINT messages_client_key_shape CHECK (
  client_key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');
ALTER TABLE dm_messages ADD CONSTRAINT dm_messages_client_key_shape CHECK (
  client_key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');

-- agent_id is NULL in the 幕僚 conversation: NULLS NOT DISTINCT, or a key would never repeat there.
CREATE UNIQUE INDEX staff_messages_client_key
  ON staff_messages (tenant_id, owner_id, agent_id, client_key)
  NULLS NOT DISTINCT
  WHERE client_key IS NOT NULL;
CREATE UNIQUE INDEX messages_client_key
  ON messages (tenant_id, channel_id, author_id, client_key)
  WHERE client_key IS NOT NULL;
CREATE UNIQUE INDEX dm_messages_client_key
  ON dm_messages (tenant_id, dm_id, author_id, client_key)
  WHERE client_key IS NOT NULL;
