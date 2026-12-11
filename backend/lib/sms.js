// ── SMS BASIC Estimates ────────────────────────────────────────────────────────
// Pure functions for computing estimated BASIC percentiles from the FMCSA SMS
// dataset (4y6x-dmck). No network calls, no DB — importable in offline tests.
//
// References:
//   FMCSA SMS Methodology v3.21, June 2026
//   §3.1  — Carrier Segmentation (Combination vs Straight)
//   §3.3  — Safety Event Groups & Percentile Computation
//   Tables 3-3/3-4   — Unsafe Driving SEGs (segmented)
//   Table 3-12        — HOS Compliance SEGs
//   Table 3-14        — Vehicle Maintenance SEGs
//   Table 3-16        — Controlled Substances/Alcohol SEGs
//   Table 3-20        — Driver Fitness SEGs
//
// BASICs NOT computable from the public dataset:
//   Crash Indicator (Tables 3-9/3-10) — NOT PUBLIC, no crash columns in 4y6x-dmck
//   HM Compliance (Table 3-18)       — NOT PUBLIC, no HM columns in 4y6x-dmck

// ── BASIC Definitions (Safety Event Groups) ──────────────────────────────────
// Each definition captures the SMS methodology's data-sufficiency and grouping
// rules so the cron can compute percentiles from raw 4y6x-dmck + census rows.
//
// Fields:
//   key            — camelCase key used in JS objects and DB column mapping
//   dbCol          — column name in sms_basic_estimates table
//   label          — human-readable label
//   measureCol     — 4y6x-dmck column with the pre-computed BASIC measure
//   groupByCol     — column used for safety event grouping
//   minElig        — minimum value of groupByCol for data sufficiency (Step A)
//   needsViolation — whether carrier also needs ≥1 inspection with violation
//   violCountCol   — column counting inspections with violations (when needsViolation)
//   segmented      — whether percentiles are computed within Combo/Straight segments
//   groups         — safety event group boundaries [min, max] (max=Infinity for last)
//   informationalOnly — if true, never triggers HOLD/REJECT (shown on cert only)

export const BASIC_DEFS = [
  {
    // Tables 3-3 (Combo), 3-4 (Straight) — §3.3
    // Grouped by: number of inspections with Unsafe Driving violations
    // Data sufficiency: ≥3 inspections with violations
    key: 'unsafeDriving',
    dbCol: 'unsafe_driving',
    label: 'Unsafe Driving',
    measureCol: 'unsafe_driv_measure',
    groupByCol: 'unsafe_driv_insp_w_viol',
    minElig: 3,
    needsViolation: false, // groupByCol IS the violation count
    segmented: true,
    groups: {
      combination: [[3,8],[9,21],[22,57],[58,149],[150,Infinity]],
      straight:    [[3,4],[5,8],[9,18],[19,49],[50,Infinity]],
    },
    informationalOnly: false,
  },
  {
    // Table 3-12 — §3.3
    // Grouped by: number of relevant driver inspections
    // Data sufficiency: ≥3 relevant driver inspections AND ≥1 with HOS violation
    key: 'hos',
    dbCol: 'hos',
    label: 'HOS Compliance',
    measureCol: 'hos_driv_measure',
    groupByCol: 'driver_insp_total',
    minElig: 3,
    needsViolation: true,
    violCountCol: 'hos_driv_insp_w_viol',
    segmented: false,
    groups: [[3,10],[11,20],[21,100],[101,500],[501,Infinity]],
    informationalOnly: false,
  },
  {
    // Table 3-14 — §3.3
    // Grouped by: number of relevant vehicle inspections
    // Data sufficiency: ≥5 relevant vehicle inspections AND ≥1 with VM violation
    key: 'vehicleMaintenance',
    dbCol: 'vehicle_maintenance',
    label: 'Vehicle Maintenance',
    measureCol: 'veh_maint_measure',
    groupByCol: 'vehicle_insp_total',
    minElig: 5,
    needsViolation: true,
    violCountCol: 'veh_maint_insp_w_viol',
    segmented: false,
    groups: [[5,10],[11,20],[21,100],[101,500],[501,Infinity]],
    informationalOnly: false,
  },
  {
    // Table 3-16 — §3.3
    // Grouped by: number of inspections with CS/Alcohol violations
    // Data sufficiency: ≥1 inspection with violation (no minimum relevant inspections)
    key: 'controlledSubstances',
    dbCol: 'controlled_substances',
    label: 'Controlled Substances/Alcohol',
    measureCol: 'contr_subst_measure',
    groupByCol: 'contr_subst_insp_w_viol',
    minElig: 1,
    needsViolation: false, // groupByCol IS the violation count
    segmented: false,
    groups: [[1,1],[2,2],[3,3],[4,Infinity]],
    informationalOnly: false,
  },
  {
    // Table 3-20 — §3.3
    // Grouped by: number of relevant driver inspections
    // Data sufficiency: ≥5 relevant driver inspections AND ≥1 with DF violation
    //
    // INFORMATIONAL ONLY: our estimate may include violations >12 months old
    // (the 4y6x-dmck dataset lacks violation dates for the §3.3 Step B recency
    // filter). This causes over-flagging. Driver Fitness is shown on the cert
    // but never triggers HOLD or REJECT. It still counts as BASIC data for the
    // "no BASIC scores" availability check.
    key: 'driverFitness',
    dbCol: 'driver_fitness',
    label: 'Driver Fitness',
    measureCol: 'driv_fit_measure',
    groupByCol: 'driver_insp_total',
    minElig: 5,
    needsViolation: true,
    violCountCol: 'driv_fit_insp_w_viol',
    segmented: false,
    groups: [[5,10],[11,20],[21,100],[101,500],[501,Infinity]],
    informationalOnly: true,
  },
];

export const BASIC_KEYS = BASIC_DEFS.map(b => b.key);

// ── Carrier Segmentation — §3.1 p3-3 ────────────────────────────────────────
// Two segments only:
//   "Combination" — ≥70% of power units are tractors (combo trucks/motorcoaches)
//   "Straight"    — otherwise (straight trucks / other vehicles)
//
// Census data: tractors = owntract + trmtract + trptract
// Only Unsafe Driving and Crash Indicator use segmentation; other BASICs do not.

/**
 * Determine segment from census vehicle data.
 *
 * @param {{ owntract?: number, trmtract?: number, trptract?: number, power_units?: number, truck_units?: number }} censusRow
 * @returns {'combination' | 'straight'}
 */
export function getSegment(censusRow) {
  if (!censusRow) return 'straight';
  const tractors = (censusRow.owntract || 0) + (censusRow.trmtract || 0) + (censusRow.trptract || 0);
  const pu = censusRow.power_units || censusRow.truck_units || tractors;
  if (pu <= 0) return 'straight';
  return tractors / pu >= 0.7 ? 'combination' : 'straight';
}

// ── Safety Event Group lookup ────────────────────────────────────────────────
// §3.3: Within each BASIC, carriers are assigned to a safety event group based
// on their inspection/violation count. Percentiles are computed within each
// group independently.

/**
 * Find which safety event group a carrier belongs to.
 *
 * @param {Array<[number, number]>} groups — [[min, max], ...] boundaries
 * @param {number} value — carrier's groupBy column value
 * @returns {number} group index (0-based), or -1 if below minimum
 */
export function findSafetyEventGroup(groups, value) {
  for (let i = 0; i < groups.length; i++) {
    const [min, max] = groups[i];
    if (value >= min && value <= max) return i;
  }
  return -1;
}

// ── Percentile Computation ──────────────────────────────────────────────────
// §3.3: Within each safety event group, rank carriers by BASIC measure ascending.
// Percentile = round(100 * count_le / N), where count_le = count of carriers
// with measure ≤ this carrier's measure. Ties get the same percentile.
// Higher percentile = worse performance.
//
// Carriers meeting data sufficiency but with measure = 0 get percentile 0 (clean).

/**
 * Compute percentiles for a single BASIC across all carriers.
 *
 * @param {Array<object>} smsRows — raw 4y6x-dmck rows (string values)
 * @param {object} basicDef — entry from BASIC_DEFS
 * @param {Map<string, string>} segmentMap — dot_number → 'combination'|'straight'
 * @returns {Map<string, number>} dot_number → percentile (0–100)
 */
export function computePercentilesForBasic(smsRows, basicDef, segmentMap) {
  const result = new Map();

  // Buckets: segmented BASICs have separate groups per segment,
  // non-segmented have one set of groups for all carriers.
  // bucket key → Map<groupIdx, [{dot, measure}]>
  const buckets = basicDef.segmented
    ? { combination: new Map(), straight: new Map() }
    : { all: new Map() };

  for (const row of smsRows) {
    const dot = row.dot_number;
    const groupByVal = parseInt(row[basicDef.groupByCol] || '0', 10);
    const measure = parseFloat(row[basicDef.measureCol] || '0');

    // Step A — data sufficiency: minimum relevant inspections/events
    if (groupByVal < basicDef.minElig) continue;

    // Step A — data sufficiency: need at least one violation (for BASICs that require it)
    if (basicDef.needsViolation) {
      const violCount = parseInt(row[basicDef.violCountCol] || '0', 10);
      if (violCount <= 0) continue;
    }

    // Carriers meeting eligibility but with measure = 0 → percentile 0 (clean)
    if (measure <= 0) {
      result.set(dot, 0);
      continue;
    }

    // Determine bucket (segment or 'all')
    const bucketKey = basicDef.segmented
      ? (segmentMap.get(dot) || 'straight')
      : 'all';

    // Determine safety event group
    const groups = basicDef.segmented
      ? basicDef.groups[bucketKey]
      : basicDef.groups;
    const groupIdx = findSafetyEventGroup(groups, groupByVal);
    if (groupIdx < 0) continue;

    const bucket = buckets[bucketKey];
    if (!bucket.has(groupIdx)) bucket.set(groupIdx, []);
    bucket.get(groupIdx).push({ dot, measure });
  }

  // Rank within each safety event group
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
        // count_le = j (all carriers up to index j-1 have measure ≤ val)
        const pct = Math.round(100 * j / n);
        for (let k = i; k < j; k++) {
          result.set(arr[k].dot, pct);
        }
        i = j;
      }
    }
  }

  return result;
}

/**
 * Compute percentiles for all BASICs and assemble per-carrier results.
 *
 * @param {Array<object>} smsRows — raw 4y6x-dmck rows
 * @param {Map<string, string>} segmentMap — dot_number → segment
 * @returns {Map<string, object>} dot_number → { percentiles, contr_subst_ac, segment }
 */
export function computeAllPercentiles(smsRows, segmentMap) {
  const results = new Map();
  const allDots = new Set(smsRows.map(r => r.dot_number));

  // Initialize all carriers — contr_subst_ac starts null (unknown);
  // only set to true when the raw dataset confirms it.
  for (const dot of allDots) {
    results.set(dot, {
      percentiles: {},
      contr_subst_ac: null,
      segment: segmentMap.get(dot) || 'straight',
    });
  }

  // Compute each BASIC independently
  for (const basicDef of BASIC_DEFS) {
    const pctMap = computePercentilesForBasic(smsRows, basicDef, segmentMap);
    for (const [dot, pct] of pctMap) {
      if (results.has(dot)) {
        results.get(dot).percentiles[basicDef.key] = pct;
      }
    }
  }

  // Carry over contr_subst_ac flag from raw data.
  // null = unknown (column absent); true/false = known value from dataset.
  for (const row of smsRows) {
    const ac = row.contr_subst_ac;
    if (ac == null) continue; // field absent in row → stays null (unknown)
    if (results.has(row.dot_number)) {
      results.get(row.dot_number).contr_subst_ac =
        ac === true || ac === 'true' || ac === 'Y' || ac === 'Yes';
    }
  }

  return results;
}

// ── Clean carrier detection ─────────────────────────────────────────────────

/**
 * Determine whether a carrier is "clean" (in SMS dataset, all measures zero)
 * versus "not in dataset" (not reviewed).
 *
 * @param {{ in_sms_dataset: boolean, percentiles: object, contr_subst_ac?: boolean }} estimate
 * @returns {'clean' | 'not_reviewed' | 'has_data'}
 */
export function classifyCarrierSmsStatus(estimate) {
  if (!estimate || !estimate.in_sms_dataset) return 'not_reviewed';

  const pcts = estimate.percentiles ?? {};
  const hasAnyData = BASIC_KEYS.some(k => pcts[k] != null);
  if (!hasAnyData) return 'clean';

  const allZero = BASIC_KEYS.every(k => pcts[k] == null || pcts[k] === 0);
  if (allZero && !estimate.contr_subst_ac) return 'clean';

  return 'has_data';
}

// ── Staleness check ─────────────────────────────────────────────────────────

const STALE_DAYS = 45;

/**
 * Check if SMS estimates are stale based on the dataset's own as-of date.
 *
 * @param {string|Date} datasetAsOf  — the SMS file's own date
 * @param {Date} [now]               — current date (for testing)
 * @returns {boolean} true if stale (> 45 days old)
 */
export function isSmsStale(datasetAsOf, now = new Date()) {
  if (!datasetAsOf) return true;
  const asOf = new Date(datasetAsOf);
  if (isNaN(asOf.getTime())) return true;
  const diffMs = now.getTime() - asOf.getTime();
  const diffDays = diffMs / 86_400_000;
  return diffDays > STALE_DAYS;
}

// ── Estimated BASIC → rule integration ──────────────────────────────────────
// Rule: estimated BASICs can only produce HOLD, never REJECT, regardless of
// tenant action settings. The cert note reads "Estimated, max action HOLD".
// Exception: contr_subst_ac = true can still REJECT (FMCSA's own flag).

/**
 * Cap the action for an estimated BASIC. Returns 'hold' always (estimated
 * BASICs never reject). contr_subst_ac is handled separately and can still
 * reject.
 *
 * @param {string} tenantAction — 'reject' or 'hold'
 * @returns {string} 'hold'
 */
export function capEstimatedAction(tenantAction) {
  return 'hold';
}

// List of BASIC keys that are informational-only (never trigger HOLD/REJECT).
// Populated from BASIC_DEFS at module load.
export const INFORMATIONAL_BASICS = new Set(
  BASIC_DEFS.filter(b => b.informationalOnly).map(b => b.key)
);

/**
 * Build the carrier data overlay from SMS estimates for use in the rules engine.
 * Only populates BASIC fields; does not touch insurance, authority, etc.
 *
 * Returns null if the carrier is not in the SMS dataset or data is stale.
 *
 * Staleness is checked against metaAsOf (from sms_dataset_meta.dataset_as_of),
 * NOT the per-row dataset_as_of. Diff-only upserts leave unchanged rows with
 * the old per-row date, but all rows are valid as long as the meta date is fresh.
 *
 * @param {object} estimate       — row from sms_basic_estimates
 * @param {string|Date} metaAsOf  — sms_dataset_meta.dataset_as_of
 * @param {Date} [now]            — current date (for testing)
 * @returns {object|null} overlay with BASIC fields + metadata, or null
 */
export function buildSmsOverlay(estimate, metaAsOf, now = new Date()) {
  if (!estimate || !estimate.in_sms_dataset) return null;
  if (isSmsStale(metaAsOf, now)) return null;

  const pcts = {
    unsafeDriving:         estimate.unsafe_driving,
    hos:                   estimate.hos,
    vehicleMaintenance:    estimate.vehicle_maintenance,
    controlledSubstances:  estimate.controlled_substances,
    driverFitness:         estimate.driver_fitness,
    // Not computable from public dataset — always null
    crashIndicator:        estimate.crash_indicator,
    hazmat:                estimate.hazmat,
  };

  return {
    smsEstimatedBasics: pcts,
    smsContrSubstAc:    estimate.contr_subst_ac,  // null = unknown, true/false = known
    smsContrSubstInspWViol: estimate.contr_subst_insp_w_viol ?? null,
    smsSegment:         estimate.segment,
    smsDatasetAsOf:     metaAsOf,
    smsIsEstimated:     true,
    // BASICs that should be shown on cert but never trigger HOLD/REJECT
    smsInformationalBasics: [...INFORMATIONAL_BASICS],
  };
}

// ── Shared SMS-to-snapshot applicator ────────────────────────────────────────
// Used by both lookup_merge.js (initial vetting) and monitor.js (rechecks).
// Applies SMS BASIC percentiles and drug/alcohol to a carrier data object.
// Mutates `snap` in place. Only fills fields that are currently empty/null.
//
// Returns { drugAlcoholResult } for callers that need the detail string.

const SMS_BASIC_MAP = {
  unsafeDriving:      'unsafeDrivingBasic',
  hos:                'hosBasic',
  vehicleMaintenance: 'vehicleMaintenanceBasic',
  driverFitness:      'driverFitnessBasic',
};

export function applySmsToSnapshot(snap, sms) {
  if (!sms?.smsIsEstimated) return { drugAlcoholResult: null };

  const pcts = sms.smsEstimatedBasics ?? {};

  // Fill BASIC percentiles (never overwrite existing values)
  for (const [smsKey, formField] of Object.entries(SMS_BASIC_MAP)) {
    const pct = pcts[smsKey];
    if (pct != null && !snap[formField]) snap[formField] = String(pct);
  }

  // Drug/alcohol from SMS
  let drugAlcoholResult = null;
  if (snap.drugAlcoholViolation == null) {
    const violCount = sms.smsContrSubstInspWViol;
    if (violCount != null && violCount > 0) {
      snap.drugAlcoholViolation = true;
      drugAlcoholResult = { value: true, source: `Auto-filled from FMCSA SMS dataset — ${violCount} inspection(s) with controlled substance/alcohol violations` };
    } else if (sms.smsContrSubstAc === true) {
      snap.drugAlcoholViolation = true;
      drugAlcoholResult = { value: true, source: `Auto-filled from FMCSA SMS dataset — acute controlled substance/alcohol violation flag` };
    } else if (violCount != null && violCount === 0 && sms.smsContrSubstAc === false) {
      snap.drugAlcoholViolation = false;
      drugAlcoholResult = { value: false, source: `Auto-filled from FMCSA SMS dataset — no violations found` };
    }
  }

  // Metadata for rules engine
  snap.smsIsEstimated         = true;
  snap.smsInformationalBasics = sms.smsInformationalBasics ?? [];

  return { drugAlcoholResult };
}

// ── Size estimation ─────────────────────────────────────────────────────────
// The SMS dataset has ~550K active carriers. Each sms_basic_estimates row:
//   dot_number (text, ~8B avg) + in_sms_dataset (bool, 1B) + 7 smallint (14B) +
//   contr_subst_ac (bool nullable, 1B) + segment (text, ~12B avg) +
//   dataset_as_of (date, 4B) + computed_at (timestamptz, 8B) = ~48B per row
//   + Postgres tuple overhead ~23B + PK index ~20B = ~91B per row
//
// 550K rows × 91B ≈ 50 MB on disk
// With TOAST and index: estimate ~60–80 MB total
//
// sms_dataset_meta: single row, negligible

export const SIZE_ESTIMATE = {
  rowCount: 550_000,
  bytesPerRow: 86,
  estimatedDiskMb: 75,
  note: 'SMS dataset ~550K carriers × ~86B/row ≈ 47MB raw + indexes ≈ 60–80MB total',
};
