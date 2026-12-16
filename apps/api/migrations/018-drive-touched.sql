ALTER TABLE agent_tasks ADD COLUMN drive_touched boolean NOT NULL DEFAULT false;
GRANT UPDATE (drive_touched) ON agent_tasks TO brain_ripple_app;
