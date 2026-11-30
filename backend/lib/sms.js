// ── SMS BASIC Estimates ────────────────────────────────────────────────────────
// Pure functions for computing estimated BASIC percentiles from the FMCSA SMS
// dataset. No network calls, no DB — importable in offline tests.
//
// References:
//   FMCSA SMS Methodology v3.1, Appendix A — Safety Event Groups
//   FMCSA SMS Methodology v3.1, Chapter 4 — Segmentation & Percentile Ranking

// ── Safety Event Groups ─────────────────────────────────────────────────────
// Maps each BASIC to the inspection/violation categories that contribute to it.
// In the real SMS dataset these are HMIS violation codes; here we define the
// group names so the cron can aggregate raw inspection records.

export const SAFETY_EVENT_GROUPS = {
  unsafeDriving: {
    label: 'Unsafe Driving',
    description: 'Violations related to operation of CMVs in a dangerous manner',
    inspTypes: ['driver'],
    // Violation group IDs from FMCSA SMS methodology
    violationGroups: [
      'speeding', 'reckless_driving', 'improper_lane_change', 'inattention',
      'failure_to_obey_traffic_device', 'following_too_closely',
      'improper_turn', 'improper_passing', 'wrong_side_of_road',
      'seatbelt',
    ],
  },
  crashIndicator: {
    label: 'Crash Indicator',
    description: 'History and patterns of crash involvement',
    inspTypes: ['all'],
    violationGroups: ['dot_reportable_crash'],
  },
  hos: {
    label: 'Hours of Service',
    description: 'Violations of HOS regulations',
    inspTypes: ['driver'],
    violationGroups: [
      'hos_general', 'log_falsification', 'driving_beyond_hours',
      'eld_violations', 'shipping_paper_violations',
    ],
  },
  vehicleMaintenance: {
    label: 'Vehicle Maintenance',
    description: 'Failure to maintain CMVs properly',
    inspTypes: ['vehicle'],
    violationGroups: [
      'brakes', 'lights', 'tires', 'suspension', 'frame',
      'coupling', 'cargo_securement', 'windshield_wipers',
      'exhaust', 'fuel_system', 'steering',
    ],
  },
  controlledSubstances: {
    label: 'Controlled Substances / Alcohol',
    description: 'Drug and alcohol violations',
    inspTypes: ['driver'],
    violationGroups: [
      'alcohol', 'controlled_substances', 'drug_test_refusal',
      'positive_drug_test',
    ],
  },
  driverFitness: {
    label: 'Driver Fitness',
    description: 'Violations related to driver qualifications',
    inspTypes: ['driver'],
    violationGroups: [
      'invalid_cdl', 'medical_certificate', 'driver_qualification_file',
      'physical_qualification',
    ],
  },
  hazmat: {
    label: 'Hazardous Materials',
    description: 'Violations of hazmat transport regulations',
    inspTypes: ['hazmat'],
    violationGroups: [
      'hazmat_placarding', 'hazmat_packaging', 'hazmat_containment',
      'hazmat_loading', 'hazmat_documentation',
    ],
  },
};

export const BASIC_KEYS = Object.keys(SAFETY_EVENT_GROUPS);

// ── Carrier segmentation ────────────────────────────────────────────────────
// FMCSA segments carriers by vehicle type and fleet size for peer comparison.
// Percentiles are computed within segment, not across all carriers.
//
// Simplified segments (matches SMS methodology Chapter 4):
//   - straight_small:  Straight trucks, 1–6 power units
//   - straight_large:  Straight trucks, 7+ power units
//   - combo_small:     Combination (tractor-trailer), 1–6 power units
//   - combo_large:     Combination (tractor-trailer), 7+ power units

/**
 * Determine the segment for a carrier based on vehicle type and fleet size.
 *
 * @param {{ vehicleType: string, powerUnits: number }} carrier
 * @returns {string} segment key
 */
export function segmentCarrier(carrier) {
  const units = parseInt(carrier.powerUnits, 10) || 0;
  const type = (carrier.vehicleType ?? '').toLowerCase();
  const isCombo = type.includes('combo') || type.includes('tractor') || type.includes('combination');
  const isLarge = units >= 7;

  if (isCombo) return isLarge ? 'combo_large' : 'combo_small';
  return isLarge ? 'straight_large' : 'straight_small';
}

/**
 * Segment an array of carriers into buckets.
 *
 * @param {Array<{ dot: number, vehicleType: string, powerUnits: number, measures: object }>} carriers
 * @returns {Map<string, Array>} segment name → array of carriers in that segment
 */
export function segmentCarriers(carriers) {
  const segments = new Map();
  for (const c of carriers) {
    const seg = segmentCarrier(c);
    if (!segments.has(seg)) segments.set(seg, []);
    segments.get(seg).push({ ...c, segment: seg });
  }
  return segments;
}

// ── Percentile computation ──────────────────────────────────────────────────
// FMCSA percentile = percentage of carriers in the same segment whose measure
// is LESS THAN OR EQUAL TO this carrier's measure. Higher = worse.
//
// For a carrier with measure M in a segment of N carriers:
//   percentile = round(100 * (count of carriers with measure <= M) / N)
//
// Carriers with measure = 0 AND at least one inspection get percentile 0
// (clean — in dataset, all measures zero).
//
// Carriers NOT in the SMS dataset get null (not reviewed).

/**
 * Compute BASIC percentiles for all carriers in a single segment.
 *
 * Each carrier object must have a `measures` property:
 *   { unsafeDriving: number, crashIndicator: number, hos: number,
 *     vehicleMaintenance: number, driverFitness: number,
 *     controlledSubstances: number, hazmat: number }
 *
 * A null/undefined measure means insufficient data for that BASIC — no
 * percentile is computed (stays null in result).
 *
 * @param {Array<{ dot: number, measures: object, contr_subst_ac?: boolean }>} segmentCarriers
 *   All carriers in one segment
 * @returns {Map<number, { percentiles: object, contr_subst_ac: boolean, segment: string }>}
 *   dot → computed result
 */
export function computePercentiles(segmentCarriers) {
  if (!segmentCarriers || segmentCarriers.length === 0) return new Map();

  const segment = segmentCarriers[0]?.segment ?? 'unknown';
  const results = new Map();

  // For each BASIC, collect all non-null measures, sort, and rank
  for (const basicKey of BASIC_KEYS) {
    // Collect (dot, measure) pairs where measure is not null
    const pairs = [];
    for (const c of segmentCarriers) {
      const m = c.measures?.[basicKey];
      if (m != null && !isNaN(m)) {
        pairs.push({ dot: c.dot, measure: Number(m) });
      }
    }

    if (pairs.length === 0) continue;

    // Sort ascending by measure
    pairs.sort((a, b) => a.measure - b.measure);

    const n = pairs.length;

    // Build a rank map: for each distinct measure value, the percentile is
    // round(100 * count_le / n) where count_le = index of last carrier with
    // that measure + 1
    // We need "count of carriers with measure <= M" for each M.
    // Since sorted ascending, for carrier at index i, count_le = i + 1
    // BUT ties: all carriers with the same measure get the same percentile
    // (the max index among tied carriers).

    // Group by measure value
    let i = 0;
    while (i < n) {
      const val = pairs[i].measure;
      let j = i;
      while (j < n && pairs[j].measure === val) j++;
      // All carriers from i to j-1 have the same measure
      // count_le = j (number of carriers with measure <= val)
      const pct = Math.round(100 * j / n);
      for (let k = i; k < j; k++) {
        const dot = pairs[k].dot;
        if (!results.has(dot)) {
          results.set(dot, { percentiles: {}, contr_subst_ac: false, segment });
        }
        results.get(dot).percentiles[basicKey] = pct;
      }
      i = j;
    }
  }

  // Fill in carriers that had no non-null measures for any BASIC
  for (const c of segmentCarriers) {
    if (!results.has(c.dot)) {
      results.set(c.dot, { percentiles: {}, contr_subst_ac: false, segment });
    }
    // Carry over contr_subst_ac flag
    if (c.contr_subst_ac) {
      results.get(c.dot).contr_subst_ac = true;
    }
  }

  return results;
}

// ── Clean carrier detection ─────────────────────────────────────────────────

/**
 * Determine whether a carrier is "clean" (in SMS dataset, all measures zero)
 * versus "not in dataset" (not reviewed).
 *
 * @param {{ in_sms_dataset: boolean, percentiles: object }} estimate
 * @returns {'clean' | 'not_reviewed' | 'has_data'}
 */
export function classifyCarrierSmsStatus(estimate) {
  if (!estimate || !estimate.in_sms_dataset) return 'not_reviewed';

  const pcts = estimate.percentiles ?? {};
  const hasAnyData = BASIC_KEYS.some(k => pcts[k] != null);
  if (!hasAnyData) return 'clean';

  // All percentiles are 0 → clean (in dataset, zero measures)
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

/**
 * Build the carrier data overlay from SMS estimates for use in the rules engine.
 * Only populates BASIC fields; does not touch insurance, authority, etc.
 *
 * Returns null if the carrier is not in the SMS dataset or data is stale.
 *
 * @param {object} estimate — row from sms_basic_estimates
 * @param {Date} [now]      — current date (for testing)
 * @returns {object|null} overlay with BASIC fields + metadata, or null
 */
export function buildSmsOverlay(estimate, now = new Date()) {
  if (!estimate || !estimate.in_sms_dataset) return null;
  if (isSmsStale(estimate.dataset_as_of, now)) return null;

  const pcts = {
    unsafeDriving:         estimate.unsafe_driving,
    crashIndicator:        estimate.crash_indicator,
    hos:                   estimate.hos,
    vehicleMaintenance:    estimate.vehicle_maintenance,
    driverFitness:         estimate.driver_fitness,
    controlledSubstances:  estimate.controlled_substances,
    hazmat:                estimate.hazmat,
  };

  return {
    smsEstimatedBasics: pcts,
    smsContrSubstAc:    estimate.contr_subst_ac ?? false,
    smsSegment:         estimate.segment,
    smsDatasetAsOf:     estimate.dataset_as_of,
    smsIsEstimated:     true,
  };
}

// ── Size estimation ─────────────────────────────────────────────────────────
// The SMS dataset has ~550K active carriers. Each sms_basic_estimates row:
//   dot_number (int, 4B) + in_sms_dataset (bool, 1B) + 7 smallint (14B) +
//   contr_subst_ac (bool, 1B) + segment (text, ~15B avg) +
//   dataset_as_of (date, 4B) + computed_at (timestamptz, 8B) = ~47B per row
//   + Postgres tuple overhead ~23B + index ~16B = ~86B per row
//
// 550K rows × 86B ≈ 47 MB on disk
// With TOAST and index: estimate ~60–80 MB total
//
// sms_dataset_meta: single row, negligible

export const SIZE_ESTIMATE = {
  rowCount: 550_000,
  bytesPerRow: 86,
  estimatedDiskMb: 75,
  note: 'SMS dataset ~550K carriers × ~86B/row ≈ 47MB raw + indexes ≈ 60–80MB total',
};
