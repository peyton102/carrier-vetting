// SMS BASIC Estimates — offline tests
// No network, no DB. Feeds known rows through computePercentiles and verifies
// segmentation, percentile ranking, clean detection, staleness, and action capping.

import {
  segmentCarrier,
  segmentCarriers,
  computePercentiles,
  classifyCarrierSmsStatus,
  isSmsStale,
  capEstimatedAction,
  buildSmsOverlay,
  BASIC_KEYS,
  SAFETY_EVENT_GROUPS,
  SIZE_ESTIMATE,
} from '../lib/sms.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function t(name, fn) {
  try {
    await fn();
    return { name, pass: true };
  } catch (e) {
    return { name, pass: false, error: e.message };
  }
}

// ── Test data ───────────────────────────────────────────────────────────────

function makeCarrier(dot, overrides = {}) {
  return {
    dot,
    vehicleType: 'straight',
    powerUnits: 3,
    measures: {
      unsafeDriving: 0,
      crashIndicator: 0,
      hos: 0,
      vehicleMaintenance: 0,
      driverFitness: 0,
      controlledSubstances: 0,
      hazmat: 0,
    },
    contr_subst_ac: false,
    ...overrides,
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

export async function runAll() {
  const results = [];

  // ── Segmentation ────────────────────────────────────────────────────────

  results.push(await t('segment: straight truck small fleet', () => {
    assert(segmentCarrier({ vehicleType: 'straight', powerUnits: 3 }) === 'straight_small',
      'expected straight_small');
  }));

  results.push(await t('segment: straight truck large fleet', () => {
    assert(segmentCarrier({ vehicleType: 'straight', powerUnits: 10 }) === 'straight_large',
      'expected straight_large');
  }));

  results.push(await t('segment: combination small fleet', () => {
    assert(segmentCarrier({ vehicleType: 'combination', powerUnits: 5 }) === 'combo_small',
      'expected combo_small');
  }));

  results.push(await t('segment: tractor large fleet', () => {
    assert(segmentCarrier({ vehicleType: 'tractor-trailer', powerUnits: 20 }) === 'combo_large',
      'expected combo_large');
  }));

  results.push(await t('segment: boundary at 7 units', () => {
    assert(segmentCarrier({ vehicleType: 'straight', powerUnits: 6 }) === 'straight_small',
      '6 units should be small');
    assert(segmentCarrier({ vehicleType: 'straight', powerUnits: 7 }) === 'straight_large',
      '7 units should be large');
  }));

  results.push(await t('segment: missing vehicleType defaults to straight', () => {
    assert(segmentCarrier({ powerUnits: 3 }) === 'straight_small',
      'expected straight_small for missing type');
  }));

  results.push(await t('segmentCarriers: groups correctly', () => {
    const carriers = [
      makeCarrier(1, { vehicleType: 'straight', powerUnits: 2 }),
      makeCarrier(2, { vehicleType: 'tractor', powerUnits: 2 }),
      makeCarrier(3, { vehicleType: 'straight', powerUnits: 10 }),
      makeCarrier(4, { vehicleType: 'straight', powerUnits: 3 }),
    ];
    const segs = segmentCarriers(carriers);
    assert(segs.get('straight_small').length === 2, 'straight_small should have 2');
    assert(segs.get('combo_small').length === 1, 'combo_small should have 1');
    assert(segs.get('straight_large').length === 1, 'straight_large should have 1');
  }));

  // ── Percentile computation ──────────────────────────────────────────────

  results.push(await t('percentiles: 10 carriers, known ranking', () => {
    // 10 carriers with unsafe_driving measures 1–10
    const carriers = [];
    for (let i = 1; i <= 10; i++) {
      carriers.push({
        dot: i,
        segment: 'straight_small',
        measures: { unsafeDriving: i },
      });
    }
    const result = computePercentiles(carriers);

    // carrier with measure=1 → 1 of 10 ≤ 1 → pct = round(100*1/10) = 10
    assert(result.get(1).percentiles.unsafeDriving === 10,
      `dot 1: expected 10, got ${result.get(1).percentiles.unsafeDriving}`);

    // carrier with measure=5 → 5 of 10 ≤ 5 → pct = 50
    assert(result.get(5).percentiles.unsafeDriving === 50,
      `dot 5: expected 50, got ${result.get(5).percentiles.unsafeDriving}`);

    // carrier with measure=10 → 10 of 10 ≤ 10 → pct = 100
    assert(result.get(10).percentiles.unsafeDriving === 100,
      `dot 10: expected 100, got ${result.get(10).percentiles.unsafeDriving}`);
  }));

  results.push(await t('percentiles: ties get same percentile', () => {
    // 5 carriers: measures [2, 2, 5, 5, 5]
    const carriers = [
      { dot: 1, segment: 'straight_small', measures: { unsafeDriving: 2 } },
      { dot: 2, segment: 'straight_small', measures: { unsafeDriving: 2 } },
      { dot: 3, segment: 'straight_small', measures: { unsafeDriving: 5 } },
      { dot: 4, segment: 'straight_small', measures: { unsafeDriving: 5 } },
      { dot: 5, segment: 'straight_small', measures: { unsafeDriving: 5 } },
    ];
    const result = computePercentiles(carriers);

    // 2 carriers with measure ≤ 2 → pct = round(100*2/5) = 40
    assert(result.get(1).percentiles.unsafeDriving === 40,
      `dot 1: expected 40, got ${result.get(1).percentiles.unsafeDriving}`);
    assert(result.get(2).percentiles.unsafeDriving === 40,
      `dot 2: expected 40, got ${result.get(2).percentiles.unsafeDriving}`);

    // 5 carriers with measure ≤ 5 → pct = round(100*5/5) = 100
    assert(result.get(3).percentiles.unsafeDriving === 100,
      `dot 3: expected 100, got ${result.get(3).percentiles.unsafeDriving}`);
  }));

  results.push(await t('percentiles: zero measures → percentile 0 (or lowest rank)', () => {
    // If everyone has 0, they all share the top rank = round(100*n/n) = 100
    // But if some have 0 and others have higher, 0 carriers get lowest percentile
    const carriers = [
      { dot: 1, segment: 's', measures: { unsafeDriving: 0 } },
      { dot: 2, segment: 's', measures: { unsafeDriving: 0 } },
      { dot: 3, segment: 's', measures: { unsafeDriving: 5 } },
      { dot: 4, segment: 's', measures: { unsafeDriving: 10 } },
    ];
    const result = computePercentiles(carriers);

    // 2 of 4 have measure ≤ 0 → pct = round(100*2/4) = 50
    assert(result.get(1).percentiles.unsafeDriving === 50,
      `dot 1: expected 50, got ${result.get(1).percentiles.unsafeDriving}`);
    assert(result.get(2).percentiles.unsafeDriving === 50,
      `dot 2: expected 50, got ${result.get(2).percentiles.unsafeDriving}`);
  }));

  results.push(await t('percentiles: null measures skipped, no percentile for that BASIC', () => {
    const carriers = [
      { dot: 1, segment: 's', measures: { unsafeDriving: 5, hos: null } },
      { dot: 2, segment: 's', measures: { unsafeDriving: 10, hos: 3 } },
    ];
    const result = computePercentiles(carriers);

    // dot 1 has no HOS percentile
    assert(result.get(1).percentiles.hos === undefined,
      `dot 1 should not have hos percentile`);
    // dot 2 has HOS percentile = round(100*1/1) = 100 (only one with data)
    assert(result.get(2).percentiles.hos === 100,
      `dot 2: expected hos 100, got ${result.get(2).percentiles.hos}`);
  }));

  results.push(await t('percentiles: multiple BASICs computed independently', () => {
    const carriers = [
      { dot: 1, segment: 's', measures: { unsafeDriving: 10, hos: 1 } },
      { dot: 2, segment: 's', measures: { unsafeDriving: 5,  hos: 5 } },
      { dot: 3, segment: 's', measures: { unsafeDriving: 1,  hos: 10 } },
    ];
    const result = computePercentiles(carriers);

    // unsafeDriving: 1→33, 5→67, 10→100
    assert(result.get(3).percentiles.unsafeDriving === 33,
      `dot 3 UD: expected 33, got ${result.get(3).percentiles.unsafeDriving}`);
    assert(result.get(1).percentiles.unsafeDriving === 100,
      `dot 1 UD: expected 100, got ${result.get(1).percentiles.unsafeDriving}`);

    // hos: 1→33, 5→67, 10→100
    assert(result.get(1).percentiles.hos === 33,
      `dot 1 HOS: expected 33, got ${result.get(1).percentiles.hos}`);
    assert(result.get(3).percentiles.hos === 100,
      `dot 3 HOS: expected 100, got ${result.get(3).percentiles.hos}`);
  }));

  results.push(await t('percentiles: contr_subst_ac flag carried through', () => {
    const carriers = [
      { dot: 1, segment: 's', measures: { unsafeDriving: 1 }, contr_subst_ac: true },
      { dot: 2, segment: 's', measures: { unsafeDriving: 2 }, contr_subst_ac: false },
    ];
    const result = computePercentiles(carriers);
    assert(result.get(1).contr_subst_ac === true, 'dot 1 should have contr_subst_ac');
    assert(result.get(2).contr_subst_ac === false, 'dot 2 should not have contr_subst_ac');
  }));

  results.push(await t('percentiles: empty input returns empty map', () => {
    const result = computePercentiles([]);
    assert(result.size === 0, 'expected empty map');
    const result2 = computePercentiles(null);
    assert(result2.size === 0, 'expected empty map for null');
  }));

  results.push(await t('percentiles: single carrier gets 100th percentile', () => {
    const carriers = [
      { dot: 1, segment: 's', measures: { unsafeDriving: 42 } },
    ];
    const result = computePercentiles(carriers);
    assert(result.get(1).percentiles.unsafeDriving === 100,
      `single carrier: expected 100, got ${result.get(1).percentiles.unsafeDriving}`);
  }));

  results.push(await t('percentiles: large segment (100 carriers)', () => {
    const carriers = [];
    for (let i = 1; i <= 100; i++) {
      carriers.push({ dot: i, segment: 's', measures: { unsafeDriving: i } });
    }
    const result = computePercentiles(carriers);

    // dot 1: 1/100 = 1
    assert(result.get(1).percentiles.unsafeDriving === 1,
      `dot 1: expected 1, got ${result.get(1).percentiles.unsafeDriving}`);
    // dot 50: 50/100 = 50
    assert(result.get(50).percentiles.unsafeDriving === 50,
      `dot 50: expected 50, got ${result.get(50).percentiles.unsafeDriving}`);
    // dot 99: 99/100 = 99
    assert(result.get(99).percentiles.unsafeDriving === 99,
      `dot 99: expected 99, got ${result.get(99).percentiles.unsafeDriving}`);
    // dot 100: 100/100 = 100
    assert(result.get(100).percentiles.unsafeDriving === 100,
      `dot 100: expected 100, got ${result.get(100).percentiles.unsafeDriving}`);
  }));

  // ── Clean carrier detection ────────────────────────────────────────────

  results.push(await t('classifyCarrierSmsStatus: not in dataset → not_reviewed', () => {
    assert(classifyCarrierSmsStatus(null) === 'not_reviewed', 'null → not_reviewed');
    assert(classifyCarrierSmsStatus({ in_sms_dataset: false }) === 'not_reviewed',
      'in_sms_dataset=false → not_reviewed');
  }));

  results.push(await t('classifyCarrierSmsStatus: in dataset, all zero → clean', () => {
    const est = {
      in_sms_dataset: true,
      percentiles: { unsafeDriving: 0, hos: 0 },
      contr_subst_ac: false,
    };
    assert(classifyCarrierSmsStatus(est) === 'clean', 'all-zero → clean');
  }));

  results.push(await t('classifyCarrierSmsStatus: in dataset, all null percentiles → clean', () => {
    const est = {
      in_sms_dataset: true,
      percentiles: {},
      contr_subst_ac: false,
    };
    assert(classifyCarrierSmsStatus(est) === 'clean', 'no percentile data → clean');
  }));

  results.push(await t('classifyCarrierSmsStatus: in dataset, nonzero → has_data', () => {
    const est = {
      in_sms_dataset: true,
      percentiles: { unsafeDriving: 45 },
      contr_subst_ac: false,
    };
    assert(classifyCarrierSmsStatus(est) === 'has_data', 'nonzero pct → has_data');
  }));

  results.push(await t('classifyCarrierSmsStatus: all zero but contr_subst_ac → has_data', () => {
    const est = {
      in_sms_dataset: true,
      percentiles: { unsafeDriving: 0, hos: 0 },
      contr_subst_ac: true,
    };
    assert(classifyCarrierSmsStatus(est) === 'has_data',
      'contr_subst_ac=true overrides zero percentiles');
  }));

  // ── Staleness ──────────────────────────────────────────────────────────

  results.push(await t('isSmsStale: fresh data (10 days)', () => {
    const now = new Date('2026-11-30');
    const asOf = new Date('2026-11-20');
    assert(!isSmsStale(asOf, now), '10 days should not be stale');
  }));

  results.push(await t('isSmsStale: exactly 45 days is not stale', () => {
    const now = new Date('2026-11-30');
    const asOf = new Date('2026-10-16');  // 45 days before Nov 30
    assert(!isSmsStale(asOf, now), '45 days should not be stale');
  }));

  results.push(await t('isSmsStale: 46 days is stale', () => {
    const now = new Date('2026-11-30');
    const asOf = new Date('2026-10-15');
    assert(isSmsStale(asOf, now), '46 days should be stale');
  }));

  results.push(await t('isSmsStale: null/missing → stale', () => {
    assert(isSmsStale(null), 'null → stale');
    assert(isSmsStale(undefined), 'undefined → stale');
    assert(isSmsStale(''), 'empty string → stale');
    assert(isSmsStale('not-a-date'), 'invalid date → stale');
  }));

  // ── Action capping ────────────────────────────────────────────────────

  results.push(await t('capEstimatedAction: always returns hold', () => {
    assert(capEstimatedAction('reject') === 'hold', 'reject → hold');
    assert(capEstimatedAction('hold') === 'hold', 'hold → hold');
  }));

  // ── buildSmsOverlay ───────────────────────────────────────────────────

  results.push(await t('buildSmsOverlay: returns null for not-in-dataset', () => {
    assert(buildSmsOverlay(null) === null, 'null → null');
    assert(buildSmsOverlay({ in_sms_dataset: false }) === null, 'not in dataset → null');
  }));

  results.push(await t('buildSmsOverlay: returns null for stale data', () => {
    const est = {
      in_sms_dataset: true,
      dataset_as_of: '2026-09-01',
      unsafe_driving: 45,
    };
    const now = new Date('2026-11-30');
    assert(buildSmsOverlay(est, now) === null, 'stale data → null');
  }));

  results.push(await t('buildSmsOverlay: returns overlay for fresh data', () => {
    const est = {
      in_sms_dataset: true,
      dataset_as_of: '2026-11-01',
      unsafe_driving: 45,
      crash_indicator: 30,
      hos: null,
      vehicle_maintenance: 60,
      driver_fitness: 20,
      controlled_substances: 0,
      hazmat: null,
      contr_subst_ac: false,
      segment: 'straight_small',
    };
    const now = new Date('2026-11-30');
    const overlay = buildSmsOverlay(est, now);
    assert(overlay !== null, 'should return overlay');
    assert(overlay.smsIsEstimated === true, 'isEstimated flag');
    assert(overlay.smsEstimatedBasics.unsafeDriving === 45, 'unsafeDriving');
    assert(overlay.smsEstimatedBasics.hos === null, 'hos should be null');
    assert(overlay.smsContrSubstAc === false, 'contr_subst_ac');
    assert(overlay.smsSegment === 'straight_small', 'segment');
  }));

  // ── Safety event groups ────────────────────────────────────────────────

  results.push(await t('SAFETY_EVENT_GROUPS: all 7 BASICs defined', () => {
    assert(BASIC_KEYS.length === 7, `expected 7 BASICs, got ${BASIC_KEYS.length}`);
    for (const key of BASIC_KEYS) {
      const g = SAFETY_EVENT_GROUPS[key];
      assert(g, `missing group for ${key}`);
      assert(g.label, `missing label for ${key}`);
      assert(Array.isArray(g.violationGroups) && g.violationGroups.length > 0,
        `missing violationGroups for ${key}`);
      assert(Array.isArray(g.inspTypes) && g.inspTypes.length > 0,
        `missing inspTypes for ${key}`);
    }
  }));

  // ── Size estimate ─────────────────────────────────────────────────────

  results.push(await t('SIZE_ESTIMATE: reasonable values', () => {
    assert(SIZE_ESTIMATE.rowCount > 400_000, 'rowCount too low');
    assert(SIZE_ESTIMATE.estimatedDiskMb > 30 && SIZE_ESTIMATE.estimatedDiskMb < 200,
      'estimatedDiskMb out of range');
  }));

  // ── Integration: full segment→percentile pipeline ─────────────────────

  results.push(await t('integration: segment + compute pipeline', () => {
    // 6 carriers, mixed segments
    const carriers = [
      makeCarrier(100, { vehicleType: 'straight', powerUnits: 2, measures: { unsafeDriving: 10, hos: 5 } }),
      makeCarrier(101, { vehicleType: 'straight', powerUnits: 3, measures: { unsafeDriving: 20, hos: 3 } }),
      makeCarrier(102, { vehicleType: 'straight', powerUnits: 5, measures: { unsafeDriving: 30, hos: 1 } }),
      makeCarrier(200, { vehicleType: 'tractor', powerUnits: 10, measures: { unsafeDriving: 5, hos: 15 } }),
      makeCarrier(201, { vehicleType: 'tractor', powerUnits: 20, measures: { unsafeDriving: 50, hos: 2 } }),
      makeCarrier(202, { vehicleType: 'combo', powerUnits: 8, measures: { unsafeDriving: 25, hos: 8 }, contr_subst_ac: true }),
    ];

    const segments = segmentCarriers(carriers);
    assert(segments.has('straight_small'), 'should have straight_small');
    assert(segments.has('combo_large'), 'should have combo_large');

    // Compute percentiles per segment
    const allResults = new Map();
    for (const [, segCarriers] of segments) {
      const segResults = computePercentiles(segCarriers);
      for (const [dot, data] of segResults) {
        allResults.set(dot, data);
      }
    }

    // straight_small segment: dots 100, 101, 102
    // unsafeDriving: 10→33, 20→67, 30→100
    assert(allResults.get(100).percentiles.unsafeDriving === 33,
      `dot 100 UD: ${allResults.get(100).percentiles.unsafeDriving}`);
    assert(allResults.get(102).percentiles.unsafeDriving === 100,
      `dot 102 UD: ${allResults.get(102).percentiles.unsafeDriving}`);

    // combo_large segment: dots 200, 201, 202
    // unsafeDriving: 5→33, 25→67, 50→100
    assert(allResults.get(200).percentiles.unsafeDriving === 33,
      `dot 200 UD: ${allResults.get(200).percentiles.unsafeDriving}`);
    assert(allResults.get(201).percentiles.unsafeDriving === 100,
      `dot 201 UD: ${allResults.get(201).percentiles.unsafeDriving}`);

    // contr_subst_ac carried through
    assert(allResults.get(202).contr_subst_ac === true, 'dot 202 contr_subst_ac');
    assert(allResults.get(200).contr_subst_ac === false, 'dot 200 contr_subst_ac');
  }));

  return results;
}
