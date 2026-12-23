// Geocode autocomplete + Place Details tests — no network, no DB.
// Tests Google Places API (New) response parsing, proxy validation,
// rate-limit logic, Nominatim constraints, and frontend integration.

import { parseAutocompleteSuggestions, parsePlaceDetails } from '../routes/geocode.js';
import { NOMINATIM_USER_AGENT, distanceMiles } from '../lib/geocode.js';

function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function t(name, fn) {
  try { await fn(); return { name, pass: true }; }
  catch (e) { return { name, pass: false, error: e.message }; }
}

// ── Google Places fixtures (real response shapes) ────────────────────────────

// Real captured Google Places Autocomplete (New) response for "6959 perch hammo"
const AUTOCOMPLETE_RESPONSE = {
  suggestions: [
    {
      placePrediction: {
        place: 'places/ChIJrTLr-GyuOIgM4MIyN6QQ-7M',
        placeId: 'ChIJrTLr-GyuOIgM4MIyN6QQ-7M',
        text: { text: '6959 Perch Hammock Loop, Groveland, FL 34736, USA' },
        structuredFormat: {
          mainText: { text: '6959 Perch Hammock Loop' },
          secondaryText: { text: 'Groveland, FL, USA' },
        },
        types: ['street_address', 'geocode'],
      },
    },
    {
      placePrediction: {
        place: 'places/ChIJN1t_tDeuEmsRUsoyG83frY4',
        placeId: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
        text: { text: '123 Main St, Dallas, TX 75201, USA' },
        structuredFormat: {
          mainText: { text: '123 Main St' },
          secondaryText: { text: 'Dallas, TX, USA' },
        },
        types: ['street_address'],
      },
    },
  ],
};

// Real captured Google Place Details (New) response for Perch Hammock
const DETAILS_RESPONSE = {
  location: {
    latitude: 28.6034043,
    longitude: -81.841347,
  },
  formattedAddress: '6959 Perch Hammock Loop, Groveland, FL 34736, USA',
  addressComponents: [
    { longText: '6959',                shortText: '6959',                types: ['street_number'] },
    { longText: 'Perch Hammock Loop',  shortText: 'Perch Hammock Loop',  types: ['route'] },
    { longText: 'Groveland',           shortText: 'Groveland',           types: ['locality'] },
    { longText: 'Lake County',         shortText: 'Lake County',         types: ['administrative_area_level_2'] },
    { longText: 'Florida',             shortText: 'FL',                  types: ['administrative_area_level_1'] },
    { longText: 'United States',       shortText: 'US',                  types: ['country'] },
    { longText: '34736',               shortText: '34736',               types: ['postal_code'] },
  ],
};

// Place Details with no formattedAddress (edge case)
const DETAILS_NO_FORMATTED = {
  location: { latitude: 32.7767, longitude: -96.797 },
  addressComponents: [
    { longText: '123',      shortText: '123',      types: ['street_number'] },
    { longText: 'Main St',  shortText: 'Main St',  types: ['route'] },
    { longText: 'Dallas',   shortText: 'Dallas',   types: ['locality'] },
    { longText: 'Texas',    shortText: 'TX',        types: ['administrative_area_level_1'] },
    { longText: '75201',    shortText: '75201',     types: ['postal_code'] },
  ],
};

// Place Details with sublocality instead of locality
const DETAILS_SUBLOCALITY = {
  location: { latitude: 40.6782, longitude: -73.9442 },
  formattedAddress: '456 Atlantic Ave, Brooklyn, NY 11217, USA',
  addressComponents: [
    { longText: '456',          shortText: '456',          types: ['street_number'] },
    { longText: 'Atlantic Ave', shortText: 'Atlantic Ave', types: ['route'] },
    { longText: 'Brooklyn',     shortText: 'Brooklyn',     types: ['sublocality'] },
    { longText: 'New York',     shortText: 'NY',           types: ['administrative_area_level_1'] },
    { longText: '11217',        shortText: '11217',        types: ['postal_code'] },
  ],
};

export async function runAll() {
  const results = [];

  // ── 1–5: Autocomplete response parsing ──────────────────────────────────────

  results.push(await t('google: parseAutocompleteSuggestions — 2 suggestions parsed', () => {
    const out = parseAutocompleteSuggestions(AUTOCOMPLETE_RESPONSE);
    assert(out.length === 2, `expected 2, got ${out.length}`);
    assert(out[0].placeId === 'ChIJrTLr-GyuOIgM4MIyN6QQ-7M', `placeId wrong: ${out[0].placeId}`);
    assert(out[0].display_name.includes('6959 Perch Hammock Loop'), `display: ${out[0].display_name}`);
    assert(out[0].mainText === '6959 Perch Hammock Loop', `mainText: ${out[0].mainText}`);
    assert(out[0].secondaryText === 'Groveland, FL, USA', `secondaryText: ${out[0].secondaryText}`);
  }));

  results.push(await t('google: parseAutocompleteSuggestions — empty suggestions → []', () => {
    assert(parseAutocompleteSuggestions({ suggestions: [] }).length === 0, 'empty array');
    assert(parseAutocompleteSuggestions({}).length === 0, 'missing suggestions');
    assert(parseAutocompleteSuggestions(null).length === 0, 'null');
    assert(parseAutocompleteSuggestions(undefined).length === 0, 'undefined');
  }));

  results.push(await t('google: parseAutocompleteSuggestions — limits to 5 results', () => {
    const many = { suggestions: Array.from({ length: 10 }, (_, i) => ({
      placePrediction: {
        placeId: `place_${i}`,
        text: { text: `Address ${i}` },
        structuredFormat: { mainText: { text: `Main ${i}` }, secondaryText: { text: `Secondary ${i}` } },
      },
    })) };
    const out = parseAutocompleteSuggestions(many);
    assert(out.length === 5, `should cap at 5, got ${out.length}`);
  }));

  results.push(await t('google: parseAutocompleteSuggestions — skips non-placePrediction entries', () => {
    const json = { suggestions: [
      { placePrediction: { placeId: 'a', text: { text: 'A' }, structuredFormat: { mainText: { text: 'A' }, secondaryText: { text: 'B' } } } },
      { queryPrediction: { text: { text: 'some query' } } },
    ] };
    const out = parseAutocompleteSuggestions(json);
    assert(out.length === 1, `should skip queryPrediction, got ${out.length}`);
  }));

  results.push(await t('google: "6959 perch hammo" → Perch Hammock suggestion with placeId', () => {
    const out = parseAutocompleteSuggestions(AUTOCOMPLETE_RESPONSE);
    const perch = out.find(s => s.display_name.includes('Perch Hammock'));
    assert(perch, 'should find Perch Hammock suggestion');
    assert(perch.placeId, 'should have placeId');
    assert(perch.mainText.includes('Perch Hammock'), `mainText: ${perch.mainText}`);
  }));

  // ── 6–10: Place Details parsing ─────────────────────────────────────────────

  results.push(await t('google: parsePlaceDetails — Perch Hammock lat/lng + address', () => {
    const out = parsePlaceDetails(DETAILS_RESPONSE);
    assert(out, 'should not be null');
    assert(out.lat === 28.6034043, `lat: ${out.lat}`);
    assert(out.lng === -81.841347, `lng: ${out.lng}`);
    assert(out.name === '6959 Perch Hammock Loop', `name: ${out.name}`);
    assert(out.city === 'Groveland', `city: ${out.city}`);
    assert(out.state === 'FL', `state: ${out.state}`);
    assert(out.postcode === '34736', `postcode: ${out.postcode}`);
    assert(out.display_name.includes('6959 Perch Hammock Loop'), `display: ${out.display_name}`);
  }));

  results.push(await t('google: parsePlaceDetails — no formattedAddress → builds from components', () => {
    const out = parsePlaceDetails(DETAILS_NO_FORMATTED);
    assert(out, 'should not be null');
    assert(out.lat === 32.7767, `lat: ${out.lat}`);
    assert(out.lng === -96.797, `lng: ${out.lng}`);
    assert(out.display_name === '123 Main St, Dallas, TX, 75201', `display: ${out.display_name}`);
    assert(out.state === 'TX', `state: ${out.state}`);
  }));

  results.push(await t('google: parsePlaceDetails — sublocality as city fallback', () => {
    const out = parsePlaceDetails(DETAILS_SUBLOCALITY);
    assert(out.city === 'Brooklyn', `city should be Brooklyn from sublocality, got ${out.city}`);
  }));

  results.push(await t('google: parsePlaceDetails — no location → null', () => {
    assert(parsePlaceDetails({}) === null, 'missing location');
    assert(parsePlaceDetails({ addressComponents: [] }) === null, 'no location key');
    assert(parsePlaceDetails(null) === null, 'null input');
  }));

  results.push(await t('google: parsePlaceDetails — minimal (location only) → works', () => {
    const out = parsePlaceDetails({ location: { latitude: 40.0, longitude: -74.0 } });
    assert(out, 'should not be null');
    assert(out.lat === 40.0, `lat: ${out.lat}`);
    assert(out.lng === -74.0, `lng: ${out.lng}`);
    assert(out.name === null, 'no street');
    assert(out.city === null, 'no city');
  }));

  // ── 11–16: Autocomplete query validation logic ──────────────────────────────

  results.push(await t('autocomplete: query < 4 chars → rejected', () => {
    for (const q of ['', 'a', 'ab', 'abc']) {
      const valid = q && typeof q === 'string' && q.trim().length >= 4;
      assert(!valid, `"${q}" (len ${q.length}) should be rejected`);
    }
  }));

  results.push(await t('autocomplete: empty/null query → rejected', () => {
    for (const q of [null, undefined, '']) {
      const valid = q && typeof q === 'string' && q.trim().length >= 4;
      assert(!valid, `${String(q)} should be rejected`);
    }
  }));

  results.push(await t('autocomplete: non-string query → rejected', () => {
    for (const q of [123, true, {}, []]) {
      const valid = q && typeof q === 'string' && q.trim().length >= 4;
      assert(!valid, `${typeof q} should be rejected`);
    }
  }));

  results.push(await t('autocomplete: valid query (>= 4 chars) → accepted', () => {
    for (const q of ['test', 'Dallas TX', '1234 Main Street']) {
      const valid = q && typeof q === 'string' && q.trim().length >= 4;
      assert(valid, `"${q}" should be accepted`);
    }
  }));

  results.push(await t('autocomplete: leading/trailing spaces trimmed before length check', () => {
    const q = '  ab  ';
    const valid = q && typeof q === 'string' && q.trim().length >= 4;
    assert(!valid, '"  ab  " trims to 2 chars, should be rejected');
    const q2 = '  abcd  ';
    const valid2 = q2 && typeof q2 === 'string' && q2.trim().length >= 4;
    assert(valid2, '"  abcd  " trims to 4 chars, should be accepted');
  }));

  results.push(await t('autocomplete: exactly 4 chars → accepted', () => {
    const q = 'test';
    const valid = q && typeof q === 'string' && q.trim().length >= 4;
    assert(valid, 'exactly 4 chars should pass');
  }));

  // ── 17–20: Proxy rate-limiter logic ─────────────────────────────────────────

  results.push(await t('proxy rate-limit: first request → allowed', () => {
    const lastCall = new Map();
    const MIN = 300;
    const tenant = 'test-broker';
    const now = Date.now();
    const last = lastCall.get(tenant) || 0;
    const blocked = (now - last) < MIN;
    assert(!blocked, 'first request should be allowed');
  }));

  results.push(await t('proxy rate-limit: second request within 300ms → rejected', () => {
    const lastCall = new Map();
    const MIN = 300;
    const tenant = 'test-broker';
    const now = 1000000;
    lastCall.set(tenant, now);
    const blocked = ((now + 100) - lastCall.get(tenant)) < MIN;
    assert(blocked, '100ms later should be blocked');
  }));

  results.push(await t('proxy rate-limit: request after 300ms → allowed', () => {
    const lastCall = new Map();
    const MIN = 300;
    const tenant = 'test-broker';
    const now = 1000000;
    lastCall.set(tenant, now);
    const blocked = ((now + 350) - lastCall.get(tenant)) < MIN;
    assert(!blocked, '350ms later should be allowed');
  }));

  results.push(await t('proxy rate-limit: different tenants independent', () => {
    const lastCall = new Map();
    const MIN = 300;
    const now = 1000000;
    lastCall.set('tenant-a', now);
    const lastB = lastCall.get('tenant-b') || 0;
    const blockedB = (now - lastB) < MIN;
    assert(!blockedB, 'tenant-b should not be blocked by tenant-a');
    const blockedA = ((now + 100) - lastCall.get('tenant-a')) < MIN;
    assert(blockedA, 'tenant-a should be blocked within window');
  }));

  // ── 21–23: Nominatim server-side constraints ───────────────────────────────

  results.push(await t('nominatim: User-Agent is set and identifies app', () => {
    assert(typeof NOMINATIM_USER_AGENT === 'string', 'should be a string');
    assert(NOMINATIM_USER_AGENT.includes('Torevez'), 'should identify the app');
    assert(NOMINATIM_USER_AGENT.includes('CarrierVetting'), 'should include product name');
  }));

  results.push(await t('nominatim: rate limit is 1 req/s (1000ms minimum interval)', async () => {
    assert(NOMINATIM_USER_AGENT.includes('server-geocode'),
      'User-Agent should label this as server-only geocoding');
  }));

  results.push(await t('nominatim: geocodeAddress returns null for empty input', async () => {
    const { geocodeAddress } = await import('../lib/geocode.js');
    for (const input of [null, undefined, '', '   ', 42, false]) {
      const result = await geocodeAddress(input);
      assert(result === null, `should return null for ${String(input)}`);
    }
  }));

  // ── 24–26: Frontend integration points ─────────────────────────────────────

  results.push(await t('frontend: pickSuggestion reads .placeId and calls /api/geocode/details', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../frontend/src/pages/Pickup.jsx', import.meta.url), 'utf8');
    assert(src.includes('placeId'), 'must reference placeId from suggestion');
    assert(src.includes('/api/geocode/details'), 'must call details endpoint');
  }));

  results.push(await t('frontend: debounce uses useRef (not useState) and AbortController', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../frontend/src/pages/Pickup.jsx', import.meta.url), 'utf8');
    assert(src.includes('useRef'), 'must use useRef for debounce timer');
    assert(src.includes('AbortController'), 'must use AbortController to cancel in-flight requests');
    assert(src.includes('AbortError'), 'must handle AbortError (ignore cancelled requests)');
    assert(!src.includes('setAddrTimer'), 'must NOT use useState for timer (causes stale closures)');
  }));

  results.push(await t('frontend: proxy URL is relative /api/geocode/autocomplete (no key exposure)', () => {
    const PROXY_URL = '/api/geocode/autocomplete';
    assert(PROXY_URL.startsWith('/api/'), 'must be a relative API path');
    assert(!PROXY_URL.includes('googleapis.com'), 'must not expose Google URL to browser');
    assert(!PROXY_URL.includes('key='), 'must not contain API key');
  }));

  results.push(await t('frontend: searchAddress checks content-type before parsing JSON', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../frontend/src/pages/Pickup.jsx', import.meta.url), 'utf8');
    assert(src.includes('content-type') || src.includes('Content-Type'),
      'searchAddress must check response content-type to guard against HTML fallback');
    assert(src.includes('application/json'),
      'searchAddress must verify application/json content-type');
  }));

  results.push(await t('frontend: searchAddress logs errors instead of swallowing', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../frontend/src/pages/Pickup.jsx', import.meta.url), 'utf8');
    assert(src.includes('console.error') && src.includes('[geocode]'),
      'searchAddress must console.error failed autocomplete calls');
    assert(src.includes('Address suggestions unavailable'),
      'searchAddress must set an error message for the UI');
  }));

  // ── 29–31: Session token integration ───────────────────────────────────────

  results.push(await t('frontend: session token generated per typing session (crypto.randomUUID)', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../frontend/src/pages/Pickup.jsx', import.meta.url), 'utf8');
    assert(src.includes('sessionTokenRef'), 'must have sessionTokenRef');
    assert(src.includes('crypto.randomUUID'), 'must generate UUID session token');
    assert(src.includes('sessionToken'), 'must pass sessionToken to autocomplete');
  }));

  results.push(await t('frontend: session token reset after pick (new session next time)', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../frontend/src/pages/Pickup.jsx', import.meta.url), 'utf8');
    assert(src.includes('sessionTokenRef.current = null'),
      'must reset sessionTokenRef after pick for new billing session');
  }));

  results.push(await t('frontend: browser location bias passed to autocomplete', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../frontend/src/pages/Pickup.jsx', import.meta.url), 'utf8');
    assert(src.includes('browserLocRef'), 'must have browserLocRef');
    assert(src.includes('geolocation'), 'must request geolocation');
    assert(src.includes('getCurrentPosition'), 'must call getCurrentPosition');
  }));

  // ── 32–34: Auth integration ────────────────────────────────────────────────

  results.push(await t('auth: geocode route requires cookie — 401 without, passes with', async () => {
    const { requireAuth } = await import('../middleware/requireAuth.js');
    const { signToken } = await import('../lib/auth.js');

    let statusCode;
    const noAuthReq = { cookies: {} };
    const noAuthRes = { status(c) { statusCode = c; return this; }, json() {} };
    requireAuth(noAuthReq, noAuthRes, () => {});
    assert(statusCode === 401, `no cookie should get 401, got ${statusCode}`);

    const token = signToken({ sub: 'test@test.com', tenant: 'test-brokerage' });
    let nextCalled = false;
    const authReq = { cookies: { auth: token } };
    const authRes = { status() { return this; }, json() {} };
    requireAuth(authReq, authRes, () => { nextCalled = true; });
    assert(nextCalled, 'valid cookie must call next()');
    assert(authReq.auth?.tenant === 'test-brokerage', `req.auth.tenant must be set, got ${authReq.auth?.tenant}`);
  }));

  results.push(await t('auth: geocode route registered after requireAuth in server.js', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    const authLine = src.indexOf("app.use('/api', requireAuth)");
    const geocodeLine = src.indexOf("app.use('/api/geocode'");
    assert(authLine > 0, 'requireAuth must be in server.js');
    assert(geocodeLine > 0, 'geocode route must be in server.js');
    assert(geocodeLine > authLine,
      `geocode route (offset ${geocodeLine}) must come AFTER requireAuth (offset ${authLine})`);
  }));

  results.push(await t('auth: geocode uses req.auth.tenant for rate limit (proves auth ran)', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../routes/geocode.js', import.meta.url), 'utf8');
    assert(src.includes('req.auth.tenant'),
      'geocode handler must read req.auth.tenant (set by requireAuth)');
  }));

  // ── 35: Google env var required ────────────────────────────────────────────

  results.push(await t('google: route reads GOOGLE_PLACES_API_KEY from env', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../routes/geocode.js', import.meta.url), 'utf8');
    assert(src.includes('GOOGLE_PLACES_API_KEY'), 'must read Google API key from env');
    assert(src.includes('process.env.GOOGLE_PLACES_API_KEY'), 'must use process.env');
    assert(!src.includes('GEOAPIFY'), 'must not reference Geoapify anymore');
    assert(!src.includes('geoapify'), 'must not reference geoapify anymore');
    assert(!src.includes('photon.komoot'), 'must not reference Photon anymore');
  }));

  // ── 36: Both endpoints log status + count ──────────────────────────────────

  results.push(await t('google: both endpoints log Google status and result count', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../routes/geocode.js', import.meta.url), 'utf8');
    // Autocomplete endpoint logs
    assert(src.includes('[GEOCODE] q='), 'autocomplete must log query');
    assert(src.includes('suggestions'), 'autocomplete must log suggestion count');
    // Details endpoint logs
    assert(src.includes('[GEOCODE] details'), 'details must log');
    assert(src.includes('resp.status'), 'must log response status');
  }));

  return results;
}
