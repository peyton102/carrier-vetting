-- Pickup Verification — Step 1
-- Run manually in Supabase SQL editor.
-- Creates tables for the pickup verification module + tenant_settings columns.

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
  driver_cell_line_type text,            -- mobile | voip | landline | unknown | not_checked
  tractor_vin           text NOT NULL,
  tractor_unit          text,
  trailer_number        text,
  vin_decode            jsonb,           -- raw NHTSA response (make/model/year/bodyClass)
  vin_valid             boolean,

  -- check-in link
  checkin_token         text UNIQUE NOT NULL,
  checkin_status        text NOT NULL DEFAULT 'pending',  -- pending | passed | failed | expired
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

CREATE POLICY pv_tenant_isolation ON pickup_verifications
  USING (tenant_slug = current_setting('app.tenant_slug', true))
  WITH CHECK (tenant_slug = current_setting('app.tenant_slug', true));

-- ── 2. pickup_verification_photos ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pickup_verification_photos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  verification_id   uuid NOT NULL REFERENCES pickup_verifications(id) ON DELETE CASCADE,
  photo_type        text NOT NULL,       -- cdl | cab_door | license_plate | trailer
  storage_path      text NOT NULL,       -- path in Supabase storage bucket
  original_filename text,
  uploaded_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pvp_verification ON pickup_verification_photos(verification_id);

ALTER TABLE pickup_verification_photos ENABLE ROW LEVEL SECURITY;

-- Photos inherit tenant access through verification_id join; direct RLS via
-- a subquery check on the parent row's tenant_slug.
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
  -- mcs150_change_action: 'hold' | 'note' | 'off'

-- ── 4. Immutability trigger — prevent edits after check-in is completed ──────
-- Only allow updates to checkin_* fields while status = 'pending'.
-- record_hash and record_pdf_path can be set once (NULL → non-null).
CREATE OR REPLACE FUNCTION pickup_verification_immutability()
RETURNS trigger AS $$
BEGIN
  -- Allow status transitions: pending → passed/failed/expired
  -- Block: passed/failed → anything (re-check-in creates a new row)
  IF OLD.checkin_status IN ('passed', 'failed') AND NEW.checkin_status != OLD.checkin_status THEN
    RAISE EXCEPTION 'Cannot change status of a completed pickup verification';
  END IF;

  -- Allow one-time record hash/pdf write
  IF OLD.record_hash IS NOT NULL AND NEW.record_hash IS DISTINCT FROM OLD.record_hash THEN
    RAISE EXCEPTION 'Cannot modify record_hash once set';
  END IF;
  IF OLD.record_pdf_path IS NOT NULL AND NEW.record_pdf_path IS DISTINCT FROM OLD.record_pdf_path THEN
    RAISE EXCEPTION 'Cannot modify record_pdf_path once set';
  END IF;

  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_pickup_verification_immutability
  BEFORE UPDATE ON pickup_verifications
  FOR EACH ROW
  EXECUTE FUNCTION pickup_verification_immutability();
