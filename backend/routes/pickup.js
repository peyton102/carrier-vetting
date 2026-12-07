// ── Pickup Verification routes ────────────────────────────────────────────────
// Step 1: dispatcher creates a verification (driver/equipment info),
//         VIN is decoded via NHTSA, phone line type is checked via Twilio.
//         Check-in token is generated for later driver check-in (Step 2).
//
// All routes require auth (mounted under /api which has requireAuth).

import express from 'express';
import { randomUUID } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { decodeVin } from '../lib/nhtsa.js';
import { checkLineType } from '../lib/twilio_lookup.js';
import { geocodeAddress } from '../lib/geocode.js';
import { fetchSettings } from '../lib/settings.js';

const router = express.Router();

function getSupabase() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

// ── POST /api/pickup — create a new pickup verification ─────────────────────
router.post('/', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const {
      loadRef, vettingLogId, dotNumber, carrierName,
      driverName, driverCell, tractorVin, tractorUnit,
      trailerNumber, pickupAddress,
    } = req.body;

    // Required fields
    if (!loadRef?.trim())     return res.status(400).json({ error: 'loadRef is required' });
    if (!dotNumber?.trim())   return res.status(400).json({ error: 'dotNumber is required' });
    if (!driverName?.trim())  return res.status(400).json({ error: 'driverName is required' });
    if (!driverCell?.trim())  return res.status(400).json({ error: 'driverCell is required' });
    if (!tractorVin?.trim())  return res.status(400).json({ error: 'tractorVin is required' });

    // If vettingLogId provided, verify it belongs to this tenant
    const supabase = getSupabase();
    if (vettingLogId) {
      const { data: logRow, error: logErr } = await supabase
        .from('vetting_logs')
        .select('id')
        .eq('id', vettingLogId)
        .eq('tenant_id', tenant)
        .maybeSingle();
      if (logErr || !logRow) {
        return res.status(400).json({ error: 'Vetting log not found for this tenant' });
      }
    }

    // Run VIN decode, phone line type check, and address geocode in parallel
    const [vinResult, lineResult, geoResult] = await Promise.all([
      decodeVin(tractorVin),
      checkLineType(driverCell),
      geocodeAddress(pickupAddress),
    ]);

    // Fetch settings for expiry
    const cfg = await fetchSettings(tenant);
    const expiryHours = parseInt(cfg.pickupCheckinExpiryHours, 10) || 24;

    const checkinToken = randomUUID();
    const checkinExpiresAt = new Date(Date.now() + expiryHours * 60 * 60 * 1000).toISOString();

    const row = {
      tenant_slug:           tenant,
      load_ref:              loadRef.trim(),
      vetting_log_id:        vettingLogId || null,
      dot_number:            String(dotNumber).replace(/\D/g, ''),
      carrier_name:          carrierName || null,
      driver_name:           driverName.trim(),
      driver_cell:           driverCell.trim(),
      driver_cell_line_type: lineResult.lineType,
      tractor_vin:           tractorVin.trim().toUpperCase(),
      tractor_unit:          tractorUnit?.trim() || null,
      trailer_number:        trailerNumber?.trim() || null,
      vin_decode:            vinResult,
      vin_valid:             vinResult.valid,
      checkin_token:         checkinToken,
      checkin_status:        'pending',
      checkin_expires_at:    checkinExpiresAt,
      pickup_address:        pickupAddress?.trim() || null,
      pickup_lat:            geoResult?.lat ?? null,
      pickup_lng:            geoResult?.lng ?? null,
    };

    const { data, error: insertErr } = await supabase
      .from('pickup_verifications')
      .insert(row)
      .select('id, checkin_token, checkin_expires_at, checkin_status, created_at')
      .single();

    if (insertErr) throw insertErr;

    res.json({
      id:               data.id,
      checkinToken:     data.checkin_token,
      checkinExpiresAt: data.checkin_expires_at,
      checkinStatus:    data.checkin_status,
      createdAt:        data.created_at,
      vinDecode:        vinResult,
      lineType:         lineResult,
    });
  } catch (e) { next(e); }
});

// ── GET /api/pickup — list verifications for this tenant ─────────────────────
router.get('/', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    const { data, error } = await supabase
      .from('pickup_verifications')
      .select(`
        id, load_ref, dot_number, carrier_name,
        driver_name, driver_cell, driver_cell_line_type,
        tractor_vin, tractor_unit, trailer_number,
        vin_decode, vin_valid,
        checkin_token, checkin_status, checkin_expires_at,
        checkin_completed_at, checkin_distance_mi,
        pickup_address, created_at, updated_at
      `)
      .eq('tenant_slug', tenant)
      .order('created_at', { ascending: false })
      .limit(200);

    if (error) throw error;
    res.json(data);
  } catch (e) { next(e); }
});

// ── GET /api/pickup/:id — single verification detail ─────────────────────────
router.get('/:id', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    const { data, error } = await supabase
      .from('pickup_verifications')
      .select('*')
      .eq('id', req.params.id)
      .eq('tenant_slug', tenant)
      .single();

    if (error || !data) return res.status(404).json({ error: 'Verification not found' });

    // Include photos
    const { data: photos } = await supabase
      .from('pickup_verification_photos')
      .select('id, photo_type, storage_path, uploaded_at')
      .eq('verification_id', data.id);

    res.json({ ...data, photos: photos ?? [] });
  } catch (e) { next(e); }
});

const PHOTO_BUCKET    = 'pickup-verification-photos';
const SIGNED_DL_SECS  = 3600; // 1 hour

// ── GET /api/pickup/:id/photos/:photoId/url — signed download URL ───────────
router.get('/:id/photos/:photoId/url', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    // Verify verification belongs to this tenant
    const { data: pv, error: pvErr } = await supabase
      .from('pickup_verifications')
      .select('id')
      .eq('id', req.params.id)
      .eq('tenant_slug', tenant)
      .single();

    if (pvErr || !pv) return res.status(404).json({ error: 'Verification not found' });

    // Get the photo row
    const { data: photo, error: phErr } = await supabase
      .from('pickup_verification_photos')
      .select('storage_path')
      .eq('id', req.params.photoId)
      .eq('verification_id', pv.id)
      .single();

    if (phErr || !photo) return res.status(404).json({ error: 'Photo not found' });

    // Generate signed download URL
    const { data: signed, error: signErr } = await supabase.storage
      .from(PHOTO_BUCKET)
      .createSignedUrl(photo.storage_path, SIGNED_DL_SECS);

    if (signErr) throw signErr;

    res.json({ signedUrl: signed.signedUrl });
  } catch (e) { next(e); }
});

// ── GET /api/pickup/:id/attempts — list check-in attempts for a verification ─
router.get('/:id/attempts', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    // Verify the verification belongs to this tenant
    const { data: pv, error: pvErr } = await supabase
      .from('pickup_verifications')
      .select('id')
      .eq('id', req.params.id)
      .eq('tenant_slug', tenant)
      .single();

    if (pvErr || !pv) return res.status(404).json({ error: 'Verification not found' });

    const { data, error } = await supabase
      .from('pickup_checkin_attempts')
      .select('id, lat, lng, distance_mi, name_entered, name_mismatch, result, attempted_at')
      .eq('verification_id', pv.id)
      .order('attempted_at', { ascending: false });

    if (error) throw error;
    res.json(data ?? []);
  } catch (e) { next(e); }
});

// ── POST /api/pickup/:id/fail — dispatcher marks verification as failed ──────
router.post('/:id/fail', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    const { data, error } = await supabase
      .from('pickup_verifications')
      .update({ checkin_status: 'failed', checkin_completed_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('tenant_slug', tenant)
      .eq('checkin_status', 'pending')
      .select('id, checkin_status')
      .single();

    if (error || !data) {
      return res.status(400).json({ error: 'Verification not found or not in pending status' });
    }

    res.json({ id: data.id, checkinStatus: data.checkin_status });
  } catch (e) { next(e); }
});

// ── POST /api/pickup/:id/expire — manually expire a pending check-in ────────
router.post('/:id/expire', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    const { data, error } = await supabase
      .from('pickup_verifications')
      .update({ checkin_status: 'expired' })
      .eq('id', req.params.id)
      .eq('tenant_slug', tenant)
      .eq('checkin_status', 'pending')
      .select('id, checkin_status')
      .single();

    if (error || !data) {
      return res.status(400).json({ error: 'Verification not found or not in pending status' });
    }

    res.json({ id: data.id, checkinStatus: data.checkin_status });
  } catch (e) { next(e); }
});

export default router;
