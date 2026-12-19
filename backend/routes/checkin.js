// ── Driver Check-In routes (PUBLIC — no auth) ────────────────────────────────
// Token-based: driver opens a link texted by the dispatcher.
// Security:
//   - Token expires after pickup_checkin_expiry_hours (default 24h)
//   - Rate-limited: max 10 attempts per token per 15 minutes
//   - One completed submission per token (passed/failed is final)
//   - Re-check-in = dispatcher creates a new verification (new token)
//
// Check-in flow:
//   1. Driver confirms location (inside geofence) → location_confirmed_at set,
//      status stays 'pending' so photos can still be inserted.
//   2. Driver uploads all 4 required photos (cdl, cab_door, license_plate, trailer).
//      Photos are uploaded to the backend, resized (max 1600px, JPEG 80%), and
//      the original's SHA-256 is recorded for tamper-evidence.
//   3. After 4th photo → auto-transition to 'passed', checkin_completed_at set.
//   - Outside geofence → stays 'pending', attempt logged, driver told to retry.
//   - 'failed' only by dispatcher action or name mismatch flag.
//
// Mounted BEFORE requireAuth in server.js.

import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { randomUUID, createHash } from 'crypto';
import sharp from 'sharp';
import { distanceMiles } from '../lib/geocode.js';
import { fetchSettings } from '../lib/settings.js';
import { finalizeRecord } from '../lib/pickup_finalize.js';

const PHOTO_BUCKET   = 'pickup-verification-photos';
const ALLOWED_PHOTO_TYPES = new Set(['cdl', 'cab_door', 'license_plate', 'trailer']);
const REQUIRED_PHOTO_COUNT = 4;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // 10 MB raw upload limit
const RESIZE_MAX_PX   = 1600;
const JPEG_QUALITY     = 80;

const router = express.Router();

function getSupabase() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

// ── In-memory rate limiter (per token) ───────────────────────────────────────
const RATE_WINDOW_MS = 15 * 60 * 1000;  // 15 minutes
const RATE_MAX       = 10;               // max attempts per window
const rateBuckets    = new Map();        // token → { count, resetAt }

function rateCheck(token) {
  const now = Date.now();
  let bucket = rateBuckets.get(token);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(token, bucket);
  }
  bucket.count++;
  return bucket.count <= RATE_MAX;
}

// Periodic cleanup of expired buckets (every 5 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [token, bucket] of rateBuckets) {
    if (now > bucket.resetAt) rateBuckets.delete(token);
  }
}, 5 * 60 * 1000).unref();

// ── Helper: load verification by token with common guards ────────────────────
async function loadByToken(token, res) {
  if (!token || token.length < 30) {
    res.status(400).json({ error: 'Invalid check-in link' });
    return null;
  }

  if (!rateCheck(token)) {
    res.status(429).json({ error: 'Too many attempts — try again later' });
    return null;
  }

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('pickup_verifications')
    .select('*')
    .eq('checkin_token', token)
    .single();

  if (error || !data) {
    res.status(404).json({ error: 'Check-in link not found' });
    return null;
  }

  // Expire if past deadline (auto-transition pending → expired)
  if (data.checkin_status === 'pending' && new Date(data.checkin_expires_at) < new Date()) {
    supabase
      .from('pickup_verifications')
      .update({ checkin_status: 'expired' })
      .eq('id', data.id)
      .eq('checkin_status', 'pending')
      .then(({ error: upErr }) => { if (upErr) console.warn('[CHECKIN] Auto-expire failed:', upErr.message); });
    res.status(410).json({ error: 'This check-in link has expired — contact your dispatcher for a new one' });
    return null;
  }

  if (data.checkin_status !== 'pending') {
    const msgs = {
      passed:  'Check-in already completed successfully',
      failed:  'Check-in already completed (failed) — contact your dispatcher for a new link',
      expired: 'This check-in link has expired — contact your dispatcher for a new one',
    };
    res.status(410).json({ error: msgs[data.checkin_status] || 'Check-in is no longer available' });
    return null;
  }

  return data;
}

// ── Helper: check if all 4 photos exist, auto-pass if location also confirmed ─
async function tryAutoPass(supabase, verificationId) {
  // Count distinct photo types
  const { data: photos } = await supabase
    .from('pickup_verification_photos')
    .select('photo_type')
    .eq('verification_id', verificationId);

  const types = new Set((photos ?? []).map(p => p.photo_type));
  if (types.size < REQUIRED_PHOTO_COUNT) return false;

  // Check location is confirmed
  const { data: pv } = await supabase
    .from('pickup_verifications')
    .select('location_confirmed_at, checkin_status')
    .eq('id', verificationId)
    .single();

  if (!pv || !pv.location_confirmed_at || pv.checkin_status !== 'pending') return false;

  // All conditions met — transition to passed
  const { error } = await supabase
    .from('pickup_verifications')
    .update({
      checkin_status:       'passed',
      checkin_completed_at: new Date().toISOString(),
    })
    .eq('id', verificationId)
    .eq('checkin_status', 'pending');

  if (error) {
    console.warn('[CHECKIN] Auto-pass failed:', error.message);
    return false;
  }

  // Auto-generate the immutable load record (non-blocking — don't fail the check-in)
  try {
    const { data: fullPv } = await supabase
      .from('pickup_verifications')
      .select('*')
      .eq('id', verificationId)
      .single();
    if (fullPv && !fullPv.record_hash) {
      await finalizeRecord(supabase, fullPv);
    }
  } catch (e) {
    console.warn('[CHECKIN] Auto-finalize failed (non-blocking):', e.message);
  }

  return true;
}

// ── GET /api/checkin/:token — driver loads the check-in page ─────────────────
router.get('/:token', async (req, res, next) => {
  try {
    const data = await loadByToken(req.params.token, res);
    if (!data) return;

    // Count uploaded photos so the UI knows which ones are done
    const supabase = getSupabase();
    const { data: photos } = await supabase
      .from('pickup_verification_photos')
      .select('photo_type')
      .eq('verification_id', data.id);

    const uploadedTypes = (photos ?? []).map(p => p.photo_type);

    res.json({
      driverName:          data.driver_name,
      carrierName:         data.carrier_name,
      loadRef:             data.load_ref,
      tractorUnit:         data.tractor_unit,
      trailerNumber:       data.trailer_number,
      hasPickupAddress:    !!(data.pickup_lat && data.pickup_lng),
      locationConfirmed:   !!data.location_confirmed_at,
      uploadedPhotoTypes:  uploadedTypes,
    });
  } catch (e) { next(e); }
});

// ── POST /api/checkin/:token/submit — driver confirms location ──────────────
// Inside geofence → records location, sets location_confirmed_at, stays 'pending'.
// Outside geofence → stays 'pending', attempt logged, driver told to retry.
// If all 4 photos already uploaded → auto-transitions to 'passed'.
router.post('/:token/submit', async (req, res, next) => {
  try {
    const data = await loadByToken(req.params.token, res);
    if (!data) return;

    // If location already confirmed, don't allow re-submit
    if (data.location_confirmed_at) {
      return res.status(409).json({ error: 'Location already confirmed — please upload your photos' });
    }

    const { lat, lng, confirmedName } = req.body;

    if (lat == null || lng == null) {
      return res.status(400).json({ error: 'Location is required — please allow location access and try again' });
    }
    if (!confirmedName || typeof confirmedName !== 'string' || !confirmedName.trim()) {
      return res.status(400).json({ error: 'Name confirmation is required' });
    }

    const driverLat = parseFloat(lat);
    const driverLng = parseFloat(lng);
    if (isNaN(driverLat) || isNaN(driverLng) || Math.abs(driverLat) > 90 || Math.abs(driverLng) > 180) {
      return res.status(400).json({ error: 'Invalid location coordinates' });
    }

    // Calculate distance if we have pickup coordinates
    let distance = null;
    const hasPickupCoords = data.pickup_lat != null && data.pickup_lng != null;
    if (hasPickupCoords) {
      distance = Math.round(distanceMiles(driverLat, driverLng, data.pickup_lat, data.pickup_lng) * 100) / 100;
    }

    // Check name mismatch (case-insensitive)
    const nameMismatch = confirmedName.trim().toLowerCase() !== data.driver_name.trim().toLowerCase();

    // Fetch geofence setting
    const cfg = await fetchSettings(data.tenant_slug);
    const geofenceMiles = parseFloat(cfg.pickupGeofenceMiles) || 5;

    // Determine result
    const withinGeofence = !hasPickupCoords || distance <= geofenceMiles;
    let attemptResult;
    if (nameMismatch) attemptResult = 'name_mismatch';
    else if (!withinGeofence) attemptResult = 'outside_geofence';
    else attemptResult = 'passed';

    const supabase = getSupabase();

    // Log the attempt
    await supabase
      .from('pickup_checkin_attempts')
      .insert({
        verification_id: data.id,
        lat:             driverLat,
        lng:             driverLng,
        distance_mi:     distance,
        name_entered:    confirmedName.trim(),
        name_mismatch:   nameMismatch,
        result:          attemptResult,
      });

    // Inside geofence + name matches → confirm location, stay pending for photos
    if (attemptResult === 'passed') {
      const { error: upErr } = await supabase
        .from('pickup_verifications')
        .update({
          checkin_lat:            driverLat,
          checkin_lng:            driverLng,
          checkin_distance_mi:    distance,
          checkin_name_confirmed: confirmedName.trim(),
          location_confirmed_at:  new Date().toISOString(),
        })
        .eq('id', data.id)
        .eq('checkin_status', 'pending');

      if (upErr) throw upErr;

      // Check if photos were somehow already uploaded (edge case)
      const autoPassed = await tryAutoPass(supabase, data.id);

      return res.json({
        status:            autoPassed ? 'passed' : 'location_confirmed',
        message:           autoPassed
          ? 'Check-in complete — your dispatcher has been notified'
          : 'Location confirmed — please upload your photos to complete check-in',
        distance:          hasPickupCoords ? distance : null,
        geofenceMiles:     hasPickupCoords ? geofenceMiles : null,
      });
    }

    // Outside geofence or name mismatch — stay pending
    if (nameMismatch) {
      return res.json({
        status:  'pending',
        reason:  'name_mismatch',
        message: 'The name you entered does not match our records. Your dispatcher has been notified.',
      });
    }

    // Outside geofence
    res.json({
      status:  'pending',
      reason:  'outside_geofence',
      message: `You are ${distance} miles from the pickup location. Please try again when you arrive (must be within ${geofenceMiles} miles).`,
      distance,
      geofenceMiles,
    });
  } catch (e) { next(e); }
});

// ── POST /api/checkin/:token/upload — upload a photo (server-side resize) ────
// Accepts raw image body (Content-Type: image/*). Resizes to max 1600px long
// side, JPEG quality 80. Computes SHA-256 of the original before resize.
// After storing, checks if all 4 photos are present + location confirmed → auto-pass.
router.post('/:token/upload', async (req, res, next) => {
  try {
    const data = await loadByToken(req.params.token, res);
    if (!data) return;

    const photoType = req.query.photoType || req.headers['x-photo-type'];

    if (!photoType || !ALLOWED_PHOTO_TYPES.has(photoType)) {
      return res.status(400).json({
        error: `Invalid photo type. Allowed: ${[...ALLOWED_PHOTO_TYPES].join(', ')}`,
      });
    }

    const supabase = getSupabase();

    // Check if this photo type already exists for this verification
    const { data: existing } = await supabase
      .from('pickup_verification_photos')
      .select('id')
      .eq('verification_id', data.id)
      .eq('photo_type', photoType)
      .maybeSingle();

    if (existing) {
      return res.status(409).json({ error: `A ${photoType} photo has already been uploaded` });
    }

    // Read the raw body
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      totalBytes += chunk.length;
      if (totalBytes > MAX_PHOTO_BYTES) {
        return res.status(413).json({ error: 'Photo must be under 10 MB' });
      }
      chunks.push(chunk);
    }
    const rawBuffer = Buffer.concat(chunks);

    if (rawBuffer.length === 0) {
      return res.status(400).json({ error: 'No photo data received' });
    }

    // SHA-256 of the original (before resize)
    const originalSha256 = createHash('sha256').update(rawBuffer).digest('hex');

    // Resize: max 1600px on the long side, JPEG quality 80
    const resized = await sharp(rawBuffer)
      .rotate() // auto-orient from EXIF
      .resize(RESIZE_MAX_PX, RESIZE_MAX_PX, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer();

    // Build storage path
    const fileId = randomUUID();
    const storagePath = `${data.tenant_slug}/${data.id}/${photoType}_${fileId}.jpg`;

    // Upload to Supabase Storage
    const { error: upErr } = await supabase.storage
      .from(PHOTO_BUCKET)
      .upload(storagePath, resized, { contentType: 'image/jpeg', upsert: false });

    if (upErr) throw upErr;

    // Insert photo row with original_sha256
    const { error: insertErr } = await supabase
      .from('pickup_verification_photos')
      .insert({
        verification_id:   data.id,
        photo_type:        photoType,
        storage_path:      storagePath,
        original_filename: `${photoType}.jpg`,
        original_sha256:   originalSha256,
      });

    if (insertErr) throw insertErr;

    // Check if all 4 photos + location → auto-pass
    const passed = await tryAutoPass(supabase, data.id);

    // Count current photos
    const { data: photos } = await supabase
      .from('pickup_verification_photos')
      .select('photo_type')
      .eq('verification_id', data.id);
    const uploaded = (photos ?? []).map(p => p.photo_type);

    res.json({
      status:              passed ? 'passed' : 'pending',
      photoType,
      originalSha256,
      uploadedPhotoTypes:  uploaded,
      locationConfirmed:   !!data.location_confirmed_at,
      allPhotosUploaded:   uploaded.length >= REQUIRED_PHOTO_COUNT,
      message:             passed
        ? 'Check-in complete — your dispatcher has been notified'
        : `${REQUIRED_PHOTO_COUNT - uploaded.length} photo(s) remaining`,
    });
  } catch (e) { next(e); }
});

// ── POST /api/checkin/:token/complete — called after each photo upload ───────
// Legacy endpoint kept for backwards compatibility. Now the /upload endpoint
// does the auto-pass check itself, but older clients may still call /complete.
router.post('/:token/complete', async (req, res, next) => {
  try {
    const data = await loadByToken(req.params.token, res);
    if (!data) return;

    const supabase = getSupabase();
    const passed = await tryAutoPass(supabase, data.id);

    // Count current photos
    const { data: photos } = await supabase
      .from('pickup_verification_photos')
      .select('photo_type')
      .eq('verification_id', data.id);
    const uploaded = (photos ?? []).map(p => p.photo_type);

    res.json({
      status:              passed ? 'passed' : 'pending',
      uploadedPhotoTypes:  uploaded,
      locationConfirmed:   !!data.location_confirmed_at,
      allPhotosUploaded:   uploaded.length >= REQUIRED_PHOTO_COUNT,
      message:             passed
        ? 'Check-in complete — your dispatcher has been notified'
        : `${REQUIRED_PHOTO_COUNT - uploaded.length} photo(s) remaining`,
    });
  } catch (e) { next(e); }
});

export default router;
