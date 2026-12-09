-- SMS BASIC Estimates — stores computed percentiles from the FMCSA SMS dataset.
--
-- Two tables:
--   sms_dataset_meta   — single-row: tracks the SMS dataset's own as-of date + freshness
--   sms_basic_estimates — one row per DOT: estimated BASIC percentiles + flags
--
-- Staleness is judged from sms_dataset_meta.dataset_as_of (the SMS file's own date),
-- NOT from computed_at. 45-day window.

-- ── Dataset metadata (single row) ───────────────────────────────────────────

CREATE TABLE IF NOT EXISTS sms_dataset_meta (
  id                text        PRIMARY KEY DEFAULT 'current',
  dataset_as_of     date        NOT NULL,                   -- SMS file's own month/year
  carrier_count     int         NOT NULL DEFAULT 0,         -- total DOTs in the dataset
  computed_at       timestamptz NOT NULL DEFAULT now(),      -- when we last ran the cron
  peak_rss_mb       int,                                     -- RSS high-water mark during cron
  CONSTRAINT single_row CHECK (id = 'current')
);

ALTER TABLE sms_dataset_meta ENABLE ROW LEVEL SECURITY;

-- ── Per-carrier BASIC estimates ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS sms_basic_estimates (
  dot_number          text        PRIMARY KEY,               -- matches tenants/vetting_logs DOT type
  -- Presence flags
  in_sms_dataset      boolean     NOT NULL DEFAULT false,    -- true = DOT appeared in SMS file
  -- BASIC percentiles (0–100, null = not enough data for that BASIC)
  unsafe_driving      smallint,
  crash_indicator     smallint,
  hos                 smallint,
  vehicle_maintenance smallint,
  driver_fitness      smallint,
  controlled_substances smallint,
  hazmat              smallint,
  -- FMCSA binary flag: controlled substance / alcohol acute violation
  -- null = unknown (dataset didn't include this carrier or field was absent)
  contr_subst_ac      boolean,
  -- Raw count of inspections with controlled substance/alcohol violations
  -- null = column not yet populated (nightly cron hasn't run since migration)
  contr_subst_insp_w_viol smallint,
  -- Segment info (used for percentile computation)
  segment             text,                                  -- 'combination' | 'straight'
  -- Timestamps
  dataset_as_of       date        NOT NULL,                  -- matches sms_dataset_meta row
  computed_at         timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sms_basic_estimates ENABLE ROW LEVEL SECURITY;

-- dot_number PK already provides the lookup index — no separate index needed.

-- Index for staleness queries (find all rows older than current dataset)
CREATE INDEX IF NOT EXISTS idx_sms_basic_as_of ON sms_basic_estimates (dataset_as_of);
