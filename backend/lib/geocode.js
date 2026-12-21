// Geocoding via Nominatim (OpenStreetMap) — free, no API key.
// Used ONLY for server-side one-off geocoding (pickup address → lat/lng).
// NOT used for autocomplete — that goes through Photon (see routes/geocode.js).
//
// Nominatim usage policy: max 1 request/second, proper User-Agent, no
// autocomplete/search-as-you-type.  We enforce the 1 req/s limit here.

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT    = 'Torevez-CarrierVetting/1.0 (server-geocode)';
const MIN_INTERVAL_MS = 1000;  // 1 request per second (Nominatim policy)

export { USER_AGENT as NOMINATIM_USER_AGENT };

let lastNominatimCall = 0;

/**
 * Wait until at least MIN_INTERVAL_MS has passed since the last Nominatim call.
 */
async function respectRateLimit() {
  const now = Date.now();
  const wait = MIN_INTERVAL_MS - (now - lastNominatimCall);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastNominatimCall = Date.now();
}

/**
 * Geocode an address string to lat/lng via Nominatim.
 * Returns { lat, lng } or null on failure. Never throws.
 */
export async function geocodeAddress(address) {
  if (!address || typeof address !== 'string' || !address.trim()) return null;

  try {
    await respectRateLimit();

    const params = new URLSearchParams({
      q: address.trim(),
      format: 'json',
      limit: '1',
      countrycodes: 'us',
    });
    const res = await fetch(`${NOMINATIM_URL}?${params}`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;

    const results = await res.json();
    if (!Array.isArray(results) || results.length === 0) return null;

    const lat = parseFloat(results[0].lat);
    const lng = parseFloat(results[0].lon);
    if (isNaN(lat) || isNaN(lng)) return null;

    return { lat, lng };
  } catch {
    return null;
  }
}

/**
 * Haversine distance between two points in miles.
 */
export function distanceMiles(lat1, lng1, lat2, lng2) {
  const R = 3958.8; // Earth radius in miles
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
