-- safer_snapshot_cache — parsed SAFER HTML inspection/OOS data, 24h TTL.
-- Used by both monitoring rechecks and initial lookup to avoid redundant SAFER fetches.
-- Stores only parsed fields, not raw HTML.

CREATE TABLE IF NOT EXISTS safer_snapshot_cache (
  dot_number          text PRIMARY KEY,
  vehicle_insp        integer,              -- 24-month vehicle inspections
  driver_insp         integer,              -- 24-month driver inspections
  vehicle_oos_pct     numeric(5,2),         -- vehicle OOS % (pre-rounded by SAFER)
  driver_oos_pct      numeric(5,2),         -- driver OOS % (pre-rounded by SAFER)
  vehicle_oos_insp    integer,              -- vehicle OOS inspection count
  driver_oos_insp     integer,              -- driver OOS inspection count
  safer_snapshot_date date,                 -- SAFER "as of" date from page header
  safer_extra         jsonb,                -- non-inspection SAFER data (phone, crashes, oos averages, mileage)
  fetched_at          timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE safer_snapshot_cache ENABLE ROW LEVEL SECURITY;
-- No RLS policies: backend uses service-role key which bypasses RLS.

-- Index for TTL-based cleanup (optional, for future sweep jobs)
CREATE INDEX IF NOT EXISTS idx_safer_snapshot_cache_fetched_at
  ON safer_snapshot_cache (fetched_at);

COMMENT ON TABLE safer_snapshot_cache IS
  'Parsed SAFER HTML snapshot cache. 24h TTL. Both monitoring and lookup read/write.';
