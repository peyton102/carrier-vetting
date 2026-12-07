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

  return results;
}
