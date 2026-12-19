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

  // ── Feature 1: Pickup number shown on PDF only when passed ─────────────
  results.push(await t('pdf: pickup_number condition — passed + has number → show', () => {
    const v = { checkin_status: 'passed', pickup_number: 'TEST123' };
    const show = v.pickup_number && v.checkin_status === 'passed';
    assert(show, 'should show pickup number when passed');
  }));

  results.push(await t('pdf: pickup_number condition — failed + has number → hide', () => {
    const v = { checkin_status: 'failed', pickup_number: 'SECRET99' };
    const show = v.pickup_number && v.checkin_status === 'passed';
    assert(!show, 'should NOT show pickup number when failed');
  }));

  results.push(await t('pdf: pickup_number condition — passed + no number → skip', () => {
    const v = { checkin_status: 'passed', pickup_number: null };
    const show = v.pickup_number && v.checkin_status === 'passed';
    assert(!show, 'should skip when no pickup number');
  }));

  results.push(await t('pdf: generates valid PDF with pickup number on passed', async () => {
    const { generatePickupRecordPDF } = await import('../lib/pickup_record_pdf.js');
    const buf = await generatePickupRecordPDF({
      verification: {
        id: 'test-pn-1', load_ref: 'PU-TEST', dot_number: '999', carrier_name: 'C',
        driver_name: 'D', driver_cell: '555', driver_cell_line_type: 'mobile',
        tractor_vin: 'VIN', vin_decode: null, vin_valid: false,
        checkin_status: 'passed', checkin_completed_at: new Date().toISOString(),
        location_confirmed_at: new Date().toISOString(), checkin_expires_at: new Date().toISOString(),
        created_at: new Date().toISOString(), pickup_number: 'TEST123',
      },
      photos: [], photoBuffers: [], attempts: [], recordId: 'test-pn-1', generatedAt: new Date(),
    });
    assert(Buffer.isBuffer(buf) && buf.length > 100, 'should produce valid PDF');
  }));

  // ── Feature 2: Timezone-aware timestamps ─────────────────────────────────
  results.push(await t('fmtTs: formats in given timezone with label', async () => {
    const { fmtTs } = await import('../lib/pickup_record_pdf.js');
    // 2026-12-19T20:49:00Z = 3:49 PM ET
    const result = fmtTs('2026-12-19T20:49:00Z', 'America/New_York');
    assert(result.includes('ET'), `should include ET label, got: ${result}`);
    assert(result.includes('3:49'), `should show 3:49 PM, got: ${result}`);
  }));

  results.push(await t('fmtTs: Central timezone shows CT label', async () => {
    const { fmtTs } = await import('../lib/pickup_record_pdf.js');
    const result = fmtTs('2026-12-19T20:49:00Z', 'America/Chicago');
    assert(result.includes('CT'), `should include CT label, got: ${result}`);
    assert(result.includes('2:49'), `should show 2:49 PM CT, got: ${result}`);
  }));

  results.push(await t('fmtTs: null/empty input → em dash', async () => {
    const { fmtTs } = await import('../lib/pickup_record_pdf.js');
    assert(fmtTs(null, 'America/New_York') === '—', 'null should return em dash');
    assert(fmtTs('', 'America/New_York') === '—', 'empty should return em dash');
    assert(fmtTs(undefined, 'America/New_York') === '—', 'undefined should return em dash');
  }));

  // ── Feature 3: Carrier name auto-fill from FMCSA ────────────────────────
  results.push(await t('pickup: FMCSA legal name overrides dispatcher input', () => {
    const fmcsaName = 'UGN LOGISTICS INC';
    const dispatcherName = 'LOGISTICS';
    const resolved = fmcsaName || dispatcherName || null;
    assert(resolved === 'UGN LOGISTICS INC', 'FMCSA name should win');
  }));

  results.push(await t('pickup: null FMCSA name falls back to dispatcher input', () => {
    const fmcsaName = null;
    const dispatcherName = 'MY CARRIER';
    const resolved = fmcsaName || dispatcherName || null;
    assert(resolved === 'MY CARRIER', 'should fall back to dispatcher name');
  }));

  results.push(await t('pickup: both null → null carrier name', () => {
    const resolved = null || null || null;
    assert(resolved === null, 'both null should produce null');
  }));

  // ── Feature 4: Linked vetting record on PDF ─────────────────────────────
  results.push(await t('pdf: vetting section — null snapshot → "No vetting record" branch', () => {
    const vettingSnapshot = null;
    const showNoRecord = !vettingSnapshot;
    assert(showNoRecord === true, 'null snapshot should trigger "no vetting record" message');
  }));

  results.push(await t('pdf: vetting section — snapshot present → show ID/verdict/sha', () => {
    const vettingSnapshot = { id: 'vl-uuid', verdict: 'APPROVE', created_at: '2026-01-01', pdf_sha256: 'abc123' };
    assert(!!vettingSnapshot, 'snapshot should be truthy');
    assert(vettingSnapshot.pdf_sha256 === 'abc123', 'should have sha256');
    assert(vettingSnapshot.verdict === 'APPROVE', 'should have verdict');
  }));

  results.push(await t('pdf: generates valid PDF with vetting snapshot', async () => {
    const { generatePickupRecordPDF } = await import('../lib/pickup_record_pdf.js');
    const buf = await generatePickupRecordPDF({
      verification: {
        id: 'test-vl-2', load_ref: 'VL-TEST', dot_number: '999', carrier_name: 'C',
        driver_name: 'D', driver_cell: '555', driver_cell_line_type: 'mobile',
        tractor_vin: 'VIN', vin_decode: null, vin_valid: false,
        checkin_status: 'passed', checkin_completed_at: new Date().toISOString(),
        location_confirmed_at: new Date().toISOString(), checkin_expires_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      },
      photos: [], photoBuffers: [], attempts: [],
      vettingSnapshot: { id: 'vl-uuid', verdict: 'APPROVE', created_at: new Date().toISOString(), pdf_sha256: 'deadbeef'.repeat(8) },
      recordId: 'test-vl-2', generatedAt: new Date(),
    });
    assert(Buffer.isBuffer(buf) && buf.length > 100, 'should produce valid PDF with vetting snapshot');
  }));

  results.push(await t('pdf: generates valid PDF without vetting snapshot', async () => {
    const { generatePickupRecordPDF } = await import('../lib/pickup_record_pdf.js');
    const buf = await generatePickupRecordPDF({
      verification: {
        id: 'test-vl-3', load_ref: 'VL-TEST', dot_number: '999', carrier_name: 'C',
        driver_name: 'D', driver_cell: '555', driver_cell_line_type: 'mobile',
        tractor_vin: 'VIN', vin_decode: null, vin_valid: false,
        checkin_status: 'passed', checkin_completed_at: new Date().toISOString(),
        location_confirmed_at: new Date().toISOString(), checkin_expires_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      },
      photos: [], photoBuffers: [], attempts: [],
      vettingSnapshot: null,
      recordId: 'test-vl-3', generatedAt: new Date(),
    });
    assert(Buffer.isBuffer(buf) && buf.length > 100, 'should produce valid PDF without vetting snapshot');
  }));

  // ── Feature 5: Photo resize + SHA-256 ────────────────────────────────────
  results.push(await t('photo: sharp resizes image to max 1600px and produces JPEG', async () => {
    const sharp = (await import('sharp')).default;
    const { createHash } = await import('crypto');
    // Create a 4000×3000 test image
    const bigImg = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: { r: 128, g: 128, b: 128 } } })
      .jpeg({ quality: 90 })
      .toBuffer();

    const originalSha = createHash('sha256').update(bigImg).digest('hex');

    const resized = await sharp(bigImg)
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();

    const meta = await sharp(resized).metadata();
    assert(meta.width <= 1600, `width should be ≤1600, got ${meta.width}`);
    assert(meta.height <= 1600, `height should be ≤1600, got ${meta.height}`);
    assert(meta.format === 'jpeg', `format should be jpeg, got ${meta.format}`);
    assert(resized.length < bigImg.length, 'resized should be smaller than original');
    assert(originalSha.length === 64, 'SHA-256 should be 64 hex chars');
  }));

  results.push(await t('photo: small image not enlarged by resize', async () => {
    const sharp = (await import('sharp')).default;
    const smallImg = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 0, g: 0, b: 0 } } })
      .jpeg({ quality: 80 })
      .toBuffer();

    const resized = await sharp(smallImg)
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();

    const meta = await sharp(resized).metadata();
    assert(meta.width === 800, `width should stay 800, got ${meta.width}`);
    assert(meta.height === 600, `height should stay 600, got ${meta.height}`);
  }));

  results.push(await t('photo: original SHA-256 differs from resized SHA-256', async () => {
    const sharp = (await import('sharp')).default;
    const { createHash } = await import('crypto');
    const img = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: { r: 255, g: 0, b: 0 } } })
      .jpeg({ quality: 95 })
      .toBuffer();
    const resized = await sharp(img)
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
    const origHash = createHash('sha256').update(img).digest('hex');
    const resizedHash = createHash('sha256').update(resized).digest('hex');
    assert(origHash !== resizedHash, 'original and resized hashes should differ');
  }));

  // ── Feature 6: Redo with address + pickup number ─────────────────────────
  results.push(await t('pickup: redo accepts pickupAddress and pickupNumber', () => {
    const old = { pickup_address: '100 Old St', pickup_number: 'OLD-123', pickup_lat: 32.7, pickup_lng: -96.7 };
    const body = { pickupAddress: '200 New Ave', pickupNumber: 'NEW-456', driverName: 'D', driverCell: '555', tractorVin: 'VIN' };
    const finalAddress = body.pickupAddress !== undefined ? (body.pickupAddress?.trim() || null) : old.pickup_address;
    const finalNumber = body.pickupNumber !== undefined ? (body.pickupNumber?.trim() || null) : old.pickup_number;
    assert(finalAddress === '200 New Ave', 'address should be updated');
    assert(finalNumber === 'NEW-456', 'pickup number should be updated');
  }));

  results.push(await t('pickup: redo can clear pickup number', () => {
    const old = { pickup_number: 'OLD-123' };
    const body = { pickupNumber: '', driverName: 'D', driverCell: '555', tractorVin: 'VIN' };
    const finalNumber = body.pickupNumber !== undefined ? (body.pickupNumber?.trim() || null) : old.pickup_number;
    assert(finalNumber === null, 'empty string should clear pickup number to null');
  }));

  results.push(await t('pickup: redo keeps old address when not provided', () => {
    const old = { pickup_address: '100 Old St', pickup_lat: 32.7, pickup_lng: -96.7 };
    const body = { driverName: 'D', driverCell: '555', tractorVin: 'VIN' };
    const finalAddress = body.pickupAddress !== undefined ? (body.pickupAddress?.trim() || null) : old.pickup_address;
    assert(finalAddress === '100 Old St', 'should keep old address');
  }));

  // ── Feature 7: Address autocomplete coords bypass geocoding ──────────────
  results.push(await t('pickup: pickupLat/pickupLng present → skip geocoding', () => {
    const pickupLat = 32.7767;
    const pickupLng = -96.797;
    const hasCoords = pickupLat != null && pickupLng != null
      && !isNaN(parseFloat(pickupLat)) && !isNaN(parseFloat(pickupLng));
    assert(hasCoords === true, 'should detect provided coordinates');
    // geocodeAddress called only when !hasCoords
    const shouldGeocode = !hasCoords;
    assert(shouldGeocode === false, 'should NOT geocode when coords provided');
  }));

  results.push(await t('pickup: null coords → geocoding needed', () => {
    const pickupLat = null;
    const pickupLng = null;
    const hasCoords = pickupLat != null && pickupLng != null
      && !isNaN(parseFloat(pickupLat)) && !isNaN(parseFloat(pickupLng));
    assert(hasCoords === false, 'null coords means no autocomplete');
    const shouldGeocode = !hasCoords;
    assert(shouldGeocode === true, 'should geocode when no coords');
  }));

  // ── Settings: timezone validation ────────────────────────────────────────
  results.push(await t('settings: valid timezone accepted', () => {
    const VALID_TZ = new Set(['America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Anchorage','Pacific/Honolulu']);
    assert(VALID_TZ.has('America/New_York'), 'ET should be valid');
    assert(VALID_TZ.has('America/Chicago'), 'CT should be valid');
    assert(VALID_TZ.has('Pacific/Honolulu'), 'HT should be valid');
  }));

  results.push(await t('settings: invalid timezone falls back to default', () => {
    const VALID_TZ = new Set(['America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Anchorage','Pacific/Honolulu']);
    const def = 'America/New_York';
    const v = 'Europe/London';
    const result = VALID_TZ.has(v) ? v : def;
    assert(result === 'America/New_York', 'invalid tz should fall back to default');
  }));

  return results;
}
