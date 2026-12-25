-- Whether the knowledge base itself was read for a task. kb_level cannot say: it also rises with Drive and shared
-- tables, so that the asker's access is checked again for them too.
ALTER TABLE agent_tasks ADD COLUMN kb_read boolean NOT NULL DEFAULT false;
GRANT UPDATE (kb_read) ON agent_tasks TO brain_ripple_app;

-- Until now a level here came from the knowledge base or Drive, and both counted as read. row_security off: a role that
-- forced row security would limit fails here instead of leaving out workspaces without a word.
SET LOCAL row_security = off;
UPDATE agent_tasks SET kb_read = true WHERE kb_level IS NOT NULL;
SET LOCAL row_security = on;

