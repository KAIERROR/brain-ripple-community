ALTER TABLE agents ADD COLUMN avatar text CHECK (avatar ~ '^av[0-9]{2}$');
GRANT UPDATE (avatar) ON agents TO brain_ripple_app;
