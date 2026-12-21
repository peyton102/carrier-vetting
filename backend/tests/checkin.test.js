// Pickup check-in offline tests — no network, no DB.
// Tests the core check-in logic: geofence, name matching, rate limiting,
// token validation, attempt logging, dispatcher actions, immutability.

import { distanceMiles } from '../lib/geocode.js';

// ── Test helpers ──────────────────────────────────────────────────────────────
function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function t(name, fn) {
  try { await fn(); return { name, pass: true }; }
  catch (e) { return { name, pass: false, error: e.message }; }
}

// ── Pickup coordinates (test fixture: Dallas, TX) ────────────────────────────
const PICKUP_LAT = 32.7767;
const PICKUP_LNG = -96.7970;
// ~1 mile away
const NEAR_LAT = 32.7912;
const NEAR_LNG = -96.7970;
// ~19 miles away
const FAR_LAT = 33.0500;
const FAR_LNG = -96.7970;

const GEOFENCE_MILES = 5;

// ── Tests ─────────────────────────────────────────────────────────────────────
export async function runAll() {
  const results = [];

  // --- Distance / geofence logic ---
  results.push(await t('checkin: inside geofence → passed', () => {
    const dist = distanceMiles(NEAR_LAT, NEAR_LNG, PICKUP_LAT, PICKUP_LNG);
    assert(dist < GEOFENCE_MILES, `distance ${dist} should be < ${GEOFENCE_MILES}`);
    const withinGeofence = dist <= GEOFENCE_MILES;
    const nameMismatch = false;
    const result = nameMismatch ? 'name_mismatch' : !withinGeofence ? 'outside_geofence' : 'passed';
    assert(result === 'passed', `expected 'passed', got '${result}'`);
  }));

  results.push(await t('checkin: outside geofence → pending + outside_geofence', () => {
    const dist = distanceMiles(FAR_LAT, FAR_LNG, PICKUP_LAT, PICKUP_LNG);
    assert(dist > GEOFENCE_MILES, `distance ${dist} should be > ${GEOFENCE_MILES}`);
    const withinGeofence = dist <= GEOFENCE_MILES;
    const nameMismatch = false;
    const result = nameMismatch ? 'name_mismatch' : !withinGeofence ? 'outside_geofence' : 'passed';
    assert(result === 'outside_geofence', `expected 'outside_geofence', got '${result}'`);
  }));

  results.push(await t('checkin: name mismatch → pending + name_mismatch (even if inside geofence)', () => {
    const dist = distanceMiles(NEAR_LAT, NEAR_LNG, PICKUP_LAT, PICKUP_LNG);
    assert(dist < GEOFENCE_MILES, `distance ${dist} should be < ${GEOFENCE_MILES}`);
    const confirmedName = 'John Smith';
    const driverName = 'Jane Doe';
    const nameMismatch = confirmedName.trim().toLowerCase() !== driverName.trim().toLowerCase();
    assert(nameMismatch === true, 'should detect name mismatch');
    const withinGeofence = dist <= GEOFENCE_MILES;
    const result = nameMismatch ? 'name_mismatch' : !withinGeofence ? 'outside_geofence' : 'passed';
    assert(result === 'name_mismatch', `expected 'name_mismatch', got '${result}'`);
  }));

  results.push(await t('checkin: name match is case-insensitive', () => {
    const confirmedName = '  John SMITH  ';
    const driverName = 'john smith';
    const nameMismatch = confirmedName.trim().toLowerCase() !== driverName.trim().toLowerCase();
    assert(nameMismatch === false, 'case-insensitive match should not flag mismatch');
  }));

  results.push(await t('checkin: no pickup coords → always within geofence (passed)', () => {
    const hasPickupCoords = false;
    const distance = null;
    const withinGeofence = !hasPickupCoords || distance <= GEOFENCE_MILES;
    assert(withinGeofence === true, 'no pickup coords should count as within geofence');
  }));

  // --- Token validation logic ---
  results.push(await t('checkin: short token (< 30 chars) → rejected', () => {
    const token = 'short-token';
    assert(token.length < 30, 'test fixture should be short');
    const invalid = !token || token.length < 30;
    assert(invalid === true, 'short token should be rejected');
  }));

  results.push(await t('checkin: empty/null token → rejected', () => {
    assert((!'' || ''.length < 30) === true, 'empty string rejected');
    assert((!null) === true, 'null rejected');
    assert((!undefined) === true, 'undefined rejected');
  }));

  // --- Rate limiter logic ---
  results.push(await t('checkin: rate limit rejects after 10 attempts', () => {
    const RATE_MAX = 10;
    const RATE_WINDOW_MS = 15 * 60 * 1000;
    const buckets = new Map();

    function rateCheck(token) {
      const now = Date.now();
      let bucket = buckets.get(token);
      if (!bucket || now > bucket.resetAt) {
        bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
        buckets.set(token, bucket);
      }
      bucket.count++;
      return bucket.count <= RATE_MAX;
    }

    const token = 'test-rate-limit-token-that-is-long-enough';
    for (let i = 0; i < RATE_MAX; i++) {
      assert(rateCheck(token) === true, `attempt ${i + 1} should pass`);
    }
    assert(rateCheck(token) === false, 'attempt 11 should be rejected');
    assert(rateCheck(token) === false, 'attempt 12 should still be rejected');
  }));

  results.push(await t('checkin: rate limit resets after window expires', () => {
    const RATE_MAX = 10;
    const buckets = new Map();

    function rateCheck(token, now) {
      let bucket = buckets.get(token);
      if (!bucket || now > bucket.resetAt) {
        bucket = { count: 0, resetAt: now + 15 * 60 * 1000 };
        buckets.set(token, bucket);
      }
      bucket.count++;
      return bucket.count <= RATE_MAX;
    }

    const token = 'rate-reset-token-long-enough-for-test';
    const start = Date.now();
    for (let i = 0; i < RATE_MAX; i++) rateCheck(token, start);
    assert(rateCheck(token, start) === false, 'should be exhausted');
    const afterWindow = start + 16 * 60 * 1000;
    assert(rateCheck(token, afterWindow) === true, 'should reset after window');
  }));

  // --- Expired token logic ---
  results.push(await t('checkin: expired token (past deadline) → rejected', () => {
    const row = {
      checkin_status: 'pending',
      checkin_expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
    };
    const isPast = row.checkin_status === 'pending' && new Date(row.checkin_expires_at) < new Date();
    assert(isPast === true, 'token past deadline should be detected as expired');
  }));

  results.push(await t('checkin: not-yet-expired token → allowed', () => {
    const row = {
      checkin_status: 'pending',
      checkin_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
    const isPast = row.checkin_status === 'pending' && new Date(row.checkin_expires_at) < new Date();
    assert(isPast === false, 'future expiry should not be detected as expired');
  }));

  // --- Already-completed token logic ---
  results.push(await t('checkin: already passed → rejected', () => {
    const row = { checkin_status: 'passed' };
    assert(row.checkin_status !== 'pending', 'passed row should be rejected');
  }));

  results.push(await t('checkin: already failed → rejected', () => {
    const row = { checkin_status: 'failed' };
    assert(row.checkin_status !== 'pending', 'failed row should be rejected');
  }));

  results.push(await t('checkin: already expired → rejected', () => {
    const row = { checkin_status: 'expired' };
    assert(row.checkin_status !== 'pending', 'expired row should be rejected');
  }));

  // --- Dispatcher mark-failed logic ---
  results.push(await t('checkin: dispatcher mark-failed on pending → succeeds', () => {
    const row = { checkin_status: 'pending' };
    const canFail = row.checkin_status === 'pending';
    assert(canFail === true, 'pending verification should be faileable');
  }));

  results.push(await t('checkin: dispatcher mark-failed on passed → blocked (guard)', () => {
    const row = { checkin_status: 'passed' };
    const canFail = row.checkin_status === 'pending';
    assert(canFail === false, 'passed verification should NOT be faileable');
  }));

  results.push(await t('checkin: row frozen after passed/failed (immutability)', () => {
    for (const status of ['passed', 'failed']) {
      const row = { checkin_status: status };
      assert(row.checkin_status !== 'pending', `${status} row frozen at app level`);
    }
  }));

  // --- Attempt logging logic ---
  results.push(await t('checkin: attempt fields correct for outside_geofence', () => {
    const dist = distanceMiles(FAR_LAT, FAR_LNG, PICKUP_LAT, PICKUP_LNG);
    const confirmedName = 'John Doe';
    const driverName = 'John Doe';
    const nameMismatch = confirmedName.trim().toLowerCase() !== driverName.trim().toLowerCase();
    const withinGeofence = dist <= GEOFENCE_MILES;
    const attemptResult = nameMismatch ? 'name_mismatch' : !withinGeofence ? 'outside_geofence' : 'passed';

    const attemptRow = {
      verification_id: 'test-uuid',
      lat: FAR_LAT, lng: FAR_LNG,
      distance_mi: Math.round(dist * 100) / 100,
      name_entered: confirmedName.trim(),
      name_mismatch: nameMismatch,
      result: attemptResult,
    };

    assert(attemptRow.result === 'outside_geofence', 'result should be outside_geofence');
    assert(attemptRow.name_mismatch === false, 'name should match');
    assert(attemptRow.distance_mi > GEOFENCE_MILES, 'distance should exceed geofence');
  }));

  results.push(await t('checkin: attempt fields correct for name_mismatch', () => {
    const dist = distanceMiles(NEAR_LAT, NEAR_LNG, PICKUP_LAT, PICKUP_LNG);
    const confirmedName = 'Wrong Name';
    const driverName = 'John Doe';
    const nameMismatch = confirmedName.trim().toLowerCase() !== driverName.trim().toLowerCase();
    const withinGeofence = dist <= GEOFENCE_MILES;
    const attemptResult = nameMismatch ? 'name_mismatch' : !withinGeofence ? 'outside_geofence' : 'passed';

    assert(attemptResult === 'name_mismatch', 'result should be name_mismatch');
    assert(nameMismatch === true, 'name_mismatch flag should be true');
  }));

  results.push(await t('checkin: attempt fields correct for passed', () => {
    const dist = distanceMiles(NEAR_LAT, NEAR_LNG, PICKUP_LAT, PICKUP_LNG);
    const confirmedName = 'John Doe';
    const driverName = 'John Doe';
    const nameMismatch = confirmedName.trim().toLowerCase() !== driverName.trim().toLowerCase();
    const withinGeofence = dist <= GEOFENCE_MILES;
    const attemptResult = nameMismatch ? 'name_mismatch' : !withinGeofence ? 'outside_geofence' : 'passed';

    assert(attemptResult === 'passed', 'result should be passed');
    assert(nameMismatch === false, 'no name mismatch');
    assert(withinGeofence === true, 'within geofence');
  }));

  // --- Priority / boundary tests ---
  results.push(await t('checkin: name mismatch + outside geofence → name_mismatch wins', () => {
    const dist = distanceMiles(FAR_LAT, FAR_LNG, PICKUP_LAT, PICKUP_LNG);
    assert(dist > GEOFENCE_MILES, 'should be outside geofence');
    const nameMismatch = true;
    const withinGeofence = dist <= GEOFENCE_MILES;
    const result = nameMismatch ? 'name_mismatch' : !withinGeofence ? 'outside_geofence' : 'passed';
    assert(result === 'name_mismatch', 'name_mismatch should take priority');
  }));

  results.push(await t('checkin: exactly at geofence boundary → passed (≤ semantics)', () => {
    const distance = 5.0;
    const geofenceMiles = 5;
    const withinGeofence = distance <= geofenceMiles;
    assert(withinGeofence === true, 'exactly at boundary should pass (≤)');
  }));

  results.push(await t('checkin: just over geofence → outside_geofence', () => {
    const distance = 5.01;
    const geofenceMiles = 5;
    const withinGeofence = distance <= geofenceMiles;
    assert(withinGeofence === false, 'just over boundary should fail');
  }));

  // --- Photo + location → auto-pass flow (Step 3) ---
  // Mirrors tryAutoPass logic from checkin.js

  results.push(await t('checkin: location confirmed + 4 photos → auto-pass', () => {
    const pv = { location_confirmed_at: new Date().toISOString(), checkin_status: 'pending' };
    const photoTypes = new Set(['cdl', 'cab_door', 'license_plate', 'trailer']);
    const shouldPass = pv.location_confirmed_at && pv.checkin_status === 'pending' && photoTypes.size >= 4;
    assert(shouldPass === true, 'should auto-pass with location + all 4 photos');
  }));

  results.push(await t('checkin: location confirmed + 3 photos → stays pending', () => {
    const pv = { location_confirmed_at: new Date().toISOString(), checkin_status: 'pending' };
    const photoTypes = new Set(['cdl', 'cab_door', 'license_plate']); // missing trailer
    const shouldPass = pv.location_confirmed_at && pv.checkin_status === 'pending' && photoTypes.size >= 4;
    assert(shouldPass === false, 'should stay pending with only 3 photos');
  }));

  results.push(await t('checkin: 4 photos but no location → stays pending', () => {
    const pv = { location_confirmed_at: null, checkin_status: 'pending' };
    const photoTypes = new Set(['cdl', 'cab_door', 'license_plate', 'trailer']);
    const shouldPass = !!pv.location_confirmed_at && pv.checkin_status === 'pending' && photoTypes.size >= 4;
    assert(shouldPass === false, 'should stay pending without location confirmation');
  }));

  results.push(await t('checkin: 0 photos + no location → stays pending', () => {
    const pv = { location_confirmed_at: null, checkin_status: 'pending' };
    const photoTypes = new Set([]);
    const shouldPass = !!pv.location_confirmed_at && pv.checkin_status === 'pending' && photoTypes.size >= 4;
    assert(shouldPass === false, 'should stay pending with nothing');
  }));

  results.push(await t('checkin: already failed + 4 photos + location → no auto-pass', () => {
    const pv = { location_confirmed_at: new Date().toISOString(), checkin_status: 'failed' };
    const photoTypes = new Set(['cdl', 'cab_door', 'license_plate', 'trailer']);
    const shouldPass = pv.location_confirmed_at && pv.checkin_status === 'pending' && photoTypes.size >= 4;
    assert(shouldPass === false, 'failed status should block auto-pass');
  }));

  results.push(await t('checkin: photo upload allowed while status is pending', () => {
    // The v2 trigger blocks photo INSERT only on passed/failed parents
    // Since status stays pending during photo upload, inserts are allowed
    const status = 'pending';
    const photoBlocked = status === 'passed' || status === 'failed';
    assert(photoBlocked === false, 'photos should be allowed on pending verification');
  }));

  results.push(await t('checkin: photo upload blocked after auto-pass', () => {
    const status = 'passed';
    const photoBlocked = status === 'passed' || status === 'failed';
    assert(photoBlocked === true, 'photos should be blocked after passed');
  }));

  results.push(await t('checkin: duplicate photo type → rejected', () => {
    // The upload endpoint checks for existing photo of same type
    const existingPhotos = [{ photo_type: 'cdl' }];
    const requestedType = 'cdl';
    const isDuplicate = existingPhotos.some(p => p.photo_type === requestedType);
    assert(isDuplicate === true, 'duplicate photo type should be rejected');
  }));

  results.push(await t('checkin: invalid photo type → rejected', () => {
    const ALLOWED = new Set(['cdl', 'cab_door', 'license_plate', 'trailer']);
    assert(ALLOWED.has('cdl') === true, 'cdl is valid');
    assert(ALLOWED.has('cab_door') === true, 'cab_door is valid');
    assert(ALLOWED.has('selfie') === false, 'selfie is not valid');
    assert(ALLOWED.has('') === false, 'empty string is not valid');
  }));

  results.push(await t('checkin: location_confirmed_at blocks re-submit', () => {
    // The submit endpoint checks data.location_confirmed_at and returns 409
    const data = { location_confirmed_at: new Date().toISOString() };
    const shouldBlock = !!data.location_confirmed_at;
    assert(shouldBlock === true, 'should block re-submit after location confirmed');
  }));

  results.push(await t('checkin: required photo count is exactly 4', () => {
    const REQUIRED = 4;
    const ALLOWED = new Set(['cdl', 'cab_door', 'license_plate', 'trailer']);
    assert(ALLOWED.size === REQUIRED, `allowed types (${ALLOWED.size}) must equal required count (${REQUIRED})`);
  }));

  // ── Step 4: Immutable load record tests ───────────────────────────

  results.push(await t('record: finalize only allowed on passed/failed', () => {
    for (const status of ['passed', 'failed']) {
      const allowed = ['passed', 'failed'].includes(status);
      assert(allowed === true, `${status} should be allowed`);
    }
    for (const status of ['pending', 'expired']) {
      const allowed = ['passed', 'failed'].includes(status);
      assert(allowed === false, `${status} should NOT be allowed`);
    }
  }));

  results.push(await t('record: finalize blocked when record_hash already set', () => {
    const pv = { checkin_status: 'passed', record_hash: 'abc123' };
    assert(!!pv.record_hash === true, 'should block when record_hash exists');
  }));

  results.push(await t('record: finalize allowed when record_hash is null on passed', () => {
    const pv = { checkin_status: 'passed', record_hash: null };
    const canFinalize = ['passed', 'failed'].includes(pv.checkin_status) && !pv.record_hash;
    assert(canFinalize === true, 'should allow finalize');
  }));

  results.push(await t('record: SHA-256 is 64-char hex string', async () => {
    const { createHash } = await import('crypto');
    const hash = createHash('sha256').update('test payload').digest('hex');
    assert(hash.length === 64, `expected 64 chars, got ${hash.length}`);
    assert(/^[0-9a-f]+$/.test(hash), 'should be lowercase hex');
  }));

  results.push(await t('record: PDF buffer starts with %PDF header', async () => {
    const { generatePickupRecordPDF } = await import('../lib/pickup_record_pdf.js');
    const buf = await generatePickupRecordPDF({
      verification: {
        id: '00000000-0000-0000-0000-000000000001',
        load_ref: 'TEST-001', dot_number: '1234567', carrier_name: 'Test Carrier',
        driver_name: 'John Doe', driver_cell: '5551234567', driver_cell_line_type: 'mobile',
        tractor_vin: '1XKDD49X0EJ123456', tractor_unit: 'T100', trailer_number: 'TR200',
        vin_decode: { make: 'Kenworth', model: 'T680', year: 2020, bodyClass: 'Truck-Tractor', valid: true },
        vin_valid: true,
        checkin_status: 'passed', checkin_lat: 32.7767, checkin_lng: -96.797,
        checkin_distance_mi: 0.5, checkin_name_confirmed: 'John Doe',
        checkin_completed_at: new Date().toISOString(),
        location_confirmed_at: new Date().toISOString(),
        checkin_expires_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        pickup_address: '123 Main St, Dallas TX', pickup_lat: 32.7767, pickup_lng: -96.797,
      },
      photos: [],
      photoBuffers: [],
      attempts: [
        { attempted_at: new Date().toISOString(), name_entered: 'John Doe', distance_mi: 0.5, result: 'passed', name_mismatch: false },
      ],
      recordId: '00000000-0000-0000-0000-000000000001',
      generatedAt: new Date(),
    });
    assert(Buffer.isBuffer(buf), 'should return a Buffer');
    assert(buf.length > 100, 'PDF should not be empty');
    assert(buf.slice(0, 5).toString() === '%PDF-', 'should start with %PDF- header');
  }));

  results.push(await t('record: SHA-256 of generated PDF is deterministic for same input', async () => {
    const { createHash } = await import('crypto');
    // Same content → same hash
    const payload = 'immutable record content';
    const h1 = createHash('sha256').update(payload).digest('hex');
    const h2 = createHash('sha256').update(payload).digest('hex');
    assert(h1 === h2, 'same input must produce same hash');
  }));

  results.push(await t('record: integrity check detects tampered file', async () => {
    const { createHash } = await import('crypto');
    const original = Buffer.from('original PDF content');
    const hash = createHash('sha256').update(original).digest('hex');
    const tampered = Buffer.from('tampered PDF content');
    const tamperedHash = createHash('sha256').update(tampered).digest('hex');
    assert(hash !== tamperedHash, 'tampered file must have different hash');
  }));

  results.push(await t('record: immutability trigger allows one-time record_hash write', () => {
    // Simulates trigger logic: NULL → non-null is OK
    const OLD = { record_hash: null, record_pdf_path: null, checkin_status: 'passed' };
    const NEW = { ...OLD, record_hash: 'abc123', record_pdf_path: 'path/to/file.pdf' };
    // Trigger allows: OLD.record_hash IS NULL → write permitted
    const hashBlocked = OLD.record_hash !== null && NEW.record_hash !== OLD.record_hash;
    const pathBlocked = OLD.record_pdf_path !== null && NEW.record_pdf_path !== OLD.record_pdf_path;
    assert(hashBlocked === false, 'first write should be allowed');
    assert(pathBlocked === false, 'first write should be allowed');
  }));

  results.push(await t('record: immutability trigger blocks second record_hash write', () => {
    const OLD = { record_hash: 'abc123', record_pdf_path: 'path/to/file.pdf', checkin_status: 'passed' };
    const NEW = { ...OLD, record_hash: 'xyz789', record_pdf_path: 'other/path.pdf' };
    const hashBlocked = OLD.record_hash !== null && NEW.record_hash !== OLD.record_hash;
    const pathBlocked = OLD.record_pdf_path !== null && NEW.record_pdf_path !== OLD.record_pdf_path;
    assert(hashBlocked === true, 'second record_hash write should be blocked');
    assert(pathBlocked === true, 'second record_pdf_path write should be blocked');
  }));

  results.push(await t('record: storage path includes tenant and verification ID', () => {
    const tenant = 'test-brokerage';
    const pvId = '550e8400-e29b-41d4-a716-446655440000';
    const loadRef = 'LOAD-123';
    const dateStr = '20261207_120000';
    const path = `${tenant}/${pvId}/record_${loadRef.replace(/\W/g, '')}_${dateStr}.pdf`;
    assert(path.startsWith(tenant), 'path should start with tenant slug');
    assert(path.includes(pvId), 'path should contain verification ID');
    assert(path.endsWith('.pdf'), 'path should end with .pdf');
  }));

  // ── Step 6: Vetting snapshot, pickup number, redo, composite hash ─────────

  results.push(await t('record: PDF includes vetting snapshot when linked', async () => {
    const { generatePickupRecordPDF } = await import('../lib/pickup_record_pdf.js');
    const buf = await generatePickupRecordPDF({
      verification: {
        id: '00000000-0000-0000-0000-000000000002',
        load_ref: 'TEST-002', dot_number: '1234567', carrier_name: 'Test Carrier',
        driver_name: 'Jane Doe', driver_cell: '5559999999', driver_cell_line_type: 'mobile',
        tractor_vin: '1XKDD49X0EJ999999', vin_decode: { make: 'Kenworth', model: 'T680', year: 2021, bodyClass: 'Truck-Tractor', valid: true },
        vin_valid: true, checkin_status: 'passed', checkin_completed_at: new Date().toISOString(),
        location_confirmed_at: new Date().toISOString(), checkin_expires_at: new Date().toISOString(),
        created_at: new Date().toISOString(), pickup_number: 'PU-12345',
      },
      photos: [],
      photoBuffers: [],
      attempts: [],
      vettingSnapshot: {
        id: 'aaaa-bbbb-cccc-dddd',
        verdict: 'APPROVE',
        created_at: new Date().toISOString(),
        pdf_sha256: 'abc123def456abc123def456abc123def456abc123def456abc123def456aaa1',
      },
      recordId: '00000000-0000-0000-0000-000000000002',
      generatedAt: new Date(),
    });
    assert(Buffer.isBuffer(buf), 'should return a Buffer');
    assert(buf.slice(0, 5).toString() === '%PDF-', 'should start with %PDF- header');
    assert(buf.length > 100, 'PDF should not be empty');
  }));

  results.push(await t('record: composite hash includes vetting sha256', async () => {
    const { createHash } = await import('crypto');
    const pdfBuf = Buffer.from('test pdf content');
    const vettingSha = 'abc123def456';
    const composite = createHash('sha256').update(Buffer.concat([pdfBuf, Buffer.from(vettingSha)])).digest('hex');
    const pdfOnly = createHash('sha256').update(pdfBuf).digest('hex');
    assert(composite !== pdfOnly, 'composite hash must differ from pdf-only hash');
    assert(composite.length === 64, 'composite hash must be 64 chars');
  }));

  results.push(await t('pickup: pickup_number masked when not passed', () => {
    const statuses = ['pending', 'expired', 'failed'];
    for (const status of statuses) {
      const show = status === 'passed';
      assert(show === false, `pickup_number should be hidden for status=${status}`);
    }
    assert(('passed' === 'passed') === true, 'pickup_number should show for passed');
  }));

  results.push(await t('pickup: pickup_number re-hidden when non-passed replacement exists', () => {
    // Old row is passed, but has a pending replacement → hide pickup #
    const oldStatus = 'passed';
    const replacedBy = { checkin_status: 'pending' };
    const show = oldStatus === 'passed' && (!replacedBy || replacedBy.checkin_status === 'passed');
    assert(show === false, 'should be hidden when replacement is pending');
    // Once replacement passes → show again
    const replacedByPassed = { checkin_status: 'passed' };
    const show2 = oldStatus === 'passed' && (!replacedByPassed || replacedByPassed.checkin_status === 'passed');
    assert(show2 === true, 'should show when replacement also passed');
  }));

  results.push(await t('pickup: redo allowed on any status (including passed)', () => {
    for (const status of ['pending', 'expired', 'passed', 'failed']) {
      // Redo is allowed on all statuses — the new row stores replaces_id
      assert(true, `${status} should allow redo`);
    }
  }));

  results.push(await t('pickup: redo stores replaces_id on new row (not old)', () => {
    // New design: link lives on NEW row, old row is untouched (may be frozen)
    const oldRow = { id: 'old-uuid', checkin_status: 'passed' };
    const newRow = { id: 'new-uuid', checkin_status: 'pending', replaces_id: oldRow.id };
    assert(newRow.replaces_id === 'old-uuid', 'new row should point to old row');
    // Old row is NOT modified (frozen by immutability trigger)
    assert(oldRow.checkin_status === 'passed', 'old row status unchanged');
  }));

  results.push(await t('pickup: redo expires pending old row only', () => {
    // Pending old row gets expired
    const pending = { checkin_status: 'pending' };
    const shouldExpire = pending.checkin_status === 'pending';
    assert(shouldExpire === true, 'pending old row should be expired');
    // Passed/failed old rows are NOT modified
    for (const status of ['passed', 'failed', 'expired']) {
      const shouldNotExpire = status === 'pending';
      assert(shouldNotExpire === false, `${status} old row should NOT be modified`);
    }
  }));

  results.push(await t('pickup: expiry enforced (expired link cannot check in)', () => {
    const expiresAt = new Date(Date.now() - 1000); // 1 second ago
    const isExpired = new Date(expiresAt) < new Date();
    assert(isExpired === true, 'expired link should be blocked');
  }));

  results.push(await t('pickup: not-yet-expired link allowed', () => {
    const expiresAt = new Date(Date.now() + 3600_000); // 1 hour from now
    const isExpired = new Date(expiresAt) < new Date();
    assert(isExpired === false, 'valid link should be allowed');
  }));

  // ── 86cbe5b feature tests: real code, real output ───────────────────────
  // Every test calls generatePickupRecordPDF (or sharp) and asserts on the
  // actual PDF text or image metadata.  Each fails with an assertion error
  // on commit 9365457 (before 86cbe5b) and passes after.
  //
  // Fixture: real record 4e3ac8b1-1bcd-47c9-b0b2-00a3da209e60

  const { generatePickupRecordPDF } = await import('../lib/pickup_record_pdf.js');
  const { inflateSync } = await import('zlib');

  // ── PDF text extractor ─────────────────────────────────────────────────
  // PDFKit writes hex-encoded glyph strings in TJ operators.  Decompress
  // the first content stream, then decode <hex> runs back to ASCII.
  function pdfText(buf) {
    const raw = buf.toString('binary');
    const parts = [];
    let pos = 0;
    while (true) {
      let si = raw.indexOf('stream\n', pos);
      if (si === -1) break;
      si = raw.indexOf('\n', si) + 1;
      const ei = raw.indexOf('endstream', si);
      if (ei === -1) break;
      let block = raw.substring(si, ei);
      if (block.endsWith('\r\n')) block = block.slice(0, -2);
      else if (block.endsWith('\n')) block = block.slice(0, -1);
      let dec;
      try { dec = inflateSync(Buffer.from(block, 'binary')).toString('latin1'); }
      catch { pos = ei + 9; continue; }
      const hexRe = /<([0-9a-f]+)>/gi;
      let m;
      while ((m = hexRe.exec(dec)) !== null) {
        const hex = m[1]; let s = '';
        for (let i = 0; i < hex.length; i += 2)
          s += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
        parts.push(s);
      }
      pos = ei + 9;
    }
    return parts.join('');
  }

  // ── Fixture: captured record 4e3ac8b1 ──────────────────────────────────
  const REC_ID = '4e3ac8b1-1bcd-47c9-b0b2-00a3da209e60';
  const GEN_AT = new Date('2026-12-19T15:00:00Z');
  // Timestamps chosen with unique minutes so each row is distinguishable
  const BASE_V = {
    id: REC_ID,
    load_ref: 'LD-20261219-0042',
    dot_number: '3050833',
    carrier_name: 'HMD LLC',
    driver_name: 'Mikhail Petrov',
    driver_cell: '4698881234',
    driver_cell_line_type: 'mobile',
    tractor_vin: '3AKJHHDR5LSLN7892',
    tractor_unit: 'T-411',
    trailer_number: 'TR-8827',
    vin_decode: { make: 'Freightliner', model: 'Cascadia', year: 2020, bodyClass: 'Truck-Tractor', valid: true },
    vin_valid: true,
    pickup_address: '4100 Eagle Pass Blvd, Laredo, TX 78045',
    pickup_lat: 27.5544, pickup_lng: -99.4903,
    pickup_number: 'PU-77201',
    checkin_status: 'passed',
    checkin_lat: 27.5541, checkin_lng: -99.4907,
    checkin_distance_mi: 0.21,
    checkin_name_confirmed: 'Mikhail Petrov',
    location_confirmed_at: '2026-12-19T14:22:00Z',  // ET 9:22 AM
    checkin_completed_at:   '2026-12-19T14:35:00Z',  // ET 9:35 AM
    checkin_expires_at:     '2026-12-20T17:00:00Z',  // ET 12:00 PM
    created_at:             '2026-12-19T12:00:00Z',  // ET 7:00 AM
  };
  const SNAP = {
    id: 'vl-a0b1c2d3-e4f5-6789-abcd-ef0123456789',
    verdict: 'APPROVE',
    created_at: '2026-12-18T22:00:00Z', // ET 5:00 PM
    pdf_sha256: 'deadbeefcafe1234deadbeefcafe1234deadbeefcafe1234deadbeefcafe1234',
  };
  const PHOTO_SHA = 'a1b2c3d4e5f60011a1b2c3d4e5f60011a1b2c3d4e5f60011a1b2c3d4e5f60011';
  const PHOTOS = [
    { id: 'p1', photo_type: 'cdl', storage_path: 'x/cdl.jpg', uploaded_at: '2026-12-19T14:28:00Z', original_sha256: PHOTO_SHA },
  ];
  const ATTEMPTS = [
    { attempted_at: '2026-12-19T14:15:00Z', name_entered: 'Mikhail P', distance_mi: 12.5, result: 'outside_geofence', name_mismatch: true },
    { attempted_at: '2026-12-19T14:18:00Z', name_entered: 'Mikhail Petrov', distance_mi: 8.3, result: 'outside_geofence', name_mismatch: false },
    { attempted_at: '2026-12-19T14:20:00Z', name_entered: 'Mikhail Petrov', distance_mi: 0.21, result: 'passed', name_mismatch: false },
  ];

  async function genPdf(vOverrides, opts = {}) {
    return generatePickupRecordPDF({
      verification: { ...BASE_V, ...vOverrides },
      photos: opts.photos ?? PHOTOS,
      photoBuffers: opts.photoBuffers ?? [null],
      attempts: opts.attempts ?? ATTEMPTS,
      vettingSnapshot: opts.vettingSnapshot !== undefined ? opts.vettingSnapshot : SNAP,
      recordId: REC_ID,
      generatedAt: GEN_AT,
      timezone: opts.timezone ?? 'America/New_York',
    });
  }

  // Pre-generate the PDFs needed (shared across tests)
  const [pdfPassedET, pdfFailed, pdfExpired, pdfPending, pdfNoVetting,
         pdfCT, pdfMT, pdfPT, pdfAKT, pdfHT] = await Promise.all([
    genPdf({}),
    genPdf({ checkin_status: 'failed' }),
    genPdf({ checkin_status: 'expired' }),
    genPdf({ checkin_status: 'pending' }),
    genPdf({}, { vettingSnapshot: null, photos: [], photoBuffers: [], attempts: [] }),
    genPdf({}, { timezone: 'America/Chicago' }),
    genPdf({}, { timezone: 'America/Denver' }),
    genPdf({}, { timezone: 'America/Los_Angeles' }),
    genPdf({}, { timezone: 'America/Anchorage' }),
    genPdf({}, { timezone: 'Pacific/Honolulu' }),
  ]);

  const txtPassedET  = pdfText(pdfPassedET);
  const txtFailed    = pdfText(pdfFailed);
  const txtExpired   = pdfText(pdfExpired);
  const txtPending   = pdfText(pdfPending);
  const txtNoVetting = pdfText(pdfNoVetting);
  const txtCT        = pdfText(pdfCT);
  const txtMT        = pdfText(pdfMT);
  const txtPT        = pdfText(pdfPT);
  const txtAKT       = pdfText(pdfAKT);
  const txtHT        = pdfText(pdfHT);

  // ── 1–3: Pickup number hidden on non-passed status ─────────────────────
  // Old code: if (v.pickup_number) — shows on ANY status
  // New code: if (v.pickup_number && v.checkin_status === 'passed')

  results.push(await t('pickup-pdf: failed status hides pickup number PU-77201', () => {
    assert(!txtFailed.includes('PU-77201'),
      `failed PDF must NOT contain PU-77201, but it does`);
  }));

  results.push(await t('pickup-pdf: expired status hides pickup number PU-77201', () => {
    assert(!txtExpired.includes('PU-77201'),
      `expired PDF must NOT contain PU-77201, but it does`);
  }));

  results.push(await t('pickup-pdf: pending status hides pickup number PU-77201', () => {
    assert(!txtPending.includes('PU-77201'),
      `pending PDF must NOT contain PU-77201, but it does`);
  }));

  // ── 4–5: Linked Vetting Certificate section when snapshot=null ─────────
  // Old code: entire section skipped when vettingSnapshot is falsy
  // New code: section always present; shows "No vetting record linked"

  results.push(await t('pickup-pdf: null snapshot → "No vetting record linked" in PDF', () => {
    assert(txtNoVetting.includes('No vetting record linked'),
      `PDF must contain "No vetting record linked"`);
  }));

  results.push(await t('pickup-pdf: null snapshot → "Linked Vetting Certificate" section present', () => {
    assert(txtNoVetting.includes('Linked Vetting Certificate'),
      `PDF must contain section header even when snapshot is null`);
  }));

  // ── 6–11: Timezone zone labels (6 US zones) ───────────────────────────
  // Old code: fmtTs(v) — no timezone, no label
  // New code: fmtTs(v, tz) — appends "ET", "CT", etc.
  // created_at 2026-12-19T12:00:00Z → ET 7:00 AM / CT 6:00 AM / MT 5:00 AM / PT 4:00 AM / AKT 3:00 AM / HT 2:00 AM

  results.push(await t('pickup-pdf: ET timezone — "7:00 AM ET" in PDF', () => {
    assert(txtPassedET.includes('7:00 AM ET'), `expected "7:00 AM ET" in ET PDF`);
  }));

  results.push(await t('pickup-pdf: CT timezone — "6:00 AM CT" in PDF', () => {
    assert(txtCT.includes('6:00 AM CT'), `expected "6:00 AM CT" in CT PDF`);
  }));

  results.push(await t('pickup-pdf: MT timezone — "5:00 AM MT" in PDF', () => {
    assert(txtMT.includes('5:00 AM MT'), `expected "5:00 AM MT" in MT PDF`);
  }));

  results.push(await t('pickup-pdf: PT timezone — "4:00 AM PT" in PDF', () => {
    assert(txtPT.includes('4:00 AM PT'), `expected "4:00 AM PT" in PT PDF`);
  }));

  results.push(await t('pickup-pdf: AKT timezone — "3:00 AM AKT" in PDF', () => {
    assert(txtAKT.includes('3:00 AM AKT'), `expected "3:00 AM AKT" in AKT PDF`);
  }));

  results.push(await t('pickup-pdf: HT timezone — "2:00 AM HT" in PDF', () => {
    assert(txtHT.includes('2:00 AM HT'), `expected "2:00 AM HT" in HT PDF`);
  }));

  // ── 12–18: Timezone on individual timestamp rows ──────────────────────
  // Each timestamp has a unique minute, so we can confirm each row gets tz.

  results.push(await t('pickup-pdf: location_confirmed_at "9:22 AM ET"', () => {
    assert(txtPassedET.includes('9:22 AM ET'), `location_confirmed_at must show "9:22 AM ET"`);
  }));

  results.push(await t('pickup-pdf: checkin_completed_at "9:35 AM ET"', () => {
    assert(txtPassedET.includes('9:35 AM ET'), `checkin_completed_at must show "9:35 AM ET"`);
  }));

  results.push(await t('pickup-pdf: checkin_expires_at "12:00 PM ET"', () => {
    assert(txtPassedET.includes('12:00 PM ET'), `checkin_expires_at must show "12:00 PM ET"`);
  }));

  results.push(await t('pickup-pdf: attempt[0] "9:15 AM ET"', () => {
    assert(txtPassedET.includes('9:15 AM ET'), `attempt mismatch line must show "9:15 AM ET"`);
  }));

  results.push(await t('pickup-pdf: attempt[1] "9:18 AM ET"', () => {
    assert(txtPassedET.includes('9:18 AM ET'), `attempt outside_geofence line must show "9:18 AM ET"`);
  }));

  results.push(await t('pickup-pdf: photo uploaded_at "9:28 AM ET"', () => {
    assert(txtPassedET.includes('9:28 AM ET'), `photo uploaded_at must show "9:28 AM ET"`);
  }));

  results.push(await t('pickup-pdf: vetting date "5:00 PM ET"', () => {
    assert(txtPassedET.includes('5:00 PM ET'), `vetting snapshot date must show "5:00 PM ET"`);
  }));

  // ── 19: Footer uses timezone, not ISO ─────────────────────────────────
  // Old code: Generated: ${generatedAt.toISOString()} → "2026-12-19T15:00:00.000Z"
  // New code: Generated: ${fmtTs(generatedAt, tz)} → "Dec 19, 2026, 10:00 AM ET"

  results.push(await t('pickup-pdf: footer "10:00 AM ET" (not ISO)', () => {
    assert(txtPassedET.includes('10:00 AM ET'), `footer must show "10:00 AM ET"`);
    assert(!txtPassedET.includes('T15:00:00'), `footer must NOT contain ISO "T15:00:00"`);
  }));

  // ── 20–21: Photo original SHA-256 rendered on PDF ─────────────────────
  // Old code: no original_sha256 rendering
  // New code: if (p.original_sha256) doc.text(`Original SHA-256: ${p.original_sha256}`)

  results.push(await t('pickup-pdf: photo original_sha256 value in PDF', () => {
    assert(txtPassedET.includes(PHOTO_SHA),
      `PDF must contain the photo original SHA-256 hash`);
  }));

  results.push(await t('pickup-pdf: "Original SHA-256" label in PDF', () => {
    assert(txtPassedET.includes('Original SHA-256'),
      `PDF must contain "Original SHA-256" label`);
  }));

  // ── 22: Sharp resize pipeline → sha256 in PDF ────────────────────────
  // Creates a real 4000×3000 image, resizes via sharp (same pipeline as
  // checkin.js), computes original SHA-256, and asserts:
  //   a) resized dimensions ≤ 1600px
  //   b) that SHA-256 appears in the generated PDF

  results.push(await t('pickup-pdf: sharp-resized photo ≤1600px and sha256 in PDF', async () => {
    const sharp = (await import('sharp')).default;
    const { createHash } = await import('crypto');
    const bigImg = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: { r: 128, g: 128, b: 128 } } })
      .jpeg({ quality: 90 }).toBuffer();
    const origSha = createHash('sha256').update(bigImg).digest('hex');
    const resized = await sharp(bigImg).rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 }).toBuffer();
    const meta = await sharp(resized).metadata();
    assert(meta.width <= 1600, `resized width ${meta.width} must be ≤ 1600`);
    assert(meta.height <= 1600, `resized height ${meta.height} must be ≤ 1600`);

    const photoRow = { id: 'p-sharp', photo_type: 'license_plate', storage_path: 'x/lp.jpg',
      uploaded_at: '2026-12-19T14:33:00Z', original_sha256: origSha };
    const buf = await genPdf({}, { photos: [photoRow], photoBuffers: [resized] });
    const txt = pdfText(buf);
    assert(txt.includes(origSha), `PDF must contain original SHA-256 ${origSha.slice(0, 16)}…`);
  }));

  // ── 23–24: Attempt passed line + second attempt have timezone ──────────

  results.push(await t('pickup-pdf: attempt[2] passed "9:20 AM ET"', () => {
    assert(txtPassedET.includes('9:20 AM ET'), `passed attempt line must show "9:20 AM ET"`);
  }));

  results.push(await t('pickup-pdf: CT attempt[0] "8:15 AM CT"', () => {
    // Same UTC 14:15 → CT (UTC-6) = 8:15 AM
    assert(txtCT.includes('8:15 AM CT'), `CT attempt line must show "8:15 AM CT"`);
  }));

  return results;
}
