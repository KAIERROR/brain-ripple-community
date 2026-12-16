ALTER TABLE tenant_settings ADD COLUMN ai_exclude text[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(ai_exclude) <= 100);

-- The list a sync used: on its run (fixed at claim, used to purge at completion) and, once it succeeds, on the
-- source. When the list loses a pattern, the next claim asks the Bridge to resend every file of the commit, so a
-- file that was excluded (deleted, or never sent while the pattern existed) comes back (engineering review M1).
ALTER TABLE kb_sync_runs ADD COLUMN exclude text[] NOT NULL DEFAULT '{}';
ALTER TABLE kb_sources ADD COLUMN exclude_applied text[] NOT NULL DEFAULT '{}';
