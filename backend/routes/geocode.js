// ── Geocode proxy routes — Google Places API (New) ──────────────────────────
// Proxies autocomplete + place details through our backend so the browser
// never calls Google directly (no key exposure).
//
// Session tokens: frontend generates a UUID per typing session and sends it
// with every autocomplete request + the final details pick.  Google bills
// one autocomplete session + details as a single session ($0.017).
//
// Google Places API (New) free tier: $200/month credit ≈ 11,764 sessions.
// Mounted under /api (behind requireAuth).

import express from 'express';

const router = express.Router();

const AUTOCOMPLETE_URL = 'https://places.googleapis.com/v1/places:autocomplete';
const DETAILS_BASE     = 'https://places.googleapis.com/v1/places';
const MIN_QUERY_LEN    = 4;
const MIN_INTERVAL_MS  = 300;        // per-tenant rate limit
const GOOGLE_TIMEOUT_MS = 5000;

// In-memory per-tenant rate limiter
const lastCall = new Map();

/**
 * Parse a Google Places Autocomplete (New) response into suggestion objects.
 * Input shape: { suggestions: [{ placePrediction: { placeId, text, structuredFormat } }] }
 * Returns at most 5 results.
 */
export function parseAutocompleteSuggestions(json) {
  const suggestions = json?.suggestions;
  if (!Array.isArray(suggestions) || !suggestions.length) return [];
  return suggestions
    .filter(s => s.placePrediction)
    .slice(0, 5)
    .map(s => {
      const p = s.placePrediction;
      return {
        placeId: p.placeId,
        display_name: p.text?.text || '',
        mainText: p.structuredFormat?.mainText?.text || '',
        secondaryText: p.structuredFormat?.secondaryText?.text || '',
      };
    });
}

/**
 * Parse a Google Place Details (New) response into a flat address object.
 * Input shape: { location: { latitude, longitude }, formattedAddress, addressComponents: [...] }
 */
export function parsePlaceDetails(json) {
  const loc = json?.location;
  if (!loc) return null;

  const components = json.addressComponents || [];
  const get      = (type) => components.find(c => c.types?.includes(type))?.longText  || null;
  const getShort = (type) => components.find(c => c.types?.includes(type))?.shortText || null;

  const streetNumber = get('street_number');
  const route        = get('route');
  const streetParts  = [streetNumber, route].filter(Boolean);
  const streetLine   = streetParts.join(' ') || null;
  const city     = get('locality') || get('sublocality') || null;
  const state    = getShort('administrative_area_level_1') || null;
  const postcode = get('postal_code') || null;

  return {
    lat: loc.latitude,
    lng: loc.longitude,
    display_name: json.formattedAddress || [streetLine, city, state, postcode].filter(Boolean).join(', '),
    name: streetLine,
    city,
    state,
    postcode,
  };
}

// ── GET /api/geocode/autocomplete?q=...&sessionToken=...&lat=...&lng=... ─────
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

  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) {
    console.error('[GEOCODE] GOOGLE_PLACES_API_KEY not set');
    return res.status(502).json({ error: 'Geocode service not configured' });
  }

  try {
    const body = {
      input: q.trim(),
      includedRegionCodes: ['us'],
    };
    if (req.query.sessionToken) body.sessionToken = req.query.sessionToken;

    // Location bias: browser coords if available
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    if (!isNaN(lat) && !isNaN(lng)) {
      body.locationBias = {
        circle: { center: { latitude: lat, longitude: lng }, radius: 50000.0 },
      };
    }

    const resp = await fetch(AUTOCOMPLETE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      console.error(`[GEOCODE] Google Places returned ${resp.status} for q="${q.trim()}"`, errText);
      return res.status(502).json({ error: `Google Places returned ${resp.status}` });
    }

    const json = await resp.json();
    const results = parseAutocompleteSuggestions(json);
    console.log(`[GEOCODE] q="${q.trim()}" — Google ${resp.status}, ${results.length} suggestions`);
    return res.json(results);
  } catch (err) {
    console.error(`[GEOCODE] Google Places fetch failed for q="${q.trim()}":`, err.message || err);
    return res.status(502).json({ error: `Geocode service unreachable: ${err.message || 'unknown'}` });
  }
});

// ── GET /api/geocode/details?placeId=...&sessionToken=... ────────────────────
// Called when user picks a suggestion.  Resolves lat/lng + address components.
// Sending the same sessionToken as autocomplete makes Google bill as one session.
router.get('/details', async (req, res) => {
  const { placeId, sessionToken } = req.query;
  if (!placeId || typeof placeId !== 'string') {
    return res.status(400).json({ error: 'placeId is required' });
  }

  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) {
    console.error('[GEOCODE] GOOGLE_PLACES_API_KEY not set');
    return res.status(502).json({ error: 'Geocode service not configured' });
  }

  try {
    const url = new URL(`${DETAILS_BASE}/${encodeURIComponent(placeId)}`);
    if (sessionToken) url.searchParams.set('sessionToken', sessionToken);

    const resp = await fetch(url.toString(), {
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'location,formattedAddress,addressComponents',
      },
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      console.error(`[GEOCODE] Google Place Details returned ${resp.status} for placeId="${placeId}"`, errText);
      return res.status(502).json({ error: `Google Place Details returned ${resp.status}` });
    }

    const json = await resp.json();
    const result = parsePlaceDetails(json);
    console.log(`[GEOCODE] details placeId="${placeId}" — Google ${resp.status}, lat=${result?.lat}, lng=${result?.lng}`);

    if (!result) {
      return res.status(502).json({ error: 'Could not resolve place details' });
    }
    return res.json(result);
  } catch (err) {
    console.error(`[GEOCODE] Google Place Details failed for placeId="${placeId}":`, err.message || err);
    return res.status(502).json({ error: `Geocode service unreachable: ${err.message || 'unknown'}` });
  }
});

export default router;
