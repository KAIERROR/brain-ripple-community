ALTER TABLE agent_tasks ADD COLUMN tool_calls integer NOT NULL DEFAULT 0;
GRANT UPDATE (tool_calls) ON agent_tasks TO brain_ripple_app;
