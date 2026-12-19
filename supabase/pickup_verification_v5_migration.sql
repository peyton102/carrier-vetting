-- Pickup Verification v5 — timezone + photo SHA-256 + carrier name auto-fill
-- Run manually in Supabase SQL editor after v4.
-- Re-runnable.

-- 1. Add timezone to tenant_settings (default ET for US brokerages)
ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'America/New_York';

-- 2. Add original_sha256 to photo records (SHA-256 of the original before resize)
ALTER TABLE pickup_verification_photos
  ADD COLUMN IF NOT EXISTS original_sha256 text;

-- 3. Update immutability trigger — original_sha256 on photos is write-once
--    (photos table doesn't have its own immutability trigger since it inherits
--     from the parent verification; this is a data integrity column only)
