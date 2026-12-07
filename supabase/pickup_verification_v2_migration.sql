-- Pickup Verification — Step 2 migration
-- Run manually in Supabase SQL editor after pickup_verification_schema.sql.
-- Re-runnable: DROP … IF EXISTS before CREATE.
--
-- Adds:
--   1. BEFORE DELETE on pickup_verifications: block delete of completed rows
--   2. BEFORE INSERT on pickup_verification_photos: block photo add once parent is passed/failed
--   3. BEFORE DELETE on pickup_verification_photos: block photo delete once parent is passed/failed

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
