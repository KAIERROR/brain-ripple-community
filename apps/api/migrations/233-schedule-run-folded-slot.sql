-- The slot (minute) of the last hourly cron firing that was merged into this run, exactly as the firing has it: an hourly
-- schedule may run at a quarter or half past. The server compares and writes it in the transaction that counts the firing
-- (schedules.ts fold), so that a firing delivered twice is counted once.
--
-- NULL: no hourly cron firing was merged into the run, or only before this column was there. Rows are not filled in: the
-- slots of those firings are not known, and the next firing is counted.
ALTER TABLE schedule_runs ADD COLUMN last_folded_slot timestamptz;


-- The app updates schedule_runs by a list of columns (092), which a new column is not in. Its SELECT and INSERT are on the
-- whole table (032) and take in the new column.
GRANT UPDATE (last_folded_slot) ON schedule_runs TO brain_ripple_app;
