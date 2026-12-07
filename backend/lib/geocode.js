// Geocoding via Nominatim (OpenStreetMap) — free, no API key.
// Rate limit: max 1 request/second per Nominatim usage policy.
// Used to convert pickup addresses to lat/lng for geofence checks.

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';

/**
 * Geocode an address string to lat/lng.
 * Returns { lat, lng } or null on failure. Never throws.
 */
export async function geocodeAddress(address) {
  if (!address || typeof address !== 'string' || !address.trim()) return null;

  try {
    const params = new URLSearchParams({
      q: address.trim(),
      format: 'json',
      limit: '1',
      countrycodes: 'us',
    });
    const res = await fetch(`${NOMINATIM_URL}?${params}`, {
      headers: { 'User-Agent': 'Torevez-CarrierVetting/1.0' },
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
