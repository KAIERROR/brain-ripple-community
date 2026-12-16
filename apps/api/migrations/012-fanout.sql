
ALTER TABLE agent_tasks ADD COLUMN request_id text;

-- Existing work: each root task (no parent) is its own request; sub-tasks inherit their root's id.
WITH RECURSIVE tree AS (
  SELECT t.tenant_id, t.id, 'req_' || substr(t.id, 5) AS request_id
    FROM agent_tasks t JOIN handoffs h ON h.tenant_id = t.tenant_id AND h.id = t.handoff_id
    WHERE h.parent_task_id IS NULL
  UNION ALL
  SELECT c.tenant_id, c.id, tree.request_id
    FROM agent_tasks c JOIN handoffs h ON h.tenant_id = c.tenant_id AND h.id = c.handoff_id
    JOIN tree ON tree.tenant_id = h.tenant_id AND tree.id = h.parent_task_id
)
UPDATE agent_tasks t SET request_id = tree.request_id FROM tree WHERE t.tenant_id = tree.tenant_id AND t.id = tree.id;
UPDATE agent_tasks SET request_id = 'req_' || substr(id, 5) WHERE request_id IS NULL;
UPDATE handoffs h SET body = jsonb_set(h.body, '{request_id}', to_jsonb(t.request_id))
  FROM agent_tasks t WHERE t.tenant_id = h.tenant_id AND t.handoff_id = h.id AND NOT h.body ? 'request_id';

ALTER TABLE agent_tasks ALTER COLUMN request_id SET NOT NULL,
  ADD CONSTRAINT agent_tasks_request_id CHECK (request_id ~ '^req_[A-Za-z0-9_-]{1,64}$');
CREATE INDEX agent_tasks_request ON agent_tasks (tenant_id, request_id, created_at);
CREATE INDEX handoffs_parent ON handoffs (tenant_id, parent_task_id) WHERE parent_task_id IS NOT NULL;

-- 幕僚 messages of a request: the request itself, dispatch replies and the one summary.
ALTER TABLE staff_messages ADD COLUMN request_id text CHECK (request_id ~ '^req_[A-Za-z0-9_-]{1,64}$'),
  ADD COLUMN is_summary boolean NOT NULL DEFAULT false;
UPDATE staff_messages m SET request_id = t.request_id FROM agent_tasks t
  WHERE m.tenant_id = t.tenant_id AND m.owner_id = t.origin_user_id AND m.task_id = t.id;
-- At most one summary per request, even when two last tasks end at the same moment.
CREATE UNIQUE INDEX staff_messages_one_summary ON staff_messages (tenant_id, request_id) WHERE is_summary;
