// ── Geocode proxy routes ──────────────────────────────────────────────────────
// Proxies address autocomplete through Photon (photon.komoot.io) so the
// browser never calls a geocoding service directly (no key exposure, no
// Nominatim usage-policy violations).
//
// Photon is free, OSM-based, and explicitly allows autocomplete.
// Mounted under /api (behind requireAuth).

import express from 'express';

const router = express.Router();

const PHOTON_URL = 'https://photon.komoot.io/api';
const MIN_QUERY_LEN = 4;
const MIN_INTERVAL_MS = 300;        // per-tenant rate limit
const PHOTON_TIMEOUT_MS = 5000;

// In-memory per-tenant rate limiter
const lastCall = new Map();

/**
 * Parse a single Photon GeoJSON feature into a flat suggestion object.
 */
export function parsePhotonFeature(f) {
  const props = f.properties || {};
  const coords = f.geometry?.coordinates || [];
  const lng = coords[0];
  const lat = coords[1];
  // Build street line: "6959 Perch Hammock Loop" (housenumber + street)
  const streetParts = [props.housenumber, props.street].filter(Boolean);
  const streetLine = streetParts.join(' ') || props.name || null;
  const parts = [streetLine, props.city, props.state, props.postcode].filter(Boolean);
  return {
    lat,
    lng,
    display_name: parts.join(', '),
    name: streetLine,
    city: props.city || null,
    state: props.state || null,
    postcode: props.postcode || null,
    country: props.country || null,
  };
}

/**
 * Parse the full Photon response JSON into an array of US-only suggestions.
 * Filters by ISO countrycode (not the locale-dependent country name).
 * Returns at most 5 results.
 */
export function parsePhotonResults(json) {
  if (!json?.features?.length) return [];
  return json.features
    .filter(f => (f.properties?.countrycode || '').toUpperCase() === 'US')
    .slice(0, 5)
    .map(parsePhotonFeature);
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

  try {
    const params = new URLSearchParams({
      q: q.trim(),
      limit: '8',      // fetch a few extra so we still have 5 after US filter
      lang: 'en',
    });
    const resp = await fetch(`${PHOTON_URL}?${params}`, {
      headers: { 'User-Agent': 'Torevez-CarrierVetting/1.0' },
      signal: AbortSignal.timeout(PHOTON_TIMEOUT_MS),
    });
    if (!resp.ok) {
      console.error(`[GEOCODE] Photon returned ${resp.status} for q="${q.trim()}"`);
      return res.status(502).json({ error: `Photon returned ${resp.status}` });
    }
    const json = await resp.json();
    const totalFeatures = json?.features?.length || 0;
    const results = parsePhotonResults(json);
    console.log(`[GEOCODE] q="${q.trim()}" — Photon ${resp.status}, ${totalFeatures} features, ${results.length} after US filter`);
    return res.json(results);
  } catch (err) {
    console.error(`[GEOCODE] Photon fetch failed for q="${q.trim()}":`, err.message || err);
    return res.status(502).json({ error: `Photon unreachable: ${err.message || 'unknown'}` });
  }
});

export default router;
