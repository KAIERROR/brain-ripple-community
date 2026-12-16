CREATE FUNCTION br_data_level_rank(p_level text) RETURNS int LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT array_position(ARRAY['public', 'internal', 'confidential', 'secret'], p_level) $$;
GRANT EXECUTE ON FUNCTION br_data_level_rank(text) TO brain_ripple_app;

ALTER TABLE agent_tasks
  ADD COLUMN summary_level text CHECK (summary_level IN ('public', 'internal', 'confidential', 'secret')),
  ADD COLUMN thread_level text CHECK (thread_level IN ('public', 'internal', 'confidential', 'secret')),
  ADD COLUMN context_note text CHECK (context_note IN ('agent_level', 'asker_level')),
  ADD CONSTRAINT agent_tasks_summary_level_within CHECK (
    summary_level IS NULL OR br_data_level_rank(summary_level) <= br_data_level_rank(data_level)),
  ADD CONSTRAINT agent_tasks_summary_level_threaded CHECK (summary_level IS NULL OR thread_level IS NOT NULL);
-- Written with the task (INSERT, granted in 008); after that only summary_level rises, with data_level.
GRANT UPDATE (summary_level) ON agent_tasks TO brain_ripple_app;

CREATE FUNCTION br_task_levels_only_rise() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF br_data_level_rank(NEW.data_level) < br_data_level_rank(OLD.data_level)
        OR br_data_level_rank(coalesce(NEW.summary_level, NEW.data_level))
          < br_data_level_rank(coalesce(OLD.summary_level, OLD.data_level)) THEN
      RAISE EXCEPTION 'a task''s data level never goes down' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_tasks_levels_only_rise BEFORE UPDATE OF data_level, summary_level ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION br_task_levels_only_rise();
