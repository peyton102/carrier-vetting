// ── Driver Check-In routes (PUBLIC — no auth) ────────────────────────────────
// Token-based: driver opens a link texted by the dispatcher.
// Security:
//   - Token expires after pickup_checkin_expiry_hours (default 24h)
//   - Rate-limited: max 10 attempts per token per 15 minutes
//   - One completed submission per token (passed/failed is final)
//   - Re-check-in = dispatcher creates a new verification (new token)
//
// Check-in result logic:
//   - Inside geofence → 'passed'
//   - Outside geofence → stays 'pending', attempt logged, driver told to try again
//   - 'failed' only by dispatcher action or name mismatch flag
//
// Mounted BEFORE requireAuth in server.js.

import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { distanceMiles } from '../lib/geocode.js';
import { fetchSettings } from '../lib/settings.js';

const PHOTO_BUCKET   = 'pickup-verification-photos';
const SIGNED_UPLOAD_SECS = 300;   // 5 minutes to complete the upload
const ALLOWED_PHOTO_TYPES = new Set(['cdl', 'cab_door', 'license_plate', 'trailer']);
const MAX_PHOTO_SIZE = 10 * 1024 * 1024; // 10 MB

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

// ── GET /api/checkin/:token — driver loads the check-in page ─────────────────
// Returns just the info the driver needs to see: their name, carrier, load ref.
// No sensitive data (no tenant slug, no VIN, no full DB row).
router.get('/:token', async (req, res, next) => {
  try {
    const data = await loadByToken(req.params.token, res);
    if (!data) return; // response already sent

    res.json({
      driverName:    data.driver_name,
      carrierName:   data.carrier_name,
      loadRef:       data.load_ref,
      tractorUnit:   data.tractor_unit,
      trailerNumber: data.trailer_number,
      hasPickupAddress: !!(data.pickup_lat && data.pickup_lng),
    });
  } catch (e) { next(e); }
});

// ── POST /api/checkin/:token/submit — driver submits check-in ────────────────
// Receives: { lat, lng, confirmedName }
// Inside geofence → 'passed'. Outside → stays 'pending', attempt logged.
// Name mismatch → flagged in attempt, stays 'pending' (dispatcher decides).
router.post('/:token/submit', async (req, res, next) => {
  try {
    const data = await loadByToken(req.params.token, res);
    if (!data) return;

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

    // Only mark 'passed' if within geofence AND name matches
    if (attemptResult === 'passed') {
      const { error: upErr } = await supabase
        .from('pickup_verifications')
        .update({
          checkin_status:        'passed',
          checkin_lat:           driverLat,
          checkin_lng:           driverLng,
          checkin_distance_mi:   distance,
          checkin_name_confirmed: confirmedName.trim(),
          checkin_completed_at:  new Date().toISOString(),
        })
        .eq('id', data.id)
        .eq('checkin_status', 'pending');

      if (upErr) throw upErr;

      return res.json({
        status:  'passed',
        message: 'Check-in successful — your dispatcher has been notified',
        distance: hasPickupCoords ? distance : null,
        geofenceMiles: hasPickupCoords ? geofenceMiles : null,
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

// ── POST /api/checkin/:token/upload — get a signed upload URL for a photo ────
// Driver's browser uploads directly to Supabase Storage via the signed URL.
// Only allowed while verification is 'pending' (photos lock on pass/fail via trigger).
// Returns: { signedUrl, photoType, storagePath }
router.post('/:token/upload', async (req, res, next) => {
  try {
    const data = await loadByToken(req.params.token, res);
    if (!data) return;

    const { photoType } = req.body;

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

    // Build storage path: {tenant}/{verification_id}/{type}_{uuid}.jpg
    const fileId = randomUUID();
    const storagePath = `${data.tenant_slug}/${data.id}/${photoType}_${fileId}.jpg`;

    // Create signed upload URL
    const { data: signed, error: signErr } = await supabase.storage
      .from(PHOTO_BUCKET)
      .createSignedUploadUrl(storagePath);

    if (signErr) throw signErr;

    // Pre-register the photo row (storage_path set, file not yet uploaded)
    const { error: insertErr } = await supabase
      .from('pickup_verification_photos')
      .insert({
        verification_id:   data.id,
        photo_type:        photoType,
        storage_path:      storagePath,
        original_filename: `${photoType}.jpg`,
      });

    if (insertErr) throw insertErr;

    res.json({
      signedUrl:   signed.signedUrl,
      token:       signed.token,
      path:        signed.path,
      photoType,
      storagePath,
    });
  } catch (e) { next(e); }
});

export default router;
