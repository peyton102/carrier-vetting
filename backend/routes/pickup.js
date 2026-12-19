// ── Pickup Verification routes ────────────────────────────────────────────────
// Step 1: dispatcher creates a verification (driver/equipment info),
//         VIN is decoded via NHTSA, phone line type is checked via Twilio.
//         Check-in token is generated for later driver check-in (Step 2).
//
// All routes require auth (mounted under /api which has requireAuth).

import express from 'express';
import { randomUUID, createHash } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { decodeVin } from '../lib/nhtsa.js';
import { checkLineType } from '../lib/twilio_lookup.js';
import { geocodeAddress } from '../lib/geocode.js';
import { fetchSettings } from '../lib/settings.js';
import { finalizeRecord } from '../lib/pickup_finalize.js';

const router = express.Router();

const FMCSA_BASE = 'https://mobile.fmcsa.dot.gov/qc/services';

function getSupabase() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/** Quick FMCSA carrier name lookup by DOT. Returns legal name or null. */
async function lookupCarrierName(dot) {
  const webKey = process.env.FMCSA_WEBKEY;
  if (!webKey) return null;
  try {
    const url = `${FMCSA_BASE}/carriers/${dot}?webKey=${encodeURIComponent(webKey)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const json = await res.json();
    const c = json?.content?.carrier || json?.content;
    return c?.legalName || null;
  } catch {
    return null;
  }
}

// ── POST /api/pickup — create a new pickup verification ─────────────────────
router.post('/', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const {
      loadRef, vettingLogId, dotNumber, carrierName,
      driverName, driverCell, tractorVin, tractorUnit,
      trailerNumber, pickupAddress, pickupNumber,
      pickupLat, pickupLng,  // optional: from address autocomplete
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

    // Resolve coordinates: use provided coords (from autocomplete), else geocode
    const hasCoords = pickupLat != null && pickupLng != null
      && !isNaN(parseFloat(pickupLat)) && !isNaN(parseFloat(pickupLng));

    // Run VIN decode, phone check, carrier name lookup, and geocode in parallel
    const [vinResult, lineResult, fmcsaName, geoResult] = await Promise.all([
      decodeVin(tractorVin),
      checkLineType(driverCell),
      lookupCarrierName(String(dotNumber).replace(/\D/g, '')),
      hasCoords ? null : geocodeAddress(pickupAddress),
    ]);

    // Use FMCSA legal name if available, else dispatcher's input
    const resolvedCarrierName = fmcsaName || carrierName || null;

    // Resolve final coordinates
    const finalLat = hasCoords ? parseFloat(pickupLat) : geoResult?.lat ?? null;
    const finalLng = hasCoords ? parseFloat(pickupLng) : geoResult?.lng ?? null;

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
      carrier_name:          resolvedCarrierName,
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
      pickup_lat:            finalLat,
      pickup_lng:            finalLng,
      pickup_number:         pickupNumber?.trim() || null,
    };

    const { data, error: insertErr } = await supabase
      .from('pickup_verifications')
      .insert(row)
      .select('id, checkin_token, checkin_expires_at, checkin_status, created_at, carrier_name')
      .single();

    if (insertErr) throw insertErr;

    res.json({
      id:               data.id,
      checkinToken:     data.checkin_token,
      checkinExpiresAt: data.checkin_expires_at,
      checkinStatus:    data.checkin_status,
      createdAt:        data.created_at,
      carrierName:      data.carrier_name,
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
        pickup_address, pickup_number, replaces_id,
        record_hash, created_at, updated_at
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

    // Include photos + check if this row has been replaced (reverse lookup)
    const [{ data: photos }, { data: replacements }] = await Promise.all([
      supabase
        .from('pickup_verification_photos')
        .select('id, photo_type, storage_path, uploaded_at')
        .eq('verification_id', data.id),
      supabase
        .from('pickup_verifications')
        .select('id, checkin_status, created_at')
        .eq('replaces_id', data.id)
        .order('created_at', { ascending: false })
        .limit(1),
    ]);

    const replacedBy = replacements?.[0] || null;
    res.json({ ...data, photos: photos ?? [], replacedBy });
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

// ── POST /api/pickup/:id/redo — create a new verification replacing this one ─
// Works on any status (pending, expired, passed, failed).
// If old is pending, it gets expired first. Passed/failed rows are frozen —
// the link lives on the NEW row as replaces_id (pointing back to the old one).
// Dispatcher can edit pickup address and pickup number on redo.
router.post('/:id/redo', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    // Load old verification
    const { data: old, error: oldErr } = await supabase
      .from('pickup_verifications')
      .select('*')
      .eq('id', req.params.id)
      .eq('tenant_slug', tenant)
      .single();

    if (oldErr || !old) return res.status(404).json({ error: 'Verification not found' });

    // Check if already has an active (non-passed/failed) replacement
    const { data: existing } = await supabase
      .from('pickup_verifications')
      .select('id')
      .eq('replaces_id', old.id)
      .in('checkin_status', ['pending'])
      .limit(1);
    if (existing?.length) {
      return res.status(400).json({ error: 'An active replacement already exists for this verification' });
    }

    const {
      driverName, driverCell, tractorVin, tractorUnit, trailerNumber,
      pickupAddress, pickupNumber, pickupLat, pickupLng,
    } = req.body;

    if (!driverName?.trim()) return res.status(400).json({ error: 'driverName is required' });
    if (!driverCell?.trim()) return res.status(400).json({ error: 'driverCell is required' });
    if (!tractorVin?.trim()) return res.status(400).json({ error: 'tractorVin is required' });

    // Determine if address changed — if so, geocode (or use provided coords)
    const addressChanged = pickupAddress !== undefined && pickupAddress !== old.pickup_address;
    const hasCoords = pickupLat != null && pickupLng != null
      && !isNaN(parseFloat(pickupLat)) && !isNaN(parseFloat(pickupLng));

    // VIN decode + phone check + geocode (if address changed) in parallel
    const [vinResult, lineResult, geoResult] = await Promise.all([
      decodeVin(tractorVin),
      checkLineType(driverCell),
      addressChanged && !hasCoords ? geocodeAddress(pickupAddress) : null,
    ]);

    // Resolve address and coordinates
    const finalAddress = pickupAddress !== undefined ? (pickupAddress?.trim() || null) : old.pickup_address;
    let finalLat, finalLng;
    if (hasCoords) {
      finalLat = parseFloat(pickupLat);
      finalLng = parseFloat(pickupLng);
    } else if (addressChanged && geoResult) {
      finalLat = geoResult.lat;
      finalLng = geoResult.lng;
    } else if (!addressChanged) {
      finalLat = old.pickup_lat;
      finalLng = old.pickup_lng;
    } else {
      finalLat = null;
      finalLng = null;
    }

    const cfg = await fetchSettings(tenant);
    const expiryHours = parseInt(cfg.pickupCheckinExpiryHours, 10) || 24;
    const checkinToken = randomUUID();
    const checkinExpiresAt = new Date(Date.now() + expiryHours * 60 * 60 * 1000).toISOString();

    const newRow = {
      tenant_slug:           tenant,
      load_ref:              old.load_ref,
      vetting_log_id:        old.vetting_log_id,
      dot_number:            old.dot_number,
      carrier_name:          old.carrier_name,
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
      pickup_address:        finalAddress,
      pickup_lat:            finalLat,
      pickup_lng:            finalLng,
      pickup_number:         pickupNumber !== undefined ? (pickupNumber?.trim() || null) : old.pickup_number,
      replaces_id:           old.id,
    };

    const { data: newPv, error: insertErr } = await supabase
      .from('pickup_verifications')
      .insert(newRow)
      .select('id, checkin_token, checkin_expires_at, checkin_status, created_at')
      .single();

    if (insertErr) throw insertErr;

    // If old row is still pending, expire it (pending rows are not frozen)
    if (old.checkin_status === 'pending') {
      await supabase
        .from('pickup_verifications')
        .update({ checkin_status: 'expired' })
        .eq('id', old.id)
        .eq('checkin_status', 'pending');
    }

    res.json({
      id:               newPv.id,
      checkinToken:     newPv.checkin_token,
      checkinExpiresAt: newPv.checkin_expires_at,
      checkinStatus:    newPv.checkin_status,
      createdAt:        newPv.created_at,
      vinDecode:        vinResult,
      lineType:         lineResult,
      replacedId:       old.id,
    });
  } catch (e) { next(e); }
});

const RECORD_BUCKET  = 'pickup-verification-photos';  // reuse same private bucket
const RECORD_SIGNED_SECS = 3600;

// ── POST /api/pickup/:id/finalize — generate immutable load record PDF ──────
// Only allowed on passed/failed verifications that have no record_hash yet.
router.post('/:id/finalize', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    const { data: pv, error: pvErr } = await supabase
      .from('pickup_verifications')
      .select('*')
      .eq('id', req.params.id)
      .eq('tenant_slug', tenant)
      .single();

    if (pvErr || !pv) return res.status(404).json({ error: 'Verification not found' });

    if (!['passed', 'failed'].includes(pv.checkin_status)) {
      return res.status(400).json({ error: 'Verification must be passed or failed before generating a record' });
    }
    if (pv.record_hash) {
      return res.status(409).json({ error: 'Record already generated — it is immutable' });
    }

    const result = await finalizeRecord(supabase, pv);
    if (!result) return res.status(409).json({ error: 'Record already generated — it is immutable' });

    res.json({ id: pv.id, ...result });
  } catch (e) { next(e); }
});

// ── GET /api/pickup/:id/record — download the immutable record PDF ──────────
router.get('/:id/record', async (req, res, next) => {
  try {
    const tenant = req.auth.tenant;
    const supabase = getSupabase();

    const { data: pv, error: pvErr } = await supabase
      .from('pickup_verifications')
      .select('id, record_hash, record_pdf_path, load_ref, vetting_log_id, tenant_slug')
      .eq('id', req.params.id)
      .eq('tenant_slug', tenant)
      .single();

    if (pvErr || !pv) return res.status(404).json({ error: 'Verification not found' });
    if (!pv.record_pdf_path) return res.status(404).json({ error: 'No record generated yet' });

    // Download from storage
    const { data: blob, error: dlErr } = await supabase.storage
      .from(RECORD_BUCKET)
      .download(pv.record_pdf_path);

    if (dlErr || !blob) return res.status(500).json({ error: 'Could not retrieve record file' });

    const buf = Buffer.from(await blob.arrayBuffer());

    // Integrity check — composite hash includes vetting cert fingerprint if linked
    if (pv.record_hash) {
      let vettingSha = null;
      if (pv.vetting_log_id) {
        const { data: vl } = await supabase.from('vetting_logs')
          .select('pdf_sha256').eq('id', pv.vetting_log_id).single();
        vettingSha = vl?.pdf_sha256 || null;
      }
      const hashInput = vettingSha
        ? Buffer.concat([buf, Buffer.from(vettingSha)])
        : buf;
      const computed = createHash('sha256').update(hashInput).digest('hex');
      if (computed !== pv.record_hash) {
        console.warn(`[PICKUP-RECORD] SHA-256 mismatch for ${pv.id}`);
        return res.status(500).json({ error: 'Record integrity check failed — file may have been tampered with' });
      }
    }

    const filename = `pickup_record_${(pv.load_ref || pv.id).replace(/\W/g, '_')}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  } catch (e) { next(e); }
});

export default router;
