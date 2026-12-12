// ── SAFER Snapshot Cache ──────────────────────────────────────────────────────
// Shared by monitoring and lookup. Avoids redundant SAFER HTML fetches.
//
// Two layers:
//  1. Per-run in-memory Map (dedupes within a single monitoring run, cross-tenant)
//  2. DB table safer_snapshot_cache (24h TTL, persists across runs)
//
// Flow: memory map → DB cache → live fetch → upsert DB + store in map.

import { parseSaferInspections, parseSaferSnapshotDate } from '../routes/fmcsa.js';

const SAFER_BASE = 'https://safer.fmcsa.dot.gov';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Fetch parsed SAFER inspection data for a DOT, using cache layers.
 *
 * @param {string|number} dot
 * @param {object}        opts
 * @param {object}        [opts.supabase]  — Supabase client (for DB cache)
 * @param {Map}           [opts.runCache]  — per-run in-memory Map (DOT string → result)
 * @param {object}        [opts.stats]     — { cacheHits, liveFetches } counter object
 * @param {Date}          [opts.now]       — current time (for testing)
 * @returns {object|null} { vehicleOosPct, driverOosPct, vehicleInsp, driverInsp, vehicleOosInsp, driverOosInsp, snapshotDate } or null
 */
export async function fetchSaferCached(dot, opts = {}) {
  const dotStr = String(dot);
  const { supabase, runCache, stats, now = new Date() } = opts;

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
        .select('vehicle_insp, driver_insp, vehicle_oos_pct, driver_oos_pct, vehicle_oos_insp, driver_oos_insp, safer_snapshot_date, fetched_at')
        .eq('dot_number', dotStr)
        .maybeSingle();

      if (row && row.fetched_at) {
        const age = now.getTime() - new Date(row.fetched_at).getTime();
        if (age < CACHE_TTL_MS) {
          const cached = {
            vehicleInsp:    row.vehicle_insp,
            driverInsp:     row.driver_insp,
            vehicleOosPct:  row.vehicle_oos_pct != null ? Number(row.vehicle_oos_pct) : null,
            driverOosPct:   row.driver_oos_pct  != null ? Number(row.driver_oos_pct)  : null,
            vehicleOosInsp: row.vehicle_oos_insp,
            driverOosInsp:  row.driver_oos_insp,
            snapshotDate:   row.safer_snapshot_date || null,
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

  // Layer 3: live fetch
  let result = null;
  try {
    const url = `${SAFER_BASE}/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=${dot}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const html = await res.text();
      const insp = parseSaferInspections(html);
      if (insp) {
        result = { ...insp, snapshotDate: parseSaferSnapshotDate(html) };
      }
    }
  } catch (e) {
    console.warn(`[SAFER-CACHE] Live fetch failed for DOT ${dot}: ${e.message}`);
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
