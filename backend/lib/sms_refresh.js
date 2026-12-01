// ── SMS BASIC Estimates — Daily Refresh ──────────────────────────────────────
// Downloads the FMCSA SMS Results dataset (4y6x-dmck) and Census vehicle data
// (az4n-8mr2), computes BASIC percentiles using safety event groups (§3.3),
// and upserts results into sms_basic_estimates + sms_dataset_meta.
//
// Runs as a standalone cron (daily-sms.js), never inside the web process.
//
// Key behaviours:
//   • Checks Socrata rowsUpdatedAt — skips if dataset unchanged since last run
//   • Atomic: sms_dataset_meta only updated AFTER all rows upserted successfully
//   • Diff-only: reads existing DB rows, only upserts rows whose values changed
//   • DRY_RUN=true: read-only network, zero Supabase writes, reports stats
//
// Memory optimization: raw Socrata rows are pre-parsed to compact numeric arrays
// during download, and intermediate structures are explicitly freed between phases
// to keep peak RSS under 400MB with 674K rows.

import {
  BASIC_DEFS,
  getSegment,
  findSafetyEventGroup,
} from './sms.js';

const SOCRATA_BASE = 'https://data.transportation.gov/resource';
const SOCRATA_META = 'https://data.transportation.gov/api/views';
const SMS_DS       = '4y6x-dmck';    // SMS Results — ~674K rows
const CENSUS_DS    = 'az4n-8mr2';    // Census — vehicle columns for segmentation

// ── Helpers ──────────────────────────────────────────────────────────────────

function rss() { return Math.round(process.memoryUsage().rss / 1024 / 1024); }

// ── Compact per-DOT storage ─────────────────────────────────────────────────
// Pre-parse each DOT's needed columns into a flat JS array of numbers.
// Slot layout:
//   [0] unsafe_driv_insp_w_viol   [1] unsafe_driv_measure
//   [2] driver_insp_total         [3] hos_driv_measure
//   [4] hos_driv_insp_w_viol      [5] vehicle_insp_total
//   [6] veh_maint_measure         [7] veh_maint_insp_w_viol
//   [8] contr_subst_insp_w_viol   [9] contr_subst_measure
//  [10] driv_fit_measure         [11] driv_fit_insp_w_viol
const SLOT_MAP = {
  unsafe_driv_insp_w_viol: 0, unsafe_driv_measure: 1,
  driver_insp_total: 2, hos_driv_measure: 3,
  hos_driv_insp_w_viol: 4, vehicle_insp_total: 5,
  veh_maint_measure: 6, veh_maint_insp_w_viol: 7,
  contr_subst_insp_w_viol: 8, contr_subst_measure: 9,
  driv_fit_measure: 10, driv_fit_insp_w_viol: 11,
};
const SLOT_COLS = Object.keys(SLOT_MAP);

function extractEntry(raw) {
  const nums = new Array(12);
  for (let i = 0; i < SLOT_COLS.length; i++) {
    nums[i] = parseFloat(raw[SLOT_COLS[i]] || '0') || 0;
  }
  // contr_subst_ac: undefined = absent, true/false = known
  let ac;
  if (raw.contr_subst_ac != null) {
    const v = raw.contr_subst_ac;
    ac = v === true || v === 'true' || v === 'Y' || v === 'Yes';
  }
  return [String(raw.dot_number), nums, ac];
}

/**
 * Stream-paginate through SMS dataset. Returns [dot, nums, ac] tuples.
 * Pages are parsed → compacted → discarded to minimize peak RSS.
 * Uses smaller 20K-row pages to reduce transient JSON.parse memory.
 */
async function fetchSmsCompact(tag) {
  const limit = 20_000;
  const dots = [];    // string[]
  const allNums = []; // number[][]
  const allAc = [];   // (boolean|undefined)[]
  let offset = 0;
  let pageNum = 0;
  let total = 0;
  while (true) {
    const qs = new URLSearchParams({ $limit: String(limit), $offset: String(offset), $order: 'dot_number' });
    const url = `${SOCRATA_BASE}/${SMS_DS}.json?${qs}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Socrata HTTP ${res.status} for ${SMS_DS} (offset ${offset})`);
    const page = await res.json();
    pageNum++;
    for (const r of page) {
      const [dot, nums, ac] = extractEntry(r);
      dots.push(dot);
      allNums.push(nums);
      allAc.push(ac);
    }
    total += page.length;
    console.log(`[${tag}] Page ${pageNum}: ${page.length} rows (total: ${total}, RSS ${rss()}MB)`);
    if (page.length < limit) break;
    offset += limit;
  }
  return { dots, allNums, allAc, count: total };
}

async function fetchCount(dataset, tag) {
  const url = `${SOCRATA_BASE}/${dataset}.json?$select=count(*)`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Socrata count HTTP ${res.status} for ${dataset}`);
  const json = await res.json();
  return parseInt(json[0]?.count ?? '0', 10);
}

async function fetchCensusBatch(dots, tag) {
  const census = new Map();
  const BATCH = 500;
  const totalBatches = Math.ceil(dots.length / BATCH);
  let httpRequests = 0;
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
        httpRequests++;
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

    if (batchNum % 50 === 0 && i + BATCH < dots.length) {
      await new Promise(r => setTimeout(r, 500));
    }
  }
  console.log(`[${tag}] Census: ${census.size} of ${dots.length} DOTs resolved (${httpRequests} requests, RSS ${rss()}MB)`);
  return { census, httpRequests };
}

// ── Percentile computation from compact arrays ──────────────────────────────

function computePercentilesCompact(dots, allNums, basicDef, segmentMap) {
  const result = new Map();
  const measureSlot = SLOT_MAP[basicDef.measureCol];
  const groupBySlot = SLOT_MAP[basicDef.groupByCol];
  const violSlot    = basicDef.violCountCol ? SLOT_MAP[basicDef.violCountCol] : -1;

  const buckets = basicDef.segmented
    ? { combination: new Map(), straight: new Map() }
    : { all: new Map() };

  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i];
    const nums = allNums[i];
    const groupByVal = nums[groupBySlot];
    const measure    = nums[measureSlot];

    if (groupByVal < basicDef.minElig) continue;
    if (basicDef.needsViolation && violSlot >= 0 && nums[violSlot] <= 0) continue;

    if (measure <= 0) {
      result.set(dot, 0);
      continue;
    }

    const bucketKey = basicDef.segmented
      ? (segmentMap.get(dot) || 'straight')
      : 'all';
    const groups = basicDef.segmented
      ? basicDef.groups[bucketKey]
      : basicDef.groups;
    const groupIdx = findSafetyEventGroup(groups, groupByVal);
    if (groupIdx < 0) continue;

    const bucket = buckets[bucketKey];
    if (!bucket.has(groupIdx)) bucket.set(groupIdx, []);
    bucket.get(groupIdx).push({ dot, measure });
  }

  for (const bucket of Object.values(buckets)) {
    for (const [, arr] of bucket) {
      if (arr.length === 0) continue;
      arr.sort((a, b) => a.measure - b.measure);
      const n = arr.length;
      let i = 0;
      while (i < n) {
        const val = arr[i].measure;
        let j = i;
        while (j < n && arr[j].measure === val) j++;
        const pct = Math.round(100 * j / n);
        for (let k = i; k < j; k++) result.set(arr[k].dot, pct);
        i = j;
      }
    }
  }

  return result;
}

// ── Diff helper ──────────────────────────────────────────────────────────────

const COMPARE_COLS = [
  'in_sms_dataset', 'unsafe_driving', 'crash_indicator', 'hos',
  'vehicle_maintenance', 'driver_fitness', 'controlled_substances',
  'hazmat', 'contr_subst_ac', 'segment',
];

function rowChanged(newRow, existing) {
  if (!existing) return true;
  for (const col of COMPARE_COLS) {
    const a = newRow[col] ?? null;
    const b = existing[col] ?? null;
    if (a !== b) return true;
  }
  return false;
}

// ── Main refresh function ────────────────────────────────────────────────────

export async function refreshSmsBasicEstimates(supabase, opts = {}) {
  const dryRun = opts.dryRun ?? false;
  const startTime = Date.now();
  let censusTotalRequests = 0;
  let totalDots = 0;

  if (dryRun) console.log('[SMS] *** DRY RUN — no Supabase writes ***');
  console.log(`[SMS] Starting SMS basic estimates refresh (RSS ${rss()}MB)`);

  // ── 1. rowsUpdatedAt skip check ─────────────────────────────────────────
  // Also captures the dataset's publication date for dataset_as_of.
  const forced = !!process.env.FORCE_SMS_RELOAD;
  let datasetPublishedAt = null; // set from Socrata metadata if available
  try {
    const metaRes = await fetch(
      `${SOCRATA_META}/${SMS_DS}.json`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (metaRes.ok) {
      const { rowsUpdatedAt } = await metaRes.json();
      const datasetUpdatedAt = new Date(rowsUpdatedAt * 1000);
      datasetPublishedAt = datasetUpdatedAt;
      console.log(`[SMS] Socrata rowsUpdatedAt: ${datasetUpdatedAt.toISOString()}`);

      if (!dryRun) {
        const { data: metaRow } = await supabase
          .from('sms_dataset_meta')
          .select('dataset_as_of, computed_at')
          .eq('id', 'current')
          .maybeSingle();

        if (metaRow?.computed_at) {
          const lastRun = new Date(metaRow.computed_at);
          if (lastRun > datasetUpdatedAt && !forced) {
            await supabase
              .from('daily_load_status')
              .upsert([{ table_name: 'sms_basic_estimates', last_verified_at: new Date().toISOString() }],
                { onConflict: 'table_name' });
            console.log(`[SMS] Dataset unchanged since ${datasetUpdatedAt.toISOString()} (last run ${lastRun.toISOString()}) — skipping; freshness updated`);
            return;
          }
        }
        if (forced) console.log('[SMS] FORCE_SMS_RELOAD set — bypassing skip');
      }
    }
  } catch (e) {
    console.warn(`[SMS] Freshness check failed (${e.message}) — proceeding anyway`);
  }

  // ── 2. Count-check ──────────────────────────────────────────────────────
  const expectedCount = await fetchCount(SMS_DS, 'SMS');
  console.log(`[SMS] Expected row count: ${expectedCount}`);
  if (expectedCount < 500_000) {
    throw new Error(`Suspiciously low count (${expectedCount}) — aborting to avoid partial data`);
  }

  // ── 3. Fetch all SMS rows → compact columnar arrays ─────────────────────
  let { dots, allNums, allAc, count: fetchedCount } = await fetchSmsCompact('SMS');
  if (fetchedCount < expectedCount * 0.95) {
    throw new Error(`INCOMPLETE: fetched ${fetchedCount} of ${expectedCount} — aborting`);
  }
  totalDots = dots.length;
  console.log(`[SMS] Fetched ${fetchedCount} SMS rows (compact, RSS ${rss()}MB)`);

  // ── 4. Fetch census for segmentation ────────────────────────────────────
  const { census, httpRequests } = await fetchCensusBatch(dots, 'SMS');
  censusTotalRequests = httpRequests;

  // ── 5. Build segment map + compute percentiles ──────────────────────────
  const segmentMap = new Map();
  for (const dot of dots) {
    segmentMap.set(dot, getSegment(census.get(dot)));
  }
  // Free census — no longer needed
  census.clear();

  const segCounts = { combination: 0, straight: 0 };
  for (const seg of segmentMap.values()) segCounts[seg]++;
  console.log(`[SMS] Segments: ${segCounts.combination} combination, ${segCounts.straight} straight`);

  const basicResults = new Map();
  for (const def of BASIC_DEFS) {
    const pctMap = computePercentilesCompact(dots, allNums, def, segmentMap);
    basicResults.set(def.key, pctMap);
    const eligible = pctMap.size;
    const ranked = [...pctMap.values()].filter(v => v > 0).length;
    console.log(`[SMS] ${def.label}: ${eligible} eligible (${ranked} ranked, ${eligible - ranked} clean)`);
  }

  // Extract contr_subst_ac flags before freeing allAc
  const acFlags = new Map();
  for (let i = 0; i < dots.length; i++) {
    if (allAc[i] !== undefined) acFlags.set(dots[i], allAc[i]);
  }

  // Free compact arrays — percentiles are already computed
  allNums = null;
  allAc = null;
  console.log(`[SMS] Freed compact arrays (RSS ${rss()}MB)`);

  // Use the Socrata publication date if available; fall back to today.
  const datasetAsOf = (datasetPublishedAt ?? new Date()).toISOString().slice(0, 10);

  // ── 6. Build DB rows, diff, upsert — in chunks to limit peak memory ────
  // Read existing rows for diff
  let existingMap = new Map();
  if (!dryRun) {
    console.log(`[SMS] Reading existing rows for diff…`);
    let from = 0;
    const PAGE = 1000;
    while (true) {
      const { data, error } = await supabase
        .from('sms_basic_estimates')
        .select('dot_number,in_sms_dataset,unsafe_driving,crash_indicator,hos,vehicle_maintenance,driver_fitness,controlled_substances,hazmat,contr_subst_ac,segment')
        .range(from, from + PAGE - 1);
      if (error) {
        console.warn(`[SMS] Error reading existing rows at offset ${from}: ${error.message}`);
        break;
      }
      for (const r of (data || [])) existingMap.set(r.dot_number, r);
      if (!data || data.length < PAGE) break;
      from += PAGE;
    }
    console.log(`[SMS] Read ${existingMap.size} existing rows (RSS ${rss()}MB)`);
  }

  // Build rows + diff in chunks of 10K to avoid a 673K newRows array
  const CHUNK = 10_000;
  const UPSERT_BATCH = 200;
  let totalChanged = 0;
  let totalUnchanged = 0;
  const now = new Date().toISOString();

  for (let c = 0; c < dots.length; c += CHUNK) {
    const chunkEnd = Math.min(c + CHUNK, dots.length);
    const changedInChunk = [];

    for (let i = c; i < chunkEnd; i++) {
      const dot = dots[i];
      const row = {
        dot_number:            dot,
        in_sms_dataset:        true,
        unsafe_driving:        basicResults.get('unsafeDriving')?.get(dot) ?? null,
        crash_indicator:       null,
        hos:                   basicResults.get('hos')?.get(dot) ?? null,
        vehicle_maintenance:   basicResults.get('vehicleMaintenance')?.get(dot) ?? null,
        driver_fitness:        basicResults.get('driverFitness')?.get(dot) ?? null,
        controlled_substances: basicResults.get('controlledSubstances')?.get(dot) ?? null,
        hazmat:                null,
        contr_subst_ac:        acFlags.get(dot) ?? null,
        segment:               segmentMap.get(dot) || 'straight',
        dataset_as_of:         datasetAsOf,
        computed_at:           now,
      };
      if (rowChanged(row, existingMap.get(dot))) {
        changedInChunk.push(row);
      } else {
        totalUnchanged++;
      }
    }

    totalChanged += changedInChunk.length;

    if (!dryRun && changedInChunk.length > 0) {
      for (let i = 0; i < changedInChunk.length; i += UPSERT_BATCH) {
        const batch = changedInChunk.slice(i, i + UPSERT_BATCH);
        const { error } = await supabase
          .from('sms_basic_estimates')
          .upsert(batch, { onConflict: 'dot_number' });
        if (error) {
          throw new Error(`Upsert error at DOT chunk ${c}, offset ${i}: ${error.message}`);
        }
      }
    }

    if (c % 100_000 === 0 && c > 0) {
      console.log(`[SMS] Processed ${c} of ${dots.length} DOTs (${totalChanged} changed, RSS ${rss()}MB)`);
    }
  }

  console.log(`[SMS] ${totalChanged} of ${totalDots} rows changed (${totalUnchanged} unchanged, RSS ${rss()}MB)`);

  // ── DRY RUN report ──────────────────────────────────────────────────────
  if (dryRun) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const peakRss = rss();
    console.log(`\n[SMS] ═══ DRY RUN REPORT ═══`);
    console.log(`[SMS]   Total runtime:        ${elapsed}s`);
    console.log(`[SMS]   Peak RSS:             ${peakRss}MB`);
    console.log(`[SMS]   Census HTTP requests:  ${censusTotalRequests}`);
    console.log(`[SMS]   Total DOTs:           ${totalDots}`);
    console.log(`[SMS]   Rows that would change: ${totalChanged}`);
    console.log(`[SMS]   Rows unchanged:        ${totalUnchanged}`);
    console.log(`[SMS] ═══════════════════════\n`);
    if (peakRss > 400) {
      console.error(`[SMS] FAIL: Peak RSS ${peakRss}MB exceeds 400MB limit — redesign needed`);
      throw new Error(`Peak RSS ${peakRss}MB exceeds 400MB limit`);
    }
    const elapsedMin = parseFloat(elapsed) / 60;
    if (elapsedMin > 25) {
      console.error(`[SMS] FAIL: Runtime ${elapsed}s exceeds 25-minute limit — redesign needed`);
      throw new Error(`Runtime ${elapsed}s exceeds 25-minute limit`);
    }
    return;
  }

  // ── 7. ATOMIC: update metadata only after ALL upserts succeed ──────────
  const { error: metaError } = await supabase
    .from('sms_dataset_meta')
    .upsert([{
      id:            'current',
      dataset_as_of: datasetAsOf,
      carrier_count: totalDots,
      computed_at:   new Date().toISOString(),
      peak_rss_mb:   rss(),
    }], { onConflict: 'id' });
  if (metaError) {
    throw new Error(`Metadata upsert error: ${metaError.message}`);
  }

  await supabase
    .from('daily_load_status')
    .upsert([{
      table_name:       'sms_basic_estimates',
      last_verified_at: new Date().toISOString(),
    }], { onConflict: 'table_name' });

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[SMS] Refresh complete — ${totalDots} DOTs (${totalChanged} changed), ${elapsed}s, peak RSS ${rss()}MB`);
}
