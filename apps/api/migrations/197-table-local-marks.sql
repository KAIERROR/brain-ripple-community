-- A shared table that a run with words from the asker's own computer wrote to (191) carries a mark, and so does each run
-- that is given its rows. from_local_notes: such a run made the table, or added or changed a row. name_from_local: such a
-- run made it, so its name, its description and its columns are that run's words too. They are apart because a list names
-- every table its reader has: it marks a run only for a name.
ALTER TABLE data_tables ADD COLUMN from_local_notes boolean NOT NULL DEFAULT false,
  ADD COLUMN name_from_local boolean NOT NULL DEFAULT false;
-- name_from_local is written once, on insert: the app role has no UPDATE on it.
GRANT INSERT (from_local_notes, name_from_local), UPDATE (from_local_notes) ON data_tables TO brain_ripple_app;

CREATE FUNCTION br_dt_local_marks_stay() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    NEW.from_local_notes := OLD.from_local_notes OR NEW.from_local_notes;
    NEW.name_from_local := OLD.name_from_local OR NEW.name_from_local;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_dt_local_marks_stay() FROM PUBLIC;
CREATE TRIGGER data_tables_local_marks_stay BEFORE UPDATE OF from_local_notes, name_from_local ON data_tables
  FOR EACH ROW EXECUTE FUNCTION br_dt_local_marks_stay();

-- What is already stored gets the marks too, from the audit records: each write of an Agent names its run. This is for the
-- tables of one person or of a channel.
-- In every statement, a row that has its mark is not written again. row_security off: a role that forced row security would
-- limit fails here instead of leaving out workspaces without a word.
SET LOCAL row_security = off;
-- The writes of Agents to personal and channel tables. named: it made the table. local: its run had such words, or that
-- cannot be told, since the run is gone or the write has no record. since: when it was, or when the table was made if that
-- cannot be told either.
CREATE TEMP VIEW agent_table_writes AS
  SELECT d.tenant_id, d.id AS table_id, a.action = 'table.created' AS named,
      t.id IS NULL OR t.local_touched OR t.local_notes_read AS local,
      CASE WHEN t.id IS NULL THEN d.created_at ELSE a.recorded_at END AS since
    FROM data_tables d
    JOIN audit_records a ON a.tenant_id = d.tenant_id AND a.object_id = d.id AND a.metadata ? 'task_id'
      AND a.action IN ('table.created', 'table.rows_added', 'table.row_updated')
    LEFT JOIN agent_tasks t ON t.tenant_id = a.tenant_id AND t.id = a.metadata->>'task_id'
    WHERE d.scope <> 'tenant'
  UNION ALL
  SELECT d.tenant_id, d.id, true, true, d.created_at
    FROM data_tables d
    WHERE d.scope <> 'tenant' AND d.created_by_agent IS NOT NULL
      AND NOT EXISTS (SELECT FROM audit_records a WHERE a.tenant_id = d.tenant_id AND a.object_id = d.id
        AND a.action = 'table.created' AND a.metadata ? 'task_id')
  UNION ALL
  -- An Agent's label on a row at version 1 is from adding it, on a later version from changing it.
  SELECT d.tenant_id, d.id, false, true, d.created_at
    FROM data_tables d
    JOIN data_table_rows r ON r.tenant_id = d.tenant_id AND r.table_id = d.id AND r.updated_by_agent IS NOT NULL
    WHERE d.scope <> 'tenant'
      AND NOT EXISTS (SELECT FROM audit_records a WHERE a.tenant_id = d.tenant_id AND a.object_id = d.id
        AND a.metadata->>'agent_id' = r.updated_by_agent
        AND (a.action = 'table.rows_added' AND r.version = 1
          OR a.action = 'table.row_updated' AND a.metadata->>'row_id' = r.id));
-- Each run of the owner of a personal table that had not ended by such a write gets the mark. Five minutes more, since the
-- audit records and the ends of runs are timed by different clocks.
UPDATE agent_tasks t SET local_notes_read = true
  WHERE NOT t.local_notes_read AND EXISTS (SELECT FROM data_tables d
      JOIN agent_table_writes w ON w.tenant_id = d.tenant_id AND w.table_id = d.id AND w.local
    WHERE d.tenant_id = t.tenant_id AND d.scope = 'personal' AND d.owner_id = t.origin_user_id
      AND (t.finished_at IS NULL OR t.finished_at >= w.since - interval '5 minutes'));
-- What the runs with such words wrote, the ones just marked too: tables, notes, and on cards as in 191. So the next runs
-- that read any of it need no other round: they had not ended by then either.
UPDATE data_tables d SET from_local_notes = true
  WHERE NOT d.from_local_notes AND EXISTS (SELECT FROM agent_table_writes w
    WHERE w.tenant_id = d.tenant_id AND w.table_id = d.id AND w.local);
UPDATE data_tables d SET name_from_local = true
  WHERE NOT d.name_from_local AND EXISTS (SELECT FROM agent_table_writes w
    WHERE w.tenant_id = d.tenant_id AND w.table_id = d.id AND w.local AND w.named);
UPDATE agent_memories m SET from_local = true
  FROM agent_tasks t
  WHERE t.local_notes_read AND t.tenant_id = m.tenant_id AND t.id = m.source_task_id AND NOT m.from_local;
UPDATE dispatch_card_events e SET from_local_notes = true
  FROM agent_tasks t
  WHERE t.local_notes_read AND t.tenant_id = e.tenant_id AND e.actor_kind = 'agent' AND e.actor_id = t.agent_id
    AND e.occurred_at >= t.created_at AND NOT e.from_local_notes;
DROP VIEW agent_table_writes;
SET LOCAL row_security = on;

