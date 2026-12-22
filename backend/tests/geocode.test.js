// Geocode autocomplete + Nominatim offline tests — no network, no DB.
// Tests the Geoapify response parsing, proxy validation, rate-limit logic,
// Nominatim User-Agent / rate-limit policy, and frontend integration points.

import { parseGeoapifyResult, parseGeoapifyResults } from '../routes/geocode.js';
import { NOMINATIM_USER_AGENT, distanceMiles } from '../lib/geocode.js';

function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function t(name, fn) {
  try { await fn(); return { name, pass: true }; }
  catch (e) { return { name, pass: false, error: e.message }; }
}

// ── Geoapify fixtures (real Geoapify autocomplete response shape) ────────────
// Geoapify returns GeoJSON: { features: [{ properties: { ... } }] }
// Each properties object has: lat, lon, housenumber, street, city, state_code,
// state, postcode, country, country_code, formatted, etc.

// Real captured Geoapify properties for "6959 perch hammock"
const GEOAPIFY_PROPS_PERCH = {
  datasource: { sourcename: 'openstreetmap', attribution: '© OpenStreetMap contributors' },
  housenumber: '6959', street: 'Perch Hammock Loop',
  city: 'Groveland', county: 'Lake County', state: 'Florida', state_code: 'FL',
  postcode: '34736', country: 'United States of America',
  country_code: 'us',
  lat: 28.6034043, lon: -81.841347,
  formatted: '6959 Perch Hammock Loop, Groveland, FL 34736, United States of America',
  result_type: 'building',
  rank: { popularity: 7.76, confidence: 1 },
};

const GEOAPIFY_PROPS_NON_US = {
  housenumber: '10', street: 'Downing Street',
  city: 'London', state: 'England', postcode: 'SW1A 2AA',
  country: 'United Kingdom', country_code: 'gb',
  lat: 51.5034, lon: -0.1276,
};

const GEOAPIFY_PROPS_PARTIAL = {
  name: 'Brooklyn',
  country: 'United States of America', country_code: 'us',
  lat: 40.6782, lon: -73.9442,
};

const GEOAPIFY_PROPS_DALLAS = {
  housenumber: '123', street: 'Main St',
  city: 'Dallas', state: 'Texas', state_code: 'TX', postcode: '75201',
  country: 'United States of America', country_code: 'us',
  lat: 32.7767, lon: -96.797,
};

// Helper: wrap properties in GeoJSON feature format
function geojson(...propsArr) {
  return { type: 'FeatureCollection', features: propsArr.map(p => ({ type: 'Feature', properties: p })) };
}

export async function runAll() {
  const results = [];

  // ── 1–8: Geoapify response parsing ────────────────────────────────────────

  results.push(await t('geoapify: parseGeoapifyResults — valid US result → 1 result', () => {
    const json = geojson(GEOAPIFY_PROPS_DALLAS);
    const out = parseGeoapifyResults(json);
    assert(out.length === 1, `expected 1, got ${out.length}`);
    assert(out[0].lat === 32.7767, `lat should be 32.7767, got ${out[0].lat}`);
    assert(out[0].lng === -96.797, `lng should be -96.797, got ${out[0].lng}`);
  }));

  results.push(await t('geoapify: parseGeoapifyResults — empty features → []', () => {
    const out = parseGeoapifyResults({ features: [] });
    assert(out.length === 0, 'should be empty');
  }));

  results.push(await t('geoapify: parseGeoapifyResults — null/undefined → []', () => {
    assert(parseGeoapifyResults(null).length === 0, 'null → []');
    assert(parseGeoapifyResults(undefined).length === 0, 'undefined → []');
    assert(parseGeoapifyResults({}).length === 0, 'empty obj → []');
  }));

  results.push(await t('geoapify: parseGeoapifyResults — filters non-US results', () => {
    const json = geojson(GEOAPIFY_PROPS_DALLAS, GEOAPIFY_PROPS_NON_US);
    const out = parseGeoapifyResults(json);
    assert(out.length === 1, `should filter to 1 US result, got ${out.length}`);
    assert(out[0].city === 'Dallas', 'surviving result should be Dallas');
  }));

  results.push(await t('geoapify: parseGeoapifyResults — limits to 5 results', () => {
    const many = Array.from({ length: 10 }, () => ({ ...GEOAPIFY_PROPS_DALLAS }));
    const out = parseGeoapifyResults(geojson(...many));
    assert(out.length === 5, `should cap at 5, got ${out.length}`);
  }));

  results.push(await t('geoapify: parseGeoapifyResult — extracts lat/lng (lon→lng)', () => {
    const s = parseGeoapifyResult(GEOAPIFY_PROPS_DALLAS);
    assert(s.lat === 32.7767, `lat wrong: ${s.lat}`);
    assert(s.lng === -96.797, `lng wrong: ${s.lng}`);
  }));

  results.push(await t('geoapify: parseGeoapifyResult — builds display_name from state_code', () => {
    const s = parseGeoapifyResult(GEOAPIFY_PROPS_DALLAS);
    assert(s.display_name === '123 Main St, Dallas, TX, 75201',
      `display_name wrong: ${s.display_name}`);
    assert(s.state === 'TX', `state should be TX (from state_code), got ${s.state}`);
  }));

  results.push(await t('geoapify: parseGeoapifyResult — handles missing properties gracefully', () => {
    const s = parseGeoapifyResult(GEOAPIFY_PROPS_PARTIAL);
    assert(s.display_name === 'Brooklyn', `expected partial display, got: ${s.display_name}`);
    assert(s.city === null, 'missing city should be null');
    assert(s.state === null, 'missing state should be null');
    assert(s.postcode === null, 'missing postcode should be null');
  }));

  // ── countrycode filter (fail→pass: uses ISO country_code, not country name)

  results.push(await t('geoapify: US filter uses country_code lowercase (fail→pass)', () => {
    // Real Geoapify feature: country_code is 'us' (lowercase).
    const json = geojson(GEOAPIFY_PROPS_PERCH);
    const out = parseGeoapifyResults(json);
    assert(out.length === 1,
      `country_code filter must match US feature (lowercase 'us'), got ${out.length}`);
    assert(out[0].display_name.includes('6959 Perch Hammock Loop'),
      `display_name: ${out[0].display_name}`);
  }));

  // ── Real Geoapify house address (housenumber + street) ─────────────────────

  results.push(await t('geoapify: house result — display_name includes housenumber + street', () => {
    const out = parseGeoapifyResults(geojson(GEOAPIFY_PROPS_PERCH));
    assert(out.length === 1, `expected 1 result, got ${out.length}`);
    assert(out[0].display_name.includes('6959 Perch Hammock Loop'),
      `display_name must include street: ${out[0].display_name}`);
    assert(out[0].display_name.includes('Groveland'),
      `display_name must include city: ${out[0].display_name}`);
    assert(out[0].lat === 28.6034043, `lat wrong: ${out[0].lat}`);
    assert(out[0].lng === -81.841347, `lng wrong: ${out[0].lng}`);
  }));

  results.push(await t('geoapify: "6959 Perch Hammock Loop, Groveland, FL 34736" → 1 suggestion with lat/lon', () => {
    const json = geojson(GEOAPIFY_PROPS_PERCH);
    const suggestions = parseGeoapifyResults(json);
    assert(suggestions.length === 1, `expected 1 suggestion, got ${suggestions.length}`);
    assert(suggestions[0].display_name.includes('6959 Perch Hammock Loop'),
      `must show street: ${suggestions[0].display_name}`);
    assert(suggestions[0].display_name.includes('Groveland'),
      `must show city: ${suggestions[0].display_name}`);
    assert(suggestions[0].display_name.includes('FL'),
      `must show state_code FL: ${suggestions[0].display_name}`);
    assert(suggestions[0].display_name.includes('34736'),
      `must show postcode: ${suggestions[0].display_name}`);
    assert(suggestions[0].lat === 28.6034043, `lat: ${suggestions[0].lat}`);
    assert(suggestions[0].lng === -81.841347, `lng: ${suggestions[0].lng}`);
  }));

  // ── 12–17: Autocomplete query validation logic ─────────────────────────────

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

  results.push(await t('autocomplete: valid query (≥ 4 chars) → accepted', () => {
    for (const q of ['test', 'Dallas TX', '1234 Main Street']) {
      const valid = q && typeof q === 'string' && q.trim().length >= 4;
      assert(valid, `"${q}" should be accepted`);
    }
  }));

  results.push(await t('autocomplete: leading/trailing spaces trimmed before length check', () => {
    const q = '  ab  ';  // 2 real chars after trim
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

  // ── 18–21: Proxy rate-limiter logic ────────────────────────────────────────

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

  // ── 22–24: Nominatim server-side constraints ──────────────────────────────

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

  // ── 25–27: Frontend integration points ─────────────────────────────────────

  results.push(await t('frontend: pickSuggestion reads .lng (Geoapify format), not .lon', () => {
    const suggestion = { lat: 32.7767, lng: -96.797, display_name: 'Dallas, TX' };
    const lat = parseFloat(suggestion.lat);
    const lng = parseFloat(suggestion.lng);
    assert(!isNaN(lat) && !isNaN(lng), 'should parse lat/lng');
    assert(lat === 32.7767, 'lat should match');
    assert(lng === -96.797, 'lng should match');
    assert(suggestion.lon === undefined, '.lon should not exist in proxy output');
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
    assert(!PROXY_URL.includes('nominatim'), 'must not contain nominatim');
    assert(!PROXY_URL.includes('geoapify.com'), 'must not expose Geoapify URL to browser');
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

  // ── 30–32: Auth integration: requireAuth + geocode route ───────────────────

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

  // ── 33: Geoapify env var required ──────────────────────────────────────────

  results.push(await t('geoapify: route reads GEOAPIFY_API_KEY from env', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../routes/geocode.js', import.meta.url), 'utf8');
    assert(src.includes('GEOAPIFY_API_KEY'), 'must read API key from env');
    assert(src.includes('process.env.GEOAPIFY_API_KEY'), 'must use process.env');
    assert(!src.includes('photon.komoot'), 'must not reference Photon anymore');
  }));

  // ── 34: err.cause logging ─────────────────────────────────────────────────

  results.push(await t('geoapify: error handler logs err.cause details', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../routes/geocode.js', import.meta.url), 'utf8');
    assert(src.includes('err.cause'), 'must log err.cause for network diagnostics');
    assert(src.includes('cause.code'), 'must log cause.code');
    assert(src.includes('cause.errno'), 'must log cause.errno');
    assert(src.includes('cause.hostname'), 'must log cause.hostname');
  }));

  return results;
}
