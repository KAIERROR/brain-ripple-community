ALTER TABLE approvals ADD COLUMN requested_by_bridge text;
ALTER TABLE approvals ADD COLUMN consumed_at timestamptz;

-- Decisions already handed out before this migration count as used; nothing old can be replayed.
UPDATE approvals SET consumed_at = delivered_at WHERE status = 'approved' AND delivered_at IS NOT NULL;

GRANT UPDATE (consumed_at) ON approvals TO brain_ripple_app;
