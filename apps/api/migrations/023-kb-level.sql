ALTER TABLE agent_tasks ADD COLUMN kb_level text CHECK (kb_level IN ('public', 'internal', 'confidential', 'secret'));
GRANT UPDATE (kb_level) ON agent_tasks TO brain_ripple_app;
