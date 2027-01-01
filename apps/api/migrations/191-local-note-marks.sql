-- A note saved by a run that used the asker's own computer, or by a run that read such a note, carries a mark, and so
-- does each run that is given its words and each card such a run writes on. What a marked task may do is in
-- apps/api/src/local-scope.ts (localHandoffRefusal).
ALTER TABLE agent_tasks ADD COLUMN local_notes_read boolean NOT NULL DEFAULT false;
GRANT UPDATE (local_notes_read) ON agent_tasks TO brain_ripple_app;
-- Written once, on insert: the app role has no UPDATE on either column.
ALTER TABLE dispatch_card_events ADD COLUMN from_local_notes boolean NOT NULL DEFAULT false;
ALTER TABLE agent_memories ADD COLUMN from_local boolean NOT NULL DEFAULT false;

CREATE FUNCTION br_task_local_notes_stays() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.local_notes_read := OLD.local_notes_read OR NEW.local_notes_read;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_task_local_notes_stays() FROM PUBLIC;
CREATE TRIGGER agent_tasks_local_notes_stays BEFORE UPDATE OF local_notes_read ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION br_task_local_notes_stays();

-- Rows already stored get the mark too. A row whose origin is not known gets it as well.
-- In all three statements, a row that has its mark is not written again. row_security off: a role that forced row security
-- would limit fails here instead of leaving out workspaces without a word.
SET LOCAL row_security = off;
UPDATE agent_memories m SET from_local = true
  WHERE NOT m.from_local AND m.written_by = 'agent' AND (m.from_limited OR NOT EXISTS (SELECT FROM agent_tasks t
    WHERE t.tenant_id = m.tenant_id AND t.id = m.source_task_id AND NOT t.local_touched));
-- A task counts with its whole request, since a run hands what it read to the runs below it. A note with from_limited marks
-- the task that read it as limited.
UPDATE agent_tasks t SET local_notes_read = true
  WHERE NOT t.local_notes_read AND EXISTS (SELECT FROM agent_tasks r
      JOIN agent_memories m ON m.tenant_id = r.tenant_id AND m.agent_id = r.agent_id AND m.from_local
    WHERE r.tenant_id = t.tenant_id AND r.request_id = t.request_id AND (r.limited_touched OR NOT m.from_limited));
-- What the Agent of a marked task wrote on a card since that task began.
UPDATE dispatch_card_events e SET from_local_notes = true
  FROM agent_tasks t
  WHERE t.local_notes_read AND t.tenant_id = e.tenant_id AND e.actor_kind = 'agent' AND e.actor_id = t.agent_id
    AND e.occurred_at >= t.created_at AND NOT e.from_local_notes;
SET LOCAL row_security = on;

