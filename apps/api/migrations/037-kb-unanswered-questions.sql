CREATE TABLE kb_unanswered_questions (
  tenant_id text NOT NULL REFERENCES tenants(id),
  task_id text NOT NULL,
  -- Who asked: used only to delete their rows when they leave; never returned by any API.
  asker_id text NOT NULL,
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 200),
  -- sha256 of the normalized question (lower case, single spaces): identical questions merge on it.
  question_sha256 text NOT NULL CHECK (question_sha256 ~ '^[0-9a-f]{64}$'),
  asked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, task_id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX kb_unanswered_questions_recent ON kb_unanswered_questions (tenant_id, asked_at);
CREATE INDEX kb_unanswered_questions_asker ON kb_unanswered_questions (tenant_id, asker_id);

ALTER TABLE kb_unanswered_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_unanswered_questions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON kb_unanswered_questions FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON kb_unanswered_questions TO brain_ripple_app;
-- Written when a task finishes, in whatever session finishes it.
CREATE POLICY kb_unanswered_insert ON kb_unanswered_questions FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant());
-- Read only by the admin list.
CREATE POLICY kb_unanswered_read ON kb_unanswered_questions FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin());
-- The admin may delete any row of the workspace (a removed member's rows go at once).
CREATE POLICY kb_unanswered_delete ON kb_unanswered_questions FOR DELETE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND br_is_admin());

-- 30-day retention across workspaces, run hourly by the API like br_purge_task_events (migration 008).
CREATE FUNCTION br_purge_kb_unanswered() RETURNS bigint
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ WITH gone AS (DELETE FROM kb_unanswered_questions WHERE asked_at < now() - interval '30 days' RETURNING 1)
        SELECT count(*) FROM gone $$;
REVOKE ALL ON FUNCTION br_purge_kb_unanswered() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_purge_kb_unanswered() TO brain_ripple_app;

-- Whether a schedule started a task (its question is then not a person's and is not kept). Called inside the
-- transaction that finishes the task, so it takes no second connection while that transaction holds the tenant's
-- audit lock (review round 4). Scoped to the transaction's workspace; answers only true or false, so it reveals
-- nothing about schedules the caller could not see (security note on c6c3223: the asker's own RLS failed open).
CREATE FUNCTION br_task_is_scheduled(p_task text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tenant() IS NOT NULL AND EXISTS (SELECT FROM schedule_runs r
        WHERE r.tenant_id = br_tenant() AND r.task_id = p_task) $$;
REVOKE ALL ON FUNCTION br_task_is_scheduled(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_task_is_scheduled(text) TO brain_ripple_app;
