-- A run that read a document not open to the whole company carries a mark, and so does what it writes: a card's words
-- and an Agent's notes. The API reads the mark before those words reach somebody else.
ALTER TABLE agent_tasks ADD COLUMN limited_touched boolean NOT NULL DEFAULT false;
GRANT UPDATE (limited_touched) ON agent_tasks TO brain_ripple_app;
-- Written once, on insert: the app role has no UPDATE on either column.
ALTER TABLE dispatch_card_events ADD COLUMN from_limited boolean NOT NULL DEFAULT false;
ALTER TABLE agent_memories ADD COLUMN from_limited boolean NOT NULL DEFAULT false;

CREATE FUNCTION br_task_limited_stays() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.limited_touched := OLD.limited_touched OR NEW.limited_touched;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_task_limited_stays() FROM PUBLIC;
CREATE TRIGGER agent_tasks_limited_stays BEFORE UPDATE OF limited_touched ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION br_task_limited_stays();

-- Work under way before this migration: which documents it read is not known any more, so any knowledge or Drive counts.
UPDATE agent_tasks SET limited_touched = true
  WHERE status NOT IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
    AND (kb_level IS NOT NULL OR drive_touched);
-- What such a task's Agent wrote on a card since the task began. An event does not name its task.
UPDATE dispatch_card_events e SET from_limited = true
  FROM agent_tasks t
  WHERE t.limited_touched AND t.tenant_id = e.tenant_id AND e.actor_kind = 'agent' AND e.actor_id = t.agent_id
    AND e.occurred_at >= t.created_at;
-- An Agent's notes outlive the task they came from: a finished task counts too, and so does one that is gone.
UPDATE agent_memories m SET from_limited = true
  WHERE m.written_by = 'agent' AND NOT EXISTS (SELECT FROM agent_tasks t
    WHERE t.tenant_id = m.tenant_id AND t.id = m.source_task_id AND t.kb_level IS NULL AND NOT t.drive_touched);

