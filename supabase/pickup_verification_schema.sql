-- Pickup Verification — Step 1
-- Run manually in Supabase SQL editor.
-- Creates tables for the pickup verification module + tenant_settings columns.
-- Re-runnable: uses IF NOT EXISTS, DROP … IF EXISTS before CREATE.

-- ── 1. pickup_verifications ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pickup_verifications (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_slug           text NOT NULL REFERENCES tenants(slug),
  load_ref              text NOT NULL,
  vetting_log_id        uuid REFERENCES vetting_logs(id),
  dot_number            text NOT NULL,
  carrier_name          text,

  -- driver & equipment (entered by dispatcher)
  driver_name           text NOT NULL,
  driver_cell           text NOT NULL,
  driver_cell_line_type text CHECK (driver_cell_line_type IN
    ('mobile','voip','landline','fixedVoip','nonFixedVoip','tollFree','pager','unknown','not_checked','error')),
  tractor_vin           text NOT NULL,
  tractor_unit          text,
  trailer_number        text,
  vin_decode            jsonb,           -- raw NHTSA response (make/model/year/bodyClass)
  vin_valid             boolean,

  -- check-in link
  checkin_token         text UNIQUE NOT NULL,
  checkin_status        text NOT NULL DEFAULT 'pending'
    CHECK (checkin_status IN ('pending','passed','failed','expired')),
  checkin_expires_at    timestamptz NOT NULL,

  -- check-in results (filled when driver submits)
  checkin_lat           double precision,
  checkin_lng           double precision,
  checkin_distance_mi   numeric,
  checkin_name_confirmed text,
  checkin_completed_at  timestamptz,

  -- pickup address (for geo-fence)
  pickup_address        text,
  pickup_lat            double precision,
  pickup_lng            double precision,

  -- immutable record (Step 4)
  record_hash           text,            -- SHA-256 of composite payload
  record_pdf_path       text,            -- Supabase storage path

  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pv_tenant  ON pickup_verifications(tenant_slug);
CREATE INDEX IF NOT EXISTS idx_pv_token   ON pickup_verifications(checkin_token);
CREATE INDEX IF NOT EXISTS idx_pv_load    ON pickup_verifications(tenant_slug, load_ref);
CREATE INDEX IF NOT EXISTS idx_pv_dot     ON pickup_verifications(tenant_slug, dot_number);

-- RLS: tenant isolation
ALTER TABLE pickup_verifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pv_tenant_isolation ON pickup_verifications;
CREATE POLICY pv_tenant_isolation ON pickup_verifications
  USING (tenant_slug = current_setting('app.tenant_slug', true))
  WITH CHECK (tenant_slug = current_setting('app.tenant_slug', true));

-- ── 2. pickup_verification_photos ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pickup_verification_photos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  verification_id   uuid NOT NULL REFERENCES pickup_verifications(id) ON DELETE CASCADE,
  photo_type        text NOT NULL
    CHECK (photo_type IN ('cdl','cab_door','license_plate','trailer')),
  storage_path      text NOT NULL,       -- path in Supabase storage bucket
  original_filename text,
  uploaded_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pvp_verification ON pickup_verification_photos(verification_id);

ALTER TABLE pickup_verification_photos ENABLE ROW LEVEL SECURITY;

-- Photos inherit tenant access through verification_id join; direct RLS via
-- a subquery check on the parent row's tenant_slug.
DROP POLICY IF EXISTS pvp_tenant_isolation ON pickup_verification_photos;
CREATE POLICY pvp_tenant_isolation ON pickup_verification_photos
  USING (
    EXISTS (
      SELECT 1 FROM pickup_verifications pv
      WHERE pv.id = verification_id
        AND pv.tenant_slug = current_setting('app.tenant_slug', true)
    )
  );

-- ── 3. tenant_settings additions ─────────────────────────────────────────────
ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS pickup_geofence_miles       numeric NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS pickup_checkin_expiry_hours  integer NOT NULL DEFAULT 24,
  ADD COLUMN IF NOT EXISTS mcs150_change_days           integer NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS mcs150_change_action         text    NOT NULL DEFAULT 'hold';

-- CHECK constraint on mcs150_change_action (idempotent: drop first)
DO $$ BEGIN
  ALTER TABLE tenant_settings DROP CONSTRAINT IF EXISTS chk_mcs150_change_action;
  ALTER TABLE tenant_settings ADD CONSTRAINT chk_mcs150_change_action
    CHECK (mcs150_change_action IN ('hold','note','off'));
END $$;

-- ── 4. Immutability trigger ──────────────────────────────────────────────────
-- Once checkin_status is 'passed' or 'failed', the row is frozen.
-- The ONLY exception: record_hash and record_pdf_path may be written once
-- (NULL → non-null) on a completed row to attach the immutable load record.
-- Re-check-in after a substitute driver/truck = new row, new token.
CREATE OR REPLACE FUNCTION pickup_verification_immutability()
RETURNS trigger AS $$
BEGIN
  IF OLD.checkin_status IN ('passed', 'failed') THEN
    -- Row is completed — block everything except one-time record writes.
    -- Check record_hash: NULL → value OK; already set → block change
    IF OLD.record_hash IS NOT NULL AND NEW.record_hash IS DISTINCT FROM OLD.record_hash THEN
      RAISE EXCEPTION 'Cannot modify record_hash once set';
    END IF;
    IF OLD.record_pdf_path IS NOT NULL AND NEW.record_pdf_path IS DISTINCT FROM OLD.record_pdf_path THEN
      RAISE EXCEPTION 'Cannot modify record_pdf_path once set';
    END IF;

    -- Block every other column change on a completed row
    IF NEW.tenant_slug           IS DISTINCT FROM OLD.tenant_slug
    OR NEW.load_ref              IS DISTINCT FROM OLD.load_ref
    OR NEW.vetting_log_id        IS DISTINCT FROM OLD.vetting_log_id
    OR NEW.dot_number            IS DISTINCT FROM OLD.dot_number
    OR NEW.carrier_name          IS DISTINCT FROM OLD.carrier_name
    OR NEW.driver_name           IS DISTINCT FROM OLD.driver_name
    OR NEW.driver_cell           IS DISTINCT FROM OLD.driver_cell
    OR NEW.driver_cell_line_type IS DISTINCT FROM OLD.driver_cell_line_type
    OR NEW.tractor_vin           IS DISTINCT FROM OLD.tractor_vin
    OR NEW.tractor_unit          IS DISTINCT FROM OLD.tractor_unit
    OR NEW.trailer_number        IS DISTINCT FROM OLD.trailer_number
    OR NEW.vin_decode            IS DISTINCT FROM OLD.vin_decode
    OR NEW.vin_valid             IS DISTINCT FROM OLD.vin_valid
    OR NEW.checkin_token         IS DISTINCT FROM OLD.checkin_token
    OR NEW.checkin_status        IS DISTINCT FROM OLD.checkin_status
    OR NEW.checkin_expires_at    IS DISTINCT FROM OLD.checkin_expires_at
    OR NEW.checkin_lat           IS DISTINCT FROM OLD.checkin_lat
    OR NEW.checkin_lng           IS DISTINCT FROM OLD.checkin_lng
    OR NEW.checkin_distance_mi   IS DISTINCT FROM OLD.checkin_distance_mi
    OR NEW.checkin_name_confirmed IS DISTINCT FROM OLD.checkin_name_confirmed
    OR NEW.checkin_completed_at  IS DISTINCT FROM OLD.checkin_completed_at
    OR NEW.pickup_address        IS DISTINCT FROM OLD.pickup_address
    OR NEW.pickup_lat            IS DISTINCT FROM OLD.pickup_lat
    OR NEW.pickup_lng            IS DISTINCT FROM OLD.pickup_lng
    OR NEW.created_at            IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'Completed pickup verification is immutable (re-check-in creates a new row)';
    END IF;
  END IF;

  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_pickup_verification_immutability ON pickup_verifications;
CREATE TRIGGER trg_pickup_verification_immutability
  BEFORE UPDATE ON pickup_verifications
  FOR EACH ROW
  EXECUTE FUNCTION pickup_verification_immutability();
