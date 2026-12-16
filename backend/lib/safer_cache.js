// ── SAFER Snapshot Cache ──────────────────────────────────────────────────────
// Shared by monitoring and lookup. Avoids redundant SAFER HTML fetches.
//
// Two layers:
//  1. Per-run in-memory Map (dedupes within a single monitoring run, cross-tenant)
//  2. DB table safer_snapshot_cache (24h TTL, persists across runs)
//
// Flow: memory map → DB cache → live fetch → upsert DB + store in map.
//
// Returns the full parsed SAFER shape (inspections + phone + crashes + oos
// averages + mileage + snapshotDate) so both monitoring and lookup can share it.

import {
  parseSaferInspections,
  parseSaferSnapshotDate,
  parseSaferPhone,
  parseSaferCrashes,
  parseSaferOosAverages,
  parseSaferMileage,
} from '../routes/fmcsa.js';

// Normalize a date to MM/DD/YYYY. Handles ISO (from Postgres) and passthrough for MM/DD/YYYY.
function fmtDate(v) {
  if (!v) return v;
  const s = String(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : s;
}

const SAFER_BASE = 'https://safer.fmcsa.dot.gov';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function isSaferRetryable(e, status) {
  if (status != null) return status >= 500;
  return (
    e?.name === 'TimeoutError' ||
    e?.name === 'AbortError'   ||
    e?.code === 'ECONNRESET'   ||
    e?.code === 'ENOTFOUND'    ||
    e?.code === 'ECONNREFUSED'
  );
}

/** Parse all SAFER data from HTML into the canonical flat shape. */
function parseAll(html) {
  const insp = parseSaferInspections(html);
  if (!insp) return null;
  return {
    ...insp,
    snapshotDate: parseSaferSnapshotDate(html),
    phone:    parseSaferPhone(html)       || '',
    crashes:  parseSaferCrashes(html)     || null,
    oos:      parseSaferOosAverages(html) || null,
    mileage:  parseSaferMileage(html)     || null,
  };
}

/**
 * Fetch parsed SAFER data for a DOT, using cache layers.
 *
 * @param {string|number} dot
 * @param {object}        opts
 * @param {object}        [opts.supabase]    — Supabase client (for DB cache)
 * @param {Map}           [opts.runCache]    — per-run in-memory Map (DOT string → result)
 * @param {object}        [opts.stats]       — { cacheHits, liveFetches } counter object
 * @param {Date}          [opts.now]         — current time (for testing)
 * @param {boolean}       [opts.retryOnce]   — retry once on timeout/5xx (for lookup)
 * @returns {object|null} Full SAFER shape or null
 */
export async function fetchSaferCached(dot, opts = {}) {
  const dotStr = String(dot);
  const { supabase, runCache, stats, now = new Date(), retryOnce = false } = opts;

  // Layer 1: per-run in-memory map
  if (runCache?.has(dotStr)) {
    if (stats) stats.cacheHits++;
    return runCache.get(dotStr);
  }

  // Layer 2: DB cache (24h TTL)
  if (supabase) {
    try {
      const { data: row } = await supabase
        .from('safer_snapshot_cache')
        .select('vehicle_insp, driver_insp, vehicle_oos_pct, driver_oos_pct, vehicle_oos_insp, driver_oos_insp, safer_snapshot_date, safer_extra, fetched_at')
        .eq('dot_number', dotStr)
        .maybeSingle();

      if (row && row.fetched_at) {
        const age = now.getTime() - new Date(row.fetched_at).getTime();
        if (age < CACHE_TTL_MS) {
          const extra = row.safer_extra || {};
          const cached = {
            vehicleInsp:    row.vehicle_insp,
            driverInsp:     row.driver_insp,
            vehicleOosPct:  row.vehicle_oos_pct != null ? Number(row.vehicle_oos_pct) : null,
            driverOosPct:   row.driver_oos_pct  != null ? Number(row.driver_oos_pct)  : null,
            vehicleOosInsp: row.vehicle_oos_insp,
            driverOosInsp:  row.driver_oos_insp,
            snapshotDate:   fmtDate(row.safer_snapshot_date) || null,
            phone:    extra.phone   ?? '',
            crashes:  extra.crashes ?? null,
            oos:      extra.oos     ?? null,
            mileage:  extra.mileage ?? null,
          };
          if (runCache) runCache.set(dotStr, cached);
          if (stats) stats.cacheHits++;
          return cached;
        }
      }
    } catch (e) {
      console.warn(`[SAFER-CACHE] DB read failed for DOT ${dot}: ${e.message}`);
    }
  }

  // Layer 3: live fetch (with optional retry for lookup)
  let result = null;
  const url = `${SAFER_BASE}/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=${dot}`;

  async function attempt() {
    const res = await fetch(url, { signal: AbortSignal.timeout(retryOnce ? 12_000 : 10_000) });
    if (!res.ok) {
      const err = new Error(`SAFER HTTP ${res.status}`);
      err._httpStatus = res.status;
      throw err;
    }
    return res.text();
  }

  try {
    const html = await attempt();
    result = parseAll(html);
  } catch (e) {
    if (retryOnce && isSaferRetryable(e, e?._httpStatus)) {
      console.warn(`[SAFER-CACHE] DOT ${dot} — attempt 1 failed (${e.message}), retrying in 2s`);
      await new Promise(r => setTimeout(r, 2000));
      try {
        const html = await attempt();
        result = parseAll(html);
      } catch (e2) {
        console.warn(`[SAFER-CACHE] DOT ${dot} — attempt 2 failed (${e2.message}), giving up`);
      }
    } else {
      console.warn(`[SAFER-CACHE] Live fetch failed for DOT ${dot}: ${e.message}`);
    }
  }
  if (stats) stats.liveFetches++;

  // Upsert to DB cache
  if (supabase && result) {
    try {
      await supabase.from('safer_snapshot_cache').upsert({
        dot_number:          dotStr,
        vehicle_insp:        result.vehicleInsp,
        driver_insp:         result.driverInsp,
        vehicle_oos_pct:     result.vehicleOosPct,
        driver_oos_pct:      result.driverOosPct,
        vehicle_oos_insp:    result.vehicleOosInsp,
        driver_oos_insp:     result.driverOosInsp,
        safer_snapshot_date: result.snapshotDate || null,
        safer_extra: {
          phone:   result.phone   || '',
          crashes: result.crashes || null,
          oos:     result.oos     || null,
          mileage: result.mileage || null,
        },
        fetched_at:          now.toISOString(),
      }, { onConflict: 'dot_number' });
    } catch (e) {
      console.warn(`[SAFER-CACHE] DB upsert failed for DOT ${dot}: ${e.message}`);
    }
  }

  // Store in per-run map (even null — prevents re-fetching a failed DOT)
  if (runCache) runCache.set(dotStr, result);
  return result;
}
