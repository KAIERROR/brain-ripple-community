-- NULL: a Bridge has not reported; an empty array is an explicit report of no available tools.
ALTER TABLE bridges ADD COLUMN device_capabilities text[] CHECK (
  device_capabilities <@ ARRAY['local_workspace', 'browser_control', 'computer_use']::text[]
  AND cardinality(device_capabilities) <= 3
);
-- Heartbeats write the report; without this column grant every heartbeat fails with 42501.
GRANT UPDATE (device_capabilities) ON bridges TO brain_ripple_app;
