-- The answers to batches of task events that a Bridge numbered (header Bridge-Batch). A Bridge that got no answer sends
-- the same batch again under the same number and gets the first answer; the batch is not carried out again.
-- No text of the batch is kept: its fingerprint is made with a key only the API has, and the results are the server's own.
CREATE TABLE task_event_batches (
  tenant_id text NOT NULL REFERENCES tenants(id),
  task_id text NOT NULL,
  batch_id uuid NOT NULL,
  bridge_id text NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  results jsonb NOT NULL CHECK (jsonb_typeof(results) = 'array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, task_id, batch_id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE task_event_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_event_batches FORCE ROW LEVEL SECURITY;
REVOKE ALL ON task_event_batches FROM PUBLIC;

-- The API reads and adds, for the asker's own tasks. It has no right to change a row or to delete one.
GRANT SELECT, INSERT ON task_event_batches TO brain_ripple_app;
CREATE POLICY task_event_batch_read ON task_event_batches FOR SELECT TO brain_ripple_app USING (tenant_id = br_tenant()
  AND EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = task_event_batches.tenant_id
    AND t.id = task_event_batches.task_id AND t.origin_user_id = br_user()));
CREATE POLICY task_event_batch_add ON task_event_batches FOR INSERT TO brain_ripple_app WITH CHECK (tenant_id = br_tenant()
  AND EXISTS (SELECT FROM agent_tasks t WHERE t.tenant_id = task_event_batches.tenant_id
    AND t.id = task_event_batches.task_id AND t.origin_user_id = br_user()));

-- The only way a row goes: its task ended more than a day ago. The rows of a task that has not ended stay, however old.
CREATE FUNCTION br_purge_task_event_batches() RETURNS bigint
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ WITH gone AS (DELETE FROM task_event_batches b USING agent_tasks t
          WHERE t.tenant_id = b.tenant_id AND t.id = b.task_id
            AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
            AND t.finished_at < clock_timestamp() - interval '1 day'
          RETURNING 1)
        SELECT count(*) FROM gone $$;
REVOKE ALL ON FUNCTION br_purge_task_event_batches() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_purge_task_event_batches() TO brain_ripple_app;
