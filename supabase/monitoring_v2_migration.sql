-- monitoring_v2_migration.sql
-- Adds delivery_date and fmcsa_fail_count to monitored_loads.
-- Run in Supabase SQL editor.

ALTER TABLE monitored_loads
  ADD COLUMN IF NOT EXISTS delivery_date     timestamptz,
  ADD COLUMN IF NOT EXISTS fmcsa_fail_count  integer NOT NULL DEFAULT 0;
