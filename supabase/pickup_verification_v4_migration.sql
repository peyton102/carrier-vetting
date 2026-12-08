-- Pickup Verification — Step 6 migration (pickup_number + redo link)
-- Run manually in Supabase SQL editor after v3b.
-- Re-runnable.
--
-- Adds:
--   1. pickup_number column — dispatcher enters it, masked until passed
--   2. replaces_id — NEW row points to OLD row it replaces (avoids writing to frozen rows)
--   3. Update immutability trigger to include both new columns

-- ── 1. Add columns ────────────────────────────────────────────────────────────
ALTER TABLE pickup_verifications
  ADD COLUMN IF NOT EXISTS pickup_number text,
  ADD COLUMN IF NOT EXISTS replaces_id uuid REFERENCES pickup_verifications(id);

-- Drop the old column if it exists from a prior migration attempt
ALTER TABLE pickup_verifications
  DROP COLUMN IF EXISTS replaced_by_id;

CREATE INDEX IF NOT EXISTS idx_pv_replaces ON pickup_verifications(replaces_id);

-- ── 2. Update immutability trigger to include new columns ─────────────────────
CREATE OR REPLACE FUNCTION pickup_verification_immutability()
RETURNS trigger AS $$
BEGIN
  IF OLD.checkin_status IN ('passed', 'failed') THEN
    -- Row is completed — block everything except one-time record writes.
    IF OLD.record_hash IS NOT NULL AND NEW.record_hash IS DISTINCT FROM OLD.record_hash THEN
      RAISE EXCEPTION 'Cannot modify record_hash once set';
    END IF;
    IF OLD.record_pdf_path IS NOT NULL AND NEW.record_pdf_path IS DISTINCT FROM OLD.record_pdf_path THEN
      RAISE EXCEPTION 'Cannot modify record_pdf_path once set';
    END IF;

    -- Block every other column change on a completed row
    IF NEW.tenant_slug              IS DISTINCT FROM OLD.tenant_slug
    OR NEW.load_ref                 IS DISTINCT FROM OLD.load_ref
    OR NEW.vetting_log_id           IS DISTINCT FROM OLD.vetting_log_id
    OR NEW.dot_number               IS DISTINCT FROM OLD.dot_number
    OR NEW.carrier_name             IS DISTINCT FROM OLD.carrier_name
    OR NEW.driver_name              IS DISTINCT FROM OLD.driver_name
    OR NEW.driver_cell              IS DISTINCT FROM OLD.driver_cell
    OR NEW.driver_cell_line_type    IS DISTINCT FROM OLD.driver_cell_line_type
    OR NEW.tractor_vin              IS DISTINCT FROM OLD.tractor_vin
    OR NEW.tractor_unit             IS DISTINCT FROM OLD.tractor_unit
    OR NEW.trailer_number           IS DISTINCT FROM OLD.trailer_number
    OR NEW.vin_decode               IS DISTINCT FROM OLD.vin_decode
    OR NEW.vin_valid                IS DISTINCT FROM OLD.vin_valid
    OR NEW.checkin_token            IS DISTINCT FROM OLD.checkin_token
    OR NEW.checkin_status           IS DISTINCT FROM OLD.checkin_status
    OR NEW.checkin_expires_at       IS DISTINCT FROM OLD.checkin_expires_at
    OR NEW.checkin_lat              IS DISTINCT FROM OLD.checkin_lat
    OR NEW.checkin_lng              IS DISTINCT FROM OLD.checkin_lng
    OR NEW.checkin_distance_mi      IS DISTINCT FROM OLD.checkin_distance_mi
    OR NEW.checkin_name_confirmed   IS DISTINCT FROM OLD.checkin_name_confirmed
    OR NEW.checkin_completed_at     IS DISTINCT FROM OLD.checkin_completed_at
    OR NEW.location_confirmed_at    IS DISTINCT FROM OLD.location_confirmed_at
    OR NEW.pickup_address           IS DISTINCT FROM OLD.pickup_address
    OR NEW.pickup_lat               IS DISTINCT FROM OLD.pickup_lat
    OR NEW.pickup_lng               IS DISTINCT FROM OLD.pickup_lng
    OR NEW.pickup_number            IS DISTINCT FROM OLD.pickup_number
    OR NEW.replaces_id              IS DISTINCT FROM OLD.replaces_id
    OR NEW.created_at               IS DISTINCT FROM OLD.created_at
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
