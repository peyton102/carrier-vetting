// ── SMS BASIC Estimates — Monthly Refresh ─────────────────────────────────────
// Downloads the FMCSA SMS Results dataset (4y6x-dmck) and Census vehicle data
// (az4n-8mr2), computes BASIC percentiles using safety event groups (§3.3),
// and upserts results into sms_basic_estimates + sms_dataset_meta.
//
// Runs as a standalone cron (monthly-sms.js), never inside the web process.
// Memory budget: ~700K SMS rows × ~200B/row ≈ 140MB + census ≈ 180MB peak RSS.

import {
  BASIC_DEFS,
  getSegment,
  computePercentilesForBasic,
} from './sms.js';

const SOCRATA_BASE = 'https://data.transportation.gov/resource';
const SMS_DS       = '4y6x-dmck';    // SMS Results — ~674K rows
const CENSUS_DS    = 'az4n-8mr2';    // Census — vehicle columns for segmentation

// ── Socrata helpers ──────────────────────────────────────────────────────────

function rss() { return Math.round(process.memoryUsage().rss / 1024 / 1024); }

/**
 * Paginate through a Socrata dataset. Returns all rows.
 * Uses $order=dot_number for deterministic pagination.
 */
async function fetchAllPages(dataset, params, tag) {
  const limit = 50_000;
  const rows = [];
  let offset = 0;
  let pageNum = 0;
  while (true) {
    const qs = new URLSearchParams({ ...params, $limit: String(limit), $offset: String(offset), $order: 'dot_number' });
    const url = `${SOCRATA_BASE}/${dataset}.json?${qs}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Socrata HTTP ${res.status} for ${dataset} (offset ${offset})`);
    const page = await res.json();
    pageNum++;
    for (const r of page) rows.push(r);
    console.log(`[${tag}] Page ${pageNum}: ${page.length} rows (total: ${rows.length}, RSS ${rss()}MB)`);
    if (page.length < limit) break;
    offset += limit;
  }
  return rows;
}

/**
 * Fetch the row count from Socrata for integrity check.
 */
async function fetchCount(dataset, tag) {
  const url = `${SOCRATA_BASE}/${dataset}.json?$select=count(*)`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Socrata count HTTP ${res.status} for ${dataset}`);
  const json = await res.json();
  return parseInt(json[0]?.count ?? '0', 10);
}

/**
 * Fetch census vehicle columns for a batch of DOT numbers.
 * Returns Map<dot_number_string, censusRow>.
 */
async function fetchCensusBatch(dots, tag) {
  const census = new Map();
  const BATCH = 500;
  const totalBatches = Math.ceil(dots.length / BATCH);
  for (let i = 0; i < dots.length; i += BATCH) {
    const batch = dots.slice(i, i + BATCH);
    const batchNum = Math.floor(i / BATCH) + 1;
    const inClause = batch.map(d => `'${d}'`).join(',');
    const url = `${SOCRATA_BASE}/${CENSUS_DS}.json?` +
      `$select=dot_number,truck_units,owntract,trmtract,trptract,power_units` +
      `&$where=dot_number in(${inClause})&$limit=${BATCH + 100}`;

    if (batchNum % 100 === 1 || batchNum === totalBatches) {
      console.log(`[${tag}] Census batch ${batchNum}/${totalBatches} (RSS ${rss()}MB)`);
    }

    let data;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) { console.warn(`[${tag}] Census batch ${batchNum} HTTP ${res.status}`); break; }
        data = await res.json();
        break;
      } catch (err) {
        if (attempt < 2) {
          console.warn(`[${tag}] Census batch ${batchNum} retry ${attempt + 1}: ${err.message}`);
          await new Promise(r => setTimeout(r, 2000));
        } else {
          console.warn(`[${tag}] Census batch ${batchNum} gave up after 3 attempts`);
        }
      }
    }
    if (!data) continue;
    for (const r of data) {
      census.set(String(r.dot_number), {
        owntract:    parseInt(r.owntract || '0', 10) || 0,
        trmtract:    parseInt(r.trmtract || '0', 10) || 0,
        trptract:    parseInt(r.trptract || '0', 10) || 0,
        power_units: parseInt(r.power_units || '0', 10) || 0,
        truck_units: parseInt(r.truck_units || '0', 10) || 0,
      });
    }

    // Rate-limit: small pause every 50 batches to avoid Socrata throttling
    if (batchNum % 50 === 0 && i + BATCH < dots.length) {
      await new Promise(r => setTimeout(r, 500));
    }
  }
  console.log(`[${tag}] Census: ${census.size} of ${dots.length} DOTs resolved (RSS ${rss()}MB)`);
  return census;
}

// ── Main refresh function ────────────────────────────────────────────────────

/**
 * Full SMS BASIC estimates refresh.
 *
 * Steps:
 *   1. Count-check SMS dataset for integrity
 *   2. Fetch all SMS rows (paginated)
 *   3. Fetch census data for segmentation
 *   4. Build segment map, compute percentiles per BASIC
 *   5. Upsert results into sms_basic_estimates in batches
 *   6. Update sms_dataset_meta
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 */
export async function refreshSmsBasicEstimates(supabase) {
  const startTime = Date.now();
  console.log(`[SMS] Starting SMS basic estimates refresh (RSS ${rss()}MB)`);

  // ── 1. Count-check ─────────────────────────────────────────────────────
  const expectedCount = await fetchCount(SMS_DS, 'SMS');
  console.log(`[SMS] Expected row count: ${expectedCount}`);
  if (expectedCount < 500_000) {
    console.error(`[SMS] Suspiciously low count (${expectedCount}) — aborting to avoid partial data`);
    return;
  }

  // ── 2. Fetch all SMS rows ──────────────────────────────────────────────
  const smsRows = await fetchAllPages(SMS_DS, {}, 'SMS');
  if (smsRows.length < expectedCount * 0.95) {
    console.error(`[SMS] INCOMPLETE: fetched ${smsRows.length} of ${expectedCount} — aborting`);
    return;
  }
  console.log(`[SMS] Fetched ${smsRows.length} SMS rows (RSS ${rss()}MB)`);

  // ── 3. Fetch census for segmentation ───────────────────────────────────
  const allDots = [...new Set(smsRows.map(r => String(r.dot_number)))];
  const census = await fetchCensusBatch(allDots, 'SMS');

  // ── 4. Build segment map + compute percentiles ─────────────────────────
  const segmentMap = new Map();
  for (const dot of allDots) {
    segmentMap.set(dot, getSegment(census.get(dot)));
  }

  const segCounts = { combination: 0, straight: 0 };
  for (const seg of segmentMap.values()) segCounts[seg]++;
  console.log(`[SMS] Segments: ${segCounts.combination} combination, ${segCounts.straight} straight`);

  // Compute percentiles for each BASIC independently
  const basicResults = new Map(); // basicKey → Map<dot, percentile>
  for (const def of BASIC_DEFS) {
    const pctMap = computePercentilesForBasic(smsRows, def, segmentMap);
    basicResults.set(def.key, pctMap);
    const eligible = pctMap.size;
    const ranked = [...pctMap.values()].filter(v => v > 0).length;
    console.log(`[SMS] ${def.label}: ${eligible} eligible (${ranked} ranked, ${eligible - ranked} clean)`);
  }

  // Extract contr_subst_ac flags
  const acFlags = new Map();
  for (const row of smsRows) {
    const ac = row.contr_subst_ac;
    if (ac == null) continue;
    acFlags.set(String(row.dot_number),
      ac === true || ac === 'true' || ac === 'Y' || ac === 'Yes');
  }

  // Determine dataset as-of date from the data (use metadata if available, else today)
  // The SMS dataset is updated monthly; we use today's date as approximation.
  const datasetAsOf = new Date().toISOString().slice(0, 10);

  // ── 5. Build DB rows + upsert ──────────────────────────────────────────
  console.log(`[SMS] Building ${allDots.length} DB rows…`);
  const dbRows = [];
  for (const dot of allDots) {
    const row = {
      dot_number:           dot,
      in_sms_dataset:       true,
      unsafe_driving:       basicResults.get('unsafeDriving')?.get(dot) ?? null,
      crash_indicator:      null, // not computable from public dataset
      hos:                  basicResults.get('hos')?.get(dot) ?? null,
      vehicle_maintenance:  basicResults.get('vehicleMaintenance')?.get(dot) ?? null,
      driver_fitness:       basicResults.get('driverFitness')?.get(dot) ?? null,
      controlled_substances: basicResults.get('controlledSubstances')?.get(dot) ?? null,
      hazmat:               null, // not computable from public dataset
      contr_subst_ac:       acFlags.get(dot) ?? null,
      segment:              segmentMap.get(dot) || 'straight',
      dataset_as_of:        datasetAsOf,
      computed_at:          new Date().toISOString(),
    };
    dbRows.push(row);
  }

  const UPSERT_BATCH = 200;
  let upsertErrors = 0;
  for (let i = 0; i < dbRows.length; i += UPSERT_BATCH) {
    const batch = dbRows.slice(i, i + UPSERT_BATCH);
    const { error } = await supabase
      .from('sms_basic_estimates')
      .upsert(batch, { onConflict: 'dot_number' });
    if (error) {
      upsertErrors++;
      console.error(`[SMS] Upsert error at offset ${i}: ${error.message}`);
      if (upsertErrors >= 5) {
        console.error(`[SMS] Too many upsert errors (${upsertErrors}) — aborting`);
        return;
      }
    }
    if ((i / UPSERT_BATCH) % 500 === 0 && i > 0) {
      console.log(`[SMS] Upserted ${i} of ${dbRows.length} (RSS ${rss()}MB)`);
    }
  }
  console.log(`[SMS] Upserted ${dbRows.length} rows (${upsertErrors} errors)`);

  // ── 6. Update metadata ─────────────────────────────────────────────────
  const { error: metaError } = await supabase
    .from('sms_dataset_meta')
    .upsert([{
      id:            'current',
      dataset_as_of: datasetAsOf,
      carrier_count: dbRows.length,
      computed_at:   new Date().toISOString(),
      peak_rss_mb:   rss(),
    }], { onConflict: 'id' });
  if (metaError) {
    console.error(`[SMS] Metadata upsert error: ${metaError.message}`);
  }

  // Update daily_load_status for freshness tracking
  await supabase
    .from('daily_load_status')
    .upsert([{
      table_name:       'sms_basic_estimates',
      last_verified_at: new Date().toISOString(),
    }], { onConflict: 'table_name' });

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[SMS] Refresh complete — ${dbRows.length} DOTs, ${elapsed}s, peak RSS ${rss()}MB`);
}
