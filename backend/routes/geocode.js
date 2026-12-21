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
 * Parse a single Geoapify result into a flat suggestion object.
 */
export function parseGeoapifyResult(r) {
  const lat = r.lat;
  const lng = r.lon;
  const streetParts = [r.housenumber, r.street].filter(Boolean);
  const streetLine = streetParts.join(' ') || r.name || null;
  const parts = [streetLine, r.city, r.state, r.postcode].filter(Boolean);
  return {
    lat,
    lng,
    display_name: parts.join(', '),
    name: streetLine,
    city: r.city || null,
    state: r.state || null,
    postcode: r.postcode || null,
    country: r.country || null,
  };
}

/**
 * Parse the full Geoapify response JSON into an array of US-only suggestions.
 * Filters by ISO country_code (not locale-dependent country name).
 * Returns at most 5 results.
 */
export function parseGeoapifyResults(json) {
  if (!json?.results?.length) return [];
  return json.results
    .filter(r => (r.country_code || '').toUpperCase() === 'US')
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
    const totalResults = json?.results?.length || 0;
    const results = parseGeoapifyResults(json);
    console.log(`[GEOCODE] q="${q.trim()}" — Geoapify ${resp.status}, ${totalResults} results, ${results.length} after US filter`);
    return res.json(results);
  } catch (err) {
    const cause = err.cause || {};
    console.error(`[GEOCODE] Geoapify fetch failed for q="${q.trim()}":`, err.message || err,
      '| cause:', { code: cause.code, errno: cause.errno, hostname: cause.hostname });
    return res.status(502).json({ error: `Geocode service unreachable: ${err.message || 'unknown'}` });
  }
});

export default router;
