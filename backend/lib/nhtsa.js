// NHTSA vPIC VIN Decode — free, no API key required.
// https://vpic.nhtsa.dot.gov/api/

const VPIC_BASE = 'https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues';

// Body classes that count as truck-tractors (NHTSA BodyClass field).
const TRUCK_BODY_CLASSES = new Set([
  'truck-tractor',
  'truck - tractor',
  'truck',
  'incomplete - truck tractor',
  'incomplete',
]);

/**
 * Decode a VIN via NHTSA vPIC.
 * Returns { valid, isTruck, make, model, year, bodyClass, raw }
 * Never throws — returns { valid: false, error } on failure.
 */
export async function decodeVin(vin) {
  if (!vin || typeof vin !== 'string' || vin.trim().length < 11) {
    return { valid: false, isTruck: false, error: 'VIN too short (minimum 11 characters)' };
  }

  const cleaned = vin.trim().toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, '');
  if (cleaned.length !== 17) {
    return { valid: false, isTruck: false, error: `VIN must be 17 characters (got ${cleaned.length})` };
  }

  try {
    const url = `${VPIC_BASE}/${encodeURIComponent(cleaned)}?format=json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      return { valid: false, isTruck: false, error: `NHTSA returned HTTP ${res.status}` };
    }

    const json = await res.json();
    const r = json?.Results?.[0];
    if (!r) {
      return { valid: false, isTruck: false, error: 'No results from NHTSA' };
    }

    // ErrorCode "0" = no errors; anything else = decode issue
    const errorCode = String(r.ErrorCode ?? '').split(',')[0].trim();
    const hasError = errorCode !== '0' && errorCode !== '';

    const make      = r.Make      || null;
    const model     = r.Model     || null;
    const year      = r.ModelYear ? parseInt(r.ModelYear, 10) : null;
    const bodyClass = r.BodyClass || null;

    const bodyLower = (bodyClass ?? '').toLowerCase().trim();
    const isTruck   = TRUCK_BODY_CLASSES.has(bodyLower) ||
                      bodyLower.includes('truck') ||
                      bodyLower.includes('tractor');

    return {
      valid:     !hasError,
      isTruck,
      make,
      model,
      year:      isNaN(year) ? null : year,
      bodyClass,
      errorText: hasError ? (r.ErrorText || `Error code ${errorCode}`) : null,
      raw:       r,
    };
  } catch (e) {
    const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
    return {
      valid:   false,
      isTruck: false,
      error:   isTimeout ? 'NHTSA request timed out' : `NHTSA error: ${e.message}`,
    };
  }
}
