// ── Geocode proxy routes ──────────────────────────────────────────────────────
// Proxies address autocomplete through Geoapify so the browser never calls a
// geocoding service directly (no key exposure).
//
// Geoapify free tier: 3,000 requests/day, autocomplete allowed.
// Mounted under /api (behind requireAuth).

import express from 'express';

const router = express.Router();

const GEOAPIFY_URL = 'https://api.geoapify.com/v1/geocode/autocomplete';
const MIN_QUERY_LEN = 4;
const MIN_INTERVAL_MS = 300;        // per-tenant rate limit
const GEOAPIFY_TIMEOUT_MS = 5000;

// In-memory per-tenant rate limiter
const lastCall = new Map();

/**
 * Parse a single Geoapify feature's properties into a flat suggestion object.
 * Geoapify properties: { lat, lon, housenumber, street, city, state_code,
 *                        postcode, country_code, formatted, ... }
 */
export function parseGeoapifyResult(p) {
  const lat = p.lat;
  const lng = p.lon;
  const streetParts = [p.housenumber, p.street].filter(Boolean);
  const streetLine = streetParts.join(' ') || p.name || null;
  const state = p.state_code || p.state || null;
  const parts = [streetLine, p.city, state, p.postcode].filter(Boolean);
  return {
    lat,
    lng,
    display_name: parts.join(', '),
    name: streetLine,
    city: p.city || null,
    state,
    postcode: p.postcode || null,
    country: p.country || null,
  };
}

/**
 * Parse the full Geoapify GeoJSON response into an array of US-only suggestions.
 * Geoapify autocomplete returns { features: [{ properties: { ... } }] }.
 * Filters by ISO country_code (not locale-dependent country name).
 * Returns at most 5 results.
 */
export function parseGeoapifyResults(json) {
  const features = json?.features;
  if (!Array.isArray(features) || !features.length) return [];
  return features
    .map(f => f.properties)
    .filter(p => p && (p.country_code || '').toLowerCase() === 'us')
    .slice(0, 5)
    .map(parseGeoapifyResult);
}

// ── GET /api/geocode/autocomplete?q=... ──────────────────────────────────────
router.get('/autocomplete', async (req, res) => {
  const q = req.query.q;
  if (!q || typeof q !== 'string' || q.trim().length < MIN_QUERY_LEN) {
    return res.status(400).json({ error: 'Query must be at least 4 characters' });
  }

  // Per-tenant rate limit (300 ms cooldown)
  const tenant = req.auth.tenant;
  const now = Date.now();
  const last = lastCall.get(tenant) || 0;
  if (now - last < MIN_INTERVAL_MS) {
    return res.status(429).json({ error: 'Too many requests — wait before retrying' });
  }
  lastCall.set(tenant, now);

  const apiKey = process.env.GEOAPIFY_API_KEY;
  if (!apiKey) {
    console.error('[GEOCODE] GEOAPIFY_API_KEY not set');
    return res.status(502).json({ error: 'Geocode service not configured' });
  }

  try {
    const params = new URLSearchParams({
      text: q.trim(),
      limit: '8',
      lang: 'en',
      filter: 'countrycode:us',
      apiKey,
    });
    const resp = await fetch(`${GEOAPIFY_URL}?${params}`, {
      signal: AbortSignal.timeout(GEOAPIFY_TIMEOUT_MS),
    });
    if (!resp.ok) {
      console.error(`[GEOCODE] Geoapify returned ${resp.status} for q="${q.trim()}"`);
      return res.status(502).json({ error: `Geoapify returned ${resp.status}` });
    }
    const json = await resp.json();
    const totalFeatures = json?.features?.length || 0;
    const results = parseGeoapifyResults(json);
    console.log(`[GEOCODE] q="${q.trim()}" — Geoapify ${resp.status}, ${totalFeatures} features, ${results.length} after US filter`);
    return res.json(results);
  } catch (err) {
    const cause = err.cause || {};
    console.error(`[GEOCODE] Geoapify fetch failed for q="${q.trim()}":`, err.message || err,
      '| cause:', { code: cause.code, errno: cause.errno, hostname: cause.hostname });
    return res.status(502).json({ error: `Geocode service unreachable: ${err.message || 'unknown'}` });
  }
});

export default router;
