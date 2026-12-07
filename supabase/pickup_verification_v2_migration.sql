-- Pickup Verification — Step 2 migration
-- Run manually in Supabase SQL editor after pickup_verification_schema.sql.
-- Re-runnable: DROP … IF EXISTS before CREATE.
--
-- Adds:
--   1. BEFORE DELETE on pickup_verifications: block delete of completed rows
--   2. BEFORE INSERT on pickup_verification_photos: block photo add once parent is passed/failed
--   3. BEFORE DELETE on pickup_verification_photos: block photo delete once parent is passed/failed
--   4. pickup_checkin_attempts table: logs every driver check-in attempt

-- ── 1. Block DELETE on completed pickup_verifications ─────────────────────────
CREATE OR REPLACE FUNCTION pickup_verification_no_delete()
RETURNS trigger AS $$
BEGIN
  IF OLD.checkin_status IN ('passed', 'failed') THEN
    RAISE EXCEPTION 'Cannot delete a completed pickup verification (status: %)', OLD.checkin_status;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_pickup_verification_no_delete ON pickup_verifications;
CREATE TRIGGER trg_pickup_verification_no_delete
  BEFORE DELETE ON pickup_verifications
  FOR EACH ROW
  EXECUTE FUNCTION pickup_verification_no_delete();

-- ── 2. Lock photos once parent verification is passed/failed ─────────────────
-- Block INSERT of new photos on a completed parent.
CREATE OR REPLACE FUNCTION pickup_photo_lock_insert()
RETURNS trigger AS $$
DECLARE
  parent_status text;
BEGIN
  SELECT checkin_status INTO parent_status
  FROM pickup_verifications
  WHERE id = NEW.verification_id;

  IF parent_status IN ('passed', 'failed') THEN
    RAISE EXCEPTION 'Cannot add photos to a completed pickup verification (status: %)', parent_status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_pickup_photo_lock_insert ON pickup_verification_photos;
CREATE TRIGGER trg_pickup_photo_lock_insert
  BEFORE INSERT ON pickup_verification_photos
  FOR EACH ROW
  EXECUTE FUNCTION pickup_photo_lock_insert();

-- Block DELETE of photos on a completed parent.
CREATE OR REPLACE FUNCTION pickup_photo_lock_delete()
RETURNS trigger AS $$
DECLARE
  parent_status text;
BEGIN
  SELECT checkin_status INTO parent_status
  FROM pickup_verifications
  WHERE id = OLD.verification_id;

  IF parent_status IN ('passed', 'failed') THEN
    RAISE EXCEPTION 'Cannot delete photos from a completed pickup verification (status: %)', parent_status;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_pickup_photo_lock_delete ON pickup_verification_photos;
CREATE TRIGGER trg_pickup_photo_lock_delete
  BEFORE DELETE ON pickup_verification_photos
  FOR EACH ROW
  EXECUTE FUNCTION pickup_photo_lock_delete();

-- ── 3. pickup_checkin_attempts — logs every driver check-in attempt ───────────
CREATE TABLE IF NOT EXISTS pickup_checkin_attempts (
  id              uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  verification_id uuid NOT NULL REFERENCES pickup_verifications(id) ON DELETE CASCADE,
  lat             double precision NOT NULL,
  lng             double precision NOT NULL,
  distance_mi     double precision,          -- null if no pickup coords on file
  name_entered    text NOT NULL,
  name_mismatch   boolean NOT NULL DEFAULT false,
  result          text NOT NULL CHECK (result IN ('passed', 'outside_geofence', 'name_mismatch')),
  attempted_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_checkin_attempts_verification
  ON pickup_checkin_attempts(verification_id);

-- RLS: tenant isolation via parent join
ALTER TABLE pickup_checkin_attempts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pickup_checkin_attempts_tenant_read ON pickup_checkin_attempts;
CREATE POLICY pickup_checkin_attempts_tenant_read ON pickup_checkin_attempts
  FOR SELECT USING (
    verification_id IN (
      SELECT id FROM pickup_verifications
      WHERE tenant_slug = current_setting('request.jwt.claims', true)::json->>'tenant'
    )
  );
