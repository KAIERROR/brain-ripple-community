ALTER TABLE agent_tasks ADD COLUMN kb_refs jsonb NOT NULL DEFAULT '[]';
GRANT UPDATE (kb_refs) ON agent_tasks TO brain_ripple_app;
