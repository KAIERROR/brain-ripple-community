UPDATE agents
SET name = coalesce(nullif(btrim(regexp_replace(name, '[][\r\n]+', ' ', 'g')), ''), '未命名 Agent')
WHERE name ~ '[][\r\n]';

UPDATE agents SET name = '未命名 Agent' WHERE lower(btrim(name)) = 'agent';

ALTER TABLE agents ADD CONSTRAINT agents_name_chars CHECK (name !~ '[][\r\n]' AND lower(btrim(name)) <> 'agent');
ALTER TABLE agents ADD CONSTRAINT agents_id_not_hidden CHECK (id <> 'agt_hidden');
