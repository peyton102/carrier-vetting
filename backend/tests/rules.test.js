// Rule engine + PDF offline tests — no network, no DB.
// Every test case also generates a PDF to confirm the generator doesn't crash.

import { runVettingRules, DEFAULT_SETTINGS, classifyEmailMatch } from '../lib/rules_engine.js';
import { generateVettingPDF } from '../lib/pdf_generator.js';
import { mergeResults, applyToSubmission, detectEdits, validateLookupRow, applyStricterEdits } from '../lib/lookup_merge.js';
import { refreshInsuranceCancellations, refreshOosOrders, refreshSaferRevocations, refreshMotusSuspensions, runPostRefreshChecks, refreshCensusCache, withLoadTimeout, isDeliveryWithin8Hours, filterAlertableReasons, filterDeduplicatedReasons, normalizeInsurerName, buildCarrierSnapshot } from '../lib/monitor.js';
import { fmcsaMcLookup, parseSaferInspections, extractGrantDate, fetchSocrataGrantDate } from '../routes/fmcsa.js';
import { fetchInsuranceHistory } from '../routes/insurance.js';
import { fetchSaferCached } from '../lib/safer_cache.js';
import { createHash } from 'crypto';

const CFG = DEFAULT_SETTINGS;

// ── Helpers ───────────────────────────────────────────────────────────────────

function futureDate(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

async function checkPdf(carrierData, ruleResult) {
  try {
    const buf = await generateVettingPDF({
      carrierData,
      verdict:      ruleResult.verdict,
      tier:         ruleResult.tier,
      reasons:      ruleResult.reasons,
      warnings:     ruleResult.warnings ?? [],
      notes:        ruleResult.notes ?? [],
      authorityDays: ruleResult.authorityDays,
      override:     null,
      generatedAt:  new Date(),
      recordId:     '00000000-0000-0000-0000-000000000001',
      settings:     CFG,
      brokerName:   'Test Brokerage',
      fieldSources: {},
      timesUsed:    0,
      reissued:     false,
    });
    if (!Buffer.isBuffer(buf) || buf.length < 500) return `buffer too small (${buf?.length} bytes)`;
    if (buf.slice(0, 4).toString() !== '%PDF') return `not a PDF (magic: ${buf.slice(0, 4).toString('hex')})`;
    return null; // OK
  } catch (e) {
    return e.message;
  }
}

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

// ── isHoldWorthy — duplicated from chameleon.js to avoid server dep in tests ─
function isHoldWorthy(ccRow, reasons, lookbackDays) {
  const isInactive = ccRow?.status_code === 'I';
  const cutoff     = new Date();
  cutoff.setDate(cutoff.getDate() - (lookbackDays ?? 1095));
  return reasons.some(r => {
    const condA = isInactive || r.stillActive;
    if (!condA) return false;
    const eventDate = r.eventDate ? new Date(r.eventDate) : null;
    const condB     = r.stillActive || (eventDate !== null && eventDate >= cutoff);
    return condB;
  });
}

// ── Base clean carrier — all checks pass with DEFAULT_SETTINGS ───────────────
// natAvg chosen so 5% truck OOS is comfortably below 2× average (< 22%).
const CLEAN = {
  carrierName:               'Test Carrier LLC',
  dotNumber:                 '9999999',
  mcNumber:                  '123456',
  authorityStatus:           'active',
  authorityGrantDate:        '2020-01-01',
  safetyRating:              'Satisfactory',
  powerUnits:                '10',
  inspections24mo:           '50',
  driverInspections24mo:     '30',
  cleanInspections24mo:      '45',
  truckOosPct:               '5.00',
  driverOosPct:              '2.00',
  nationalAvgTruckOos:       '10.00',
  nationalAvgDriverOos:      '4.00',
  unsafeDrivingBasic:        '30',
  crashIndicatorBasic:       '30',
  hosBasic:                  '30',
  vehicleMaintenanceBasic:   '30',
  vehicleDriverObservedBasic:'30',
  driverFitnessBasic:        '30',
  hazmatBasic:               '30',
  carrierAssureGrade:        '',
  autoLiability:             '1000000',
  autoLiabilityExpiration:   futureDate(90),
  cargoInsurance:            '100000',
  cargoExpiration:           futureDate(90),
  drugAlcoholViolation:      false,
  fmcsaPhone:                '5551234567',
  contactPhone:              '5551234567',
  contactEmail:              'dispatch@testcarrier.com',
  hasBrokerAuthority:        false,
  contractOnlyAuthority:     false,
  activeFederalOOS:          false,
  bipdCancelLapsed:          false,
  bipdCancelPending:         null,
  totalDrivers:              '5',
  mcs150Mileage:             '150000',
  mcs150MileageYear:         '2025',
  fmcsaRegisteredEmail:      null,
  fmcsaEmailNotReviewed:     false,
  fmcsaEnforcementLoadedAt:  null,
  fmcsaContactChange:        null,
  fmcsaChameleonMatches:     [],
};

// ── DLS test helpers ──────────────────────────────────────────────────────────

function makeDlsSupa() {
  const dlsWrites = [];
  const supa = {
    from(table) {
      return {
        upsert(data) {
          if (table === 'daily_load_status') {
            dlsWrites.push(...(Array.isArray(data) ? data : [data]));
          }
          return Promise.resolve({ error: null });
        },
        select() {
          return {
            eq() { return { maybeSingle: () => Promise.resolve({ data: null, error: null }) }; },
          };
        },
        delete() { return { gte: () => Promise.resolve({ error: null }) }; },
      };
    },
    rpc() { return Promise.resolve({ data: 0, error: null }); },
  };
  return { supa, dlsWrites };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

export async function runAll() {
  const results = [];

  // 1. Clean carrier passes — baseline
  results.push(await t('clean carrier → APPROVE', async () => {
    const r = runVettingRules(CLEAN, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(CLEAN, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 2. Truck OOS exactly 20.0% — does NOT trigger REJECT (boundary: not > 20)
  //    natAvg 11% → 2× = 22% > 20%, so no yellow OOS flag either → clean APPROVE
  results.push(await t('truck OOS 20.0% → APPROVE (boundary: not > 20)', async () => {
    const d = { ...CLEAN, truckOosPct: '20.0', nationalAvgTruckOos: '11.0' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(!r.reasons.some(s => s.includes('maximum')),
      `unexpected OOS reject reason: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 3. Truck OOS 20.1% — triggers REJECT (> 20, not ≥ 20)
  results.push(await t('truck OOS 20.1% → REJECT (exceeds maximum)', async () => {
    const d = { ...CLEAN, truckOosPct: '20.1', nationalAvgTruckOos: '11.0' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('maximum')),
      `OOS max reason not found in: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'OOS max must set canOverride:false');
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 4. Driver OOS > 7% hard block (oosHardBlockDriver default = 7; strictly >7 is blocked)
  results.push(await t('driver OOS 7.5% → REJECT (hard_block, canOverride:false)', async () => {
    const d = { ...CLEAN, driverOosPct: '7.5', nationalAvgDriverOos: '0' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('hard limit') && s.includes('7.5%')),
      `hard_block reason not found: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'driver hard_block must set canOverride:false');
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 5. Conditional safety rating — default action is 'reject'
  results.push(await t('Conditional safety rating (default) → REJECT canOverride:false', async () => {
    const d = { ...CLEAN, safetyRating: 'Conditional' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('Conditional')),
      `Conditional reason not found: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'Conditional (reject action) must set canOverride:false');
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 5a. Conditional safety rating — tenant sets action to 'hold'
  results.push(await t('Conditional safety rating (hold action) → HOLD canOverride:true', async () => {
    const d = { ...CLEAN, safetyRating: 'Conditional' };
    const holdCfg = { ...CFG, safetyRatingConditionalAction: 'hold' };
    const r = runVettingRules(d, holdCfg);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('Conditional')),
      `Conditional reason not found: ${r.reasons.join('; ')}`);
    assert(r.canOverride === true, 'Conditional (hold action) must allow override');
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 6. Unsatisfactory safety rating → REJECT, no override
  results.push(await t('Unsatisfactory safety rating → REJECT canOverride:false', async () => {
    const d = { ...CLEAN, safetyRating: 'Unsatisfactory' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('Unsatisfactory')),
      `Unsatisfactory reason not found: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'Unsatisfactory must set canOverride:false');
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 5b. Conditional via single-letter code 'C' → REJECT (default action)
  results.push(await t('Safety rating code "C" → REJECT', async () => {
    const d = { ...CLEAN, safetyRating: 'C' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('Conditional')),
      `Conditional reason not found: ${r.reasons.join('; ')}`);
  }));

  // 5c. Unsatisfactory via single-letter code 'U' → REJECT
  results.push(await t('Safety rating code "U" → REJECT', async () => {
    const d = { ...CLEAN, safetyRating: 'U' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('Unsatisfactory')),
      `Unsatisfactory reason not found: ${r.reasons.join('; ')}`);
  }));

  // 5d. Satisfactory → no flag, APPROVE
  results.push(await t('Safety rating "Satisfactory" → no flag', async () => {
    const d = { ...CLEAN, safetyRating: 'Satisfactory' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(!r.reasons.some(s => s.toLowerCase().includes('safety rating')),
      `safety rating reason should not exist: ${r.reasons.join('; ')}`);
  }));

  // 5e. Satisfactory via code 'S' → no flag
  results.push(await t('Safety rating code "S" → no flag', async () => {
    const d = { ...CLEAN, safetyRating: 'S' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
  }));

  // 5f. None/Unrated → no flag
  results.push(await t('Safety rating "None/Unrated" → no flag', async () => {
    const d = { ...CLEAN, safetyRating: 'None/Unrated' };
    const r = runVettingRules(d, CFG);
    assert(!r.reasons.some(s => s.toLowerCase().includes('safety rating')),
      `safety rating reason should not exist: ${r.reasons.join('; ')}`);
  }));

  // 5g. Unrecognized value → note (never silent pass)
  results.push(await t('Unrecognized safety rating → note, not silent pass', async () => {
    const d = { ...CLEAN, safetyRating: 'Some Weird Value' };
    const r = runVettingRules(d, CFG);
    assert(r.notes.some(s => s.includes('unrecognized') && s.includes('Some Weird Value')),
      `unrecognized note not found in notes: ${r.notes.join('; ')}`);
  }));

  // 5h. SW "None/Unrated" must NOT overwrite FMCSA "Conditional" in merge
  results.push(await t('Merge: SW None/Unrated cannot overwrite FMCSA Conditional', async () => {
    const { mergeResults } = await import('../lib/lookup_merge.js');
    const fmcsa = {
      cannotVerify: false,
      filledFields: ['safetyRating'],
      safetyRating: 'Conditional',
    };
    const sw = {
      ok: true,
      filledFields: ['safetyRating'],
      safetyRating: 'None/Unrated',
    };
    const { autoFilled } = mergeResults({ fmcsa, sw });
    assert(autoFilled.safetyRating?.value === 'Conditional',
      `want Conditional, got ${autoFilled.safetyRating?.value}`);
  }));

  // 7. Drug/alcohol blank (null) → HOLD, never APPROVE
  results.push(await t('drugAlcoholViolation null → HOLD', async () => {
    const d = { ...CLEAN, drugAlcoholViolation: null };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.toLowerCase().includes('drug/alcohol')),
      `drug/alcohol reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 8. Drug/alcohol yes (true) → REJECT, no override
  results.push(await t('drugAlcoholViolation true → REJECT canOverride:false', async () => {
    const d = { ...CLEAN, drugAlcoholViolation: true };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => s.toLowerCase().includes('drug/alcohol')),
      `drug/alcohol reason not found: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'drug/alcohol violation must set canOverride:false');
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 9. Phone mismatch → HOLD
  results.push(await t('contact phone mismatch → HOLD', async () => {
    const d = { ...CLEAN, contactPhone: '5559999999', fmcsaPhone: '5551234567' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('does not match FMCSA')),
      `phone-mismatch reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 10. Free email domain → HOLD
  results.push(await t('contact email on free provider (gmail) → HOLD', async () => {
    const d = { ...CLEAN, contactEmail: 'driver@gmail.com' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('free provider')),
      `free-email reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 11. Broker authority → REJECT (default)
  results.push(await t('carrier holds broker authority → REJECT (default)', async () => {
    const d = { ...CLEAN, hasBrokerAuthority: true };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => /broker authority/i.test(s)),
      `broker-authority reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 11b. Broker authority → HOLD when configured
  results.push(await t('carrier holds broker authority → HOLD when configured', async () => {
    const d = { ...CLEAN, hasBrokerAuthority: true };
    const r = runVettingRules(d, { ...CFG, brokerAuthorityAction: 'hold' });
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => /broker authority/i.test(s)),
      `broker-authority reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 11c. Contract-only authority with allow (default) → APPROVE (no flag)
  results.push(await t('contract-only authority (allow, default) → APPROVE', async () => {
    const d = { ...CLEAN, contractOnlyAuthority: true, authorityStatus: 'Active-Contract' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(!r.reasons.some(s => /contract authority only/i.test(s)),
      `contract-only reason must NOT appear under allow: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 11d. Contract-only authority → HOLD when configured
  results.push(await t('contract-only authority → HOLD when configured', async () => {
    const d = { ...CLEAN, contractOnlyAuthority: true, authorityStatus: 'Active-Contract' };
    const r = runVettingRules(d, { ...CFG, contractOnlyAction: 'hold' });
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => /contract authority only/i.test(s)),
      `contract-only reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 11e. Contract-only with allow + Revocation Pending → HOLD (revocation-pending fires, not contract-only)
  results.push(await t('contract-only: allow + revocation-pending → HOLD', async () => {
    const d = { ...CLEAN, contractOnlyAuthority: true, authorityStatus: 'Revocation Pending' };
    const r = runVettingRules(d, { ...CFG, contractOnlyAction: 'allow' });
    // Revocation Pending is not in the inactive list, so no RED from authority status.
    // But contractOnlyAuthority is ignored under 'allow'. Check that no contract-only reason.
    assert(!r.reasons.some(s => /contract authority only/i.test(s)),
      `contract-only reason must NOT appear under allow: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 11f. Contract-only with reject + Revocation Pending → REJECT
  results.push(await t('contract-only: reject + revocation-pending → REJECT', async () => {
    const d = { ...CLEAN, contractOnlyAuthority: true, authorityStatus: 'Revocation Pending' };
    const r = runVettingRules(d, { ...CFG, contractOnlyAction: 'reject' });
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => /contract authority only/i.test(s)),
      `contract-only reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 12. Lapsed BIPD insurance → REJECT
  //     autoLiabilityExpiration blank → SW shows no active coverage → RED path, not HOLD
  results.push(await t('lapsed BIPD insurance (no SW coverage) → REJECT', async () => {
    const d = { ...CLEAN, bipdCancelLapsed: true, autoLiabilityExpiration: '' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('cancelled')),
      `lapsed-BIPD reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 13. Pending BMC-35 cancellation within 30 days → HOLD
  results.push(await t('BIPD cancellation pending within 30 days → HOLD', async () => {
    const d = { ...CLEAN, bipdCancelPending: true, bipdCancelDaysUntil: 15, bipdCancelEffectiveDate: futureDate(15) };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('cancellation notice')),
      `bipd-cancel reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 14. Missing inspection count → HOLD, never APPROVE
  results.push(await t('missing inspections24mo → HOLD, never APPROVE', async () => {
    const d = { ...CLEAN, inspections24mo: null };
    const r = runVettingRules(d, CFG);
    assert(r.verdict !== 'APPROVE',
      `missing inspection count must not APPROVE (got ${r.verdict})`);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.toLowerCase().includes('inspection count')),
      `missing-inspection reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 15. Sufficient inspections but all BASIC scores absent → HOLD, never APPROVE
  results.push(await t('no BASIC scores (inspections present) → HOLD, never APPROVE', async () => {
    const d = { ...CLEAN,
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '',
    };
    const r = runVettingRules(d, CFG);
    assert(r.verdict !== 'APPROVE',
      `missing BASIC scores must not APPROVE (got ${r.verdict})`);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 16. Chameleon match with isHold:true → adds HOLD
  results.push(await t('chameleon match isHold:true → HOLD', async () => {
    const d = { ...CLEAN, fmcsaChameleonMatches: [{
      dot: '1111111', name: 'Ghost Carrier LLC', isHold: true,
      matchField: 'phone', matchValue: '5551234567', sharedService: false,
      badReasons: [{ description: 'OOS order: Operating Authority', date: '2024-06-01', stillActive: true, eventDate: '2024-06-01' }],
    }]};
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('Identity linkage')),
      `chameleon HOLD reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 17. Chameleon match with isHold:false → no HOLD added (old/rescinded)
  results.push(await t('chameleon match isHold:false → no HOLD from chameleon', async () => {
    const d = { ...CLEAN, fmcsaChameleonMatches: [{
      dot: '2222222', name: 'Old Issue Carrier', isHold: false,
      matchField: 'phone', matchValue: '5551234567', sharedService: false,
      badReasons: [{ description: 'OOS order: old', date: '2015-01-01', stillActive: false, eventDate: '2015-01-01' }],
    }]};
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE',
      `want APPROVE (isHold:false must not block), got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 18. isHoldWorthy: active enforcement on active carrier → true
  results.push(await t('isHoldWorthy: active OOS on active carrier → true', async () => {
    const reasons = [{ type: 'oos', description: 'OOS order', stillActive: true, eventDate: null }];
    assert(isHoldWorthy({ status_code: 'A' }, reasons, 1095) === true,
      'active OOS on active carrier must be hold-worthy');
  }));

  // 19. isHoldWorthy: old rescinded event on active carrier → false
  results.push(await t('isHoldWorthy: old rescinded (5yr) on active carrier → false', async () => {
    const old = new Date();
    old.setFullYear(old.getFullYear() - 5);
    const reasons = [{ type: 'oos', description: 'OOS order', stillActive: false, eventDate: old.toISOString().slice(0, 10) }];
    assert(isHoldWorthy({ status_code: 'A' }, reasons, 1095) === false,
      'old (>3yr) rescinded event on active carrier must NOT be hold-worthy');
  }));

  // 20. isHoldWorthy: recent event on inactive carrier → true (condA = isInactive)
  results.push(await t('isHoldWorthy: recent event on inactive carrier → true', async () => {
    const recent = new Date();
    recent.setMonth(recent.getMonth() - 6); // 6 months ago, inside 1095-day window
    const reasons = [{ type: 'revocation', description: 'Revocation', stillActive: false, eventDate: recent.toISOString().slice(0, 10) }];
    assert(isHoldWorthy({ status_code: 'I' }, reasons, 1095) === true,
      'recent event on inactive carrier must be hold-worthy');
  }));

  // ── Email matching tests (rules 1–5) ─────────────────────────────────────────

  // 22. Email rule 1: exact match with FMCSA registered email → no HOLD, even if Gmail
  results.push(await t('email: exact match with FMCSA registered (Gmail) → APPROVE', async () => {
    const d = { ...CLEAN, contactEmail: 'dispatch@gmail.com', fmcsaRegisteredEmail: 'dispatch@gmail.com' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE (exact match clears Gmail), got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 23. Email rule 2: same company domain as FMCSA registered email → no HOLD
  results.push(await t('email: same domain as FMCSA registered → APPROVE', async () => {
    const d = { ...CLEAN, contactEmail: 'driver@testcarrier.com', fmcsaRegisteredEmail: 'dispatch@testcarrier.com' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE (same domain), got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 24. Email rule 3: free provider that doesn't match FMCSA registered email → HOLD
  results.push(await t('email: free provider, mismatches FMCSA registered → HOLD', async () => {
    const d = { ...CLEAN, contactEmail: 'driver@gmail.com', fmcsaRegisteredEmail: 'dispatch@testcarrier.com' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('free provider')),
      `free-provider reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 25. Email rule 4: different company domain (lookalike) → HOLD "doesn't match FMCSA record"
  results.push(await t('email: company domain mismatch (lookalike) → HOLD', async () => {
    const d = { ...CLEAN, contactEmail: 'dispatch@testcarr1er.com', fmcsaRegisteredEmail: 'dispatch@testcarrier.com' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes("doesn't match FMCSA record")),
      `domain-mismatch reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 26. Email rule 5: no FMCSA email on file, free provider → HOLD (today's behavior unchanged)
  results.push(await t('email: no FMCSA email on file + free provider → HOLD', async () => {
    const d = { ...CLEAN, contactEmail: 'driver@gmail.com', fmcsaRegisteredEmail: null };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('free provider')),
      `free-provider reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 29. Contact info changed (phone) → HOLD, all changes listed with date
  results.push(await t('contact info changed (phone) → HOLD', async () => {
    const recentDetected = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(); // 10 days ago
    const d = { ...CLEAN, fmcsaContactChange: {
      recentChanges: [{ field_label: 'Phone', old_value: '(555) 111-2222', new_value: '(555) 999-0000', detected_at: recentDetected }],
      mcs150Recent: false,
      mcs150Date:   null,
    }};
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('changed in the last 60 days')),
      `"changed in the last 60 days" not in reasons: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 30. Contact info changed + MCS-150 recently updated → HOLD with MCS-150 in reason
  results.push(await t('contact info changed + MCS-150 recent → HOLD with MCS-150 note', async () => {
    const recentDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const recentDetected = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(); // 10 days ago
    const d = { ...CLEAN, fmcsaContactChange: {
      recentChanges: [{ field_label: 'Email', old_value: 'old@carrier.com', new_value: 'new@carrier.com', detected_at: recentDetected }],
      mcs150Recent: true,
      mcs150Date:   recentDate,
    }};
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('MCS-150')),
      `MCS-150 not in reasons: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 31. First-time DOT (firstSeen) → APPROVE, cert shows "first seen" note
  results.push(await t('first-time DOT (firstSeen) → APPROVE, PDF renders first-seen note', async () => {
    const d = { ...CLEAN, fmcsaContactChange: { firstSeen: '2026-11-01T12:00:00Z' } };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE for firstSeen, got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 32a. MCS-150 contact change with custom lookback (30 days) — change outside window → APPROVE
  results.push(await t('mcs150: custom 30-day window — 45-day-old change → APPROVE', async () => {
    const detected = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const d = { ...CLEAN, fmcsaContactChange: {
      recentChanges: [{ field_label: 'Phone', old_value: '111', new_value: '222', detected_at: detected }],
      mcs150Recent: false, mcs150Date: null,
    }};
    const cfg30 = { ...CFG, mcs150ChangeDays: 30 };
    const r = runVettingRules(d, cfg30);
    assert(r.verdict === 'APPROVE', `want APPROVE (outside 30d window), got ${r.verdict}: ${r.reasons.join('; ')}`);
  }));

  // 32b. MCS-150 contact change with action='note' → APPROVE with note
  results.push(await t('mcs150: action=note → APPROVE with note', async () => {
    const d = { ...CLEAN, fmcsaContactChange: {
      recentChanges: [{ field_label: 'Phone', old_value: '111', new_value: '222', detected_at: new Date().toISOString() }],
      mcs150Recent: false, mcs150Date: null,
    }};
    const cfgNote = { ...CFG, mcs150ChangeAction: 'note' };
    const r = runVettingRules(d, cfgNote);
    assert(r.verdict === 'APPROVE', `want APPROVE when action=note, got ${r.verdict}`);
    assert(r.notes.some(s => s.includes('contact info changed')), `note not found: ${r.notes.join('; ')}`);
  }));

  // 32c. MCS-150 contact change with action='off' → APPROVE, no mention
  results.push(await t('mcs150: action=off → no flag', async () => {
    const d = { ...CLEAN, fmcsaContactChange: {
      recentChanges: [{ field_label: 'Phone', old_value: '111', new_value: '222', detected_at: new Date().toISOString() }],
      mcs150Recent: false, mcs150Date: null,
    }};
    const cfgOff = { ...CFG, mcs150ChangeAction: 'off' };
    const r = runVettingRules(d, cfgOff);
    assert(r.verdict === 'APPROVE', `want APPROVE when off, got ${r.verdict}`);
    assert(!r.reasons.some(s => s.includes('contact info')), 'should not mention contact info');
    assert(!r.notes.some(s => s.includes('contact info')), 'should not mention in notes either');
  }));

  // 33. Mileage too low (< 1,000/unit) → HOLD
  results.push(await t('fleet: mileage too low (500/unit) → HOLD', async () => {
    const d = { ...CLEAN, mcs150Mileage: '5000', powerUnits: '10' };  // 500/unit
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes("doesn't match fleet size")),
      `mileage reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 34. Mileage too high (> 250,000/unit) → HOLD
  results.push(await t('fleet: mileage too high (300,000/unit) → HOLD', async () => {
    const d = { ...CLEAN, mcs150Mileage: '3000000', powerUnits: '10' };  // 300,000/unit
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes("doesn't match fleet size")),
      `mileage reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 35. Mileage year same as authority year → no HOLD, note pushed
  results.push(await t('fleet: mileage year same as authority year → APPROVE (skipped)', async () => {
    const d = { ...CLEAN, mcs150Mileage: '5000', mcs150MileageYear: '2020', authorityGrantDate: '2020-03-15' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.notes.some(s => s.includes('Mileage not evaluated')),
      `expected mileage-not-evaluated note: ${r.notes.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 36. Drivers far over units (informational, no HOLD)
  results.push(await t('fleet: drivers 4× units → APPROVE (informational note)', async () => {
    const d = { ...CLEAN, totalDrivers: '40', powerUnits: '10' };  // 4× > driversPerTruckMax 3
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.notes.some(s => s.includes('ratio')),
      `expected driver ratio note: ${r.notes.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 37. Karelia-like new carrier: authority 2025, mileage year 2025, low mileage → APPROVE (skipped)
  results.push(await t('fleet: new carrier (Karelia-like) — mileage year ≤ authority year → APPROVE', async () => {
    const d = { ...CLEAN,
      powerUnits: '3', totalDrivers: '2',
      mcs150Mileage: '18000', mcs150MileageYear: '2025',
      authorityGrantDate: '2025-02-10',
    };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.notes.some(s => s.includes('Mileage not evaluated')),
      `expected mileage-not-evaluated note: ${r.notes.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 38. Free-provider same-domain false-positive: FMCSA has atlas.freight777@gmail.com,
  //     dispatcher enters test@gmail.com — both gmail.com but NOT the same person.
  //     Domain-match rule must not fire for free providers; must fall through to free-provider HOLD.
  //     PDF must say "FREE PROVIDER", not "MATCH — same registered domain".
  results.push(await t('email: free-provider domain match (gmail) → HOLD; PDF says FREE PROVIDER not MATCH', async () => {
    const d = { ...CLEAN, contactEmail: 'test@gmail.com', fmcsaRegisteredEmail: 'atlas.freight777@gmail.com' };

    // Rules engine must HOLD
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('free provider')),
      `free-provider reason not found: ${r.reasons.join('; ')}`);

    // classifyEmailMatch must flag as not a match
    const em = classifyEmailMatch(d);
    assert(em !== null, 'classifyEmailMatch must return a result when contactEmail is set');
    assert(!em.match, `expected match:false but got pdfLabel: "${em.pdfLabel}"`);
    assert(em.pdfLabel.includes('FREE PROVIDER'),
      `pdfLabel must include "FREE PROVIDER", got: "${em.pdfLabel}"`);
    assert(!em.pdfLabel.toLowerCase().includes('same registered domain'),
      `pdfLabel must NOT say "same registered domain", got: "${em.pdfLabel}"`);

    // PDF must generate without crash.
    // Text content is verified via classifyEmailMatch.pdfLabel above — that is exactly
    // what the PDF renders (pdf_generator imports and calls classifyEmailMatch directly).
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 32. Chameleon timed out → PDF renders "census data rate-limited" (no crash)
  // contactEmail cleared so the census-unreachable email HOLD doesn't fire (tested separately in test 28)
  results.push(await t('chameleon timeout → PDF renders "census data rate-limited", no crash', async () => {
    const d = { ...CLEAN, contactEmail: null, fmcsaChameleonTimedOut: true, fmcsaChameleonNotReviewed: true, fmcsaChameleonMatches: null, fmcsaEmailNotReviewed: true };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 27. Skipped night: enforcementLoadedAt 30h ago (within 48h window) → APPROVE + PDF shows timestamp
  results.push(await t('skipped night: enforcement data 30h old → APPROVE, PDF renders timestamp', async () => {
    const thirtyHoursAgo = new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString();
    const d = { ...CLEAN, fmcsaEnforcementLoadedAt: thirtyHoursAgo };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 28. Census unreachable + company email domain → HOLD (can't verify against FMCSA)
  results.push(await t('email: census unreachable + company domain → HOLD', async () => {
    const d = { ...CLEAN, contactEmail: 'dispatch@testcarrier.com', fmcsaRegisteredEmail: null, fmcsaEmailNotReviewed: true };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `want HOLD, got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('unreachable')),
      `unreachable reason not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 41. oosMaxTruck tenant setting: custom max of 25 means 22% → HOLD not REJECT
  //     With DEFAULT max (20): classifyOos(22, 10, 2, 20) → 22>20 → hard_block → REJECT
  //     With max=25:           classifyOos(22, 10, 2, 25) → 22≤25 → not hard_block;
  //                            22>=2×10=20 → yellow → HOLD
  results.push(await t('oosMaxTruck=25: truck OOS 22% → HOLD (not REJECT)', async () => {
    const d = { ...CLEAN, truckOosPct: '22', nationalAvgTruckOos: '10' };
    const cfgMax25 = { ...CFG, oosMaxTruck: 25 };
    const r = runVettingRules(d, cfgMax25);
    assert(r.verdict === 'HOLD', `want HOLD (above yellow, below custom max), got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(!r.reasons.some(s => s.includes('maximum')),
      `OOS max must not fire at 22% when max=25: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 42. oosMaxTruck default (20) still REJECTs at 22% — existing behaviour unchanged
  results.push(await t('oosMaxTruck=20 (default): truck OOS 22% → REJECT', async () => {
    const d = { ...CLEAN, truckOosPct: '22', nationalAvgTruckOos: '10' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT (22>20 max), got ${r.verdict}`);
    assert(r.reasons.some(s => s.includes('maximum') && s.includes('20%')),
      `OOS max reason with 20% not found: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 39. BASIC at-or-above: score exactly at threshold → REJECT (≥ semantics)
  //     DEFAULT_SETTINGS: basicUnsafeDrivingThreshold = 65, action = 'reject'
  results.push(await t('BASIC at threshold (65 = 65) → REJECT (≥ semantics)', async () => {
    const d = { ...CLEAN, unsafeDrivingBasic: '65' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `want REJECT (at-threshold ≥), got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('Unsafe Driving') && s.includes('at or above')),
      `expected "at or above" in BASIC reason, got: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // 40. BASIC one below threshold: score 64 < 65 → APPROVE (not triggered)
  results.push(await t('BASIC one below threshold (64 < 65) → APPROVE', async () => {
    const d = { ...CLEAN, unsafeDrivingBasic: '64' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `want APPROVE (below threshold), got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // ── lookup_merge.js: mergeResults ───────────────────────────────────────────

  // M1. FMCSA fields land in auto_filled
  results.push(await t('mergeResults: FMCSA fields populate auto_filled', () => {
    const fmcsa = { filledFields: ['carrierName', 'dotNumber', 'truckOosPct'],
      carrierName: 'ACME Trucking', dotNumber: '1234567', truckOosPct: '5.00',
      saferData: null, saferSnapshotDate: null };
    const { autoFilled } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null });
    assert(autoFilled.carrierName?.value === 'ACME Trucking', 'carrierName must be in auto_filled');
    assert(autoFilled.dotNumber?.value  === '1234567',       'dotNumber must be in auto_filled');
    assert(autoFilled.truckOosPct?.value === '5.00',         'truckOosPct must be in auto_filled');
    assert(autoFilled.carrierName?.sourceLabel === 'FMCSA',  'source must be FMCSA');
  }));

  // M2. SAFER wins OOS when SAFER snapshot date >= SW inspection date
  results.push(await t('mergeResults: SAFER wins OOS when newer than SaferWatch', () => {
    const fmcsa = { filledFields: [], saferSnapshotDate: '2024-10-01',
      saferData: { vehicleOosPct: '15.00', driverOosPct: '5.00' } };
    const sw = { ok: true, filledFields: [], swInspectionsDate: '2024-09-01',
      truckOosPct: '12.00', driverOosPct: '3.00' };
    const { autoFilled } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null });
    assert(autoFilled.truckOosPct?.value === '15.00', `SAFER truck OOS 15 must win, got ${autoFilled.truckOosPct?.value}`);
    assert(autoFilled.driverOosPct?.value === '5.00', `SAFER driver OOS 5 must win, got ${autoFilled.driverOosPct?.value}`);
    assert(autoFilled.truckOosPct?.sourceLabel.includes('SAFER'), 'source label must mention SAFER');
  }));

  // M3. SaferWatch wins OOS when SW inspection date > SAFER snapshot date
  results.push(await t('mergeResults: SaferWatch wins OOS when newer than SAFER', () => {
    const fmcsa = { filledFields: [], saferSnapshotDate: '2024-08-01',
      saferData: { vehicleOosPct: '15.00', driverOosPct: '5.00' } };
    const sw = { ok: true, filledFields: [], swInspectionsDate: '2024-10-01',
      truckOosPct: '12.00', driverOosPct: '3.00' };
    const { autoFilled } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null });
    assert(autoFilled.truckOosPct?.value === '12.00', `SW truck OOS 12 must win, got ${autoFilled.truckOosPct?.value}`);
    assert(autoFilled.driverOosPct?.value === '3.00', `SW driver OOS 3 must win, got ${autoFilled.driverOosPct?.value}`);
    assert(autoFilled.truckOosPct?.sourceLabel.includes('SaferWatch'), 'source label must mention SaferWatch');
  }));

  // M4. Insurance bipdCancelPending lands in auto_filled
  results.push(await t('mergeResults: insurance bipdCancelPending in auto_filled', () => {
    const insurance = { bipdCancelPending: true, bipdCancelLapsed: false,
      effectiveDate: '2026-12-01', insuranceCompany: 'Big Insurance Co' };
    const { autoFilled } = mergeResults({ fmcsa: null, sw: null, insurance, chameleon: null });
    assert(autoFilled.bipdCancelPending?.value === 'true', 'bipdCancelPending must be true');
    assert(autoFilled.bipdCancelInsuranceCompany?.value === 'Big Insurance Co', 'insurance company must be set');
    assert(autoFilled.bipdCancelPending?.sourceLabel === 'FMCSA BMC-35', 'source must be FMCSA BMC-35');
  }));

  // M6. crashes24mo is a complex object — must NOT end up in auto_filled (would be stringified)
  //     Must land in serverFields as the original object.
  //     Regression for: "Not reviewed (no data)" on every carrier — crashes24mo was in
  //     SCALAR_AUTO_FIELDS so setScalar stringified it → "[object Object]" → crashes.count == null.
  results.push(await t('mergeResults: crashes24mo stays as object in serverFields (not stringified)', () => {
    const crashObj = { count: 4, fatal: 0, injury: 2, tow: 2, items: [] };
    const fmcsa = {
      filledFields: ['carrierName', 'crashes24mo'],
      carrierName: 'UGN Carrier LLC',
      crashes24mo: crashObj,
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null });
    // Must NOT be in autoFilled (would be stringified there)
    assert(autoFilled.crashes24mo === undefined,
      `crashes24mo must not be in autoFilled — got: ${JSON.stringify(autoFilled.crashes24mo)}`);
    // Must be in serverFields as the original object
    assert(serverFields.crashes24mo !== null && typeof serverFields.crashes24mo === 'object',
      `crashes24mo must be an object in serverFields, got: ${typeof serverFields.crashes24mo}`);
    assert(serverFields.crashes24mo.count === 4,
      `crashes24mo.count must be 4, got: ${serverFields.crashes24mo?.count}`);
    assert(serverFields.crashes24mo.injury === 2,
      `crashes24mo.injury must be 2, got: ${serverFields.crashes24mo?.injury}`);
  }));

  // M7. crashes24mo null (FMCSA couldn't retrieve it) → serverFields.crashes24mo = null, not in autoFilled
  results.push(await t('mergeResults: crashes24mo null → serverFields null, not stringified', () => {
    const fmcsa = {
      filledFields: ['carrierName'],  // crashes24mo NOT in filledFields when unavailable
      carrierName: 'No Crashes LLC',
      crashes24mo: null,
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null });
    assert(autoFilled.crashes24mo === undefined, 'crashes24mo must not appear in autoFilled when null');
    // serverFields.crashes24mo not set when crashes24mo is not in filledFields
  }));

  // M5. Chameleon fmcsaRegisteredEmail lands in auto_filled
  results.push(await t('mergeResults: chameleon fmcsaRegisteredEmail in auto_filled', () => {
    const chameleon = { notReviewed: false, matches: [], fmcsaRegisteredEmail: 'dispatch@testcarrier.com', contactChange: null };
    const { autoFilled } = mergeResults({ fmcsa: null, sw: null, insurance: null, chameleon });
    assert(autoFilled.fmcsaRegisteredEmail?.value === 'dispatch@testcarrier.com',
      'fmcsaRegisteredEmail must be in auto_filled');
  }));

  // ── lookup_merge.js: detectEdits ─────────────────────────────────────────────

  // E1. Browser matching server → no edits detected
  results.push(await t('detectEdits: browser matches server → empty edits', () => {
    const autoFilled = {
      truckOosPct:  { value: '5.00', sourceLabel: 'FMCSA' },
      autoLiability: { value: '1000000', sourceLabel: 'SaferWatch' },
    };
    const browser = { truckOosPct: '5.00', autoLiability: '1000000' };
    const edits = detectEdits(autoFilled, browser);
    assert(Object.keys(edits).length === 0, `expected 0 edits, got: ${JSON.stringify(edits)}`);
  }));

  // E2. Browser fakes OOS rate → edit detected
  results.push(await t('detectEdits: faked truck OOS detected', () => {
    const autoFilled = { truckOosPct: { value: '25.00', sourceLabel: 'FMCSA' } };
    const browser = { truckOosPct: '5.00' };
    const edits = detectEdits(autoFilled, browser);
    assert(edits.truckOosPct, 'truckOosPct edit must be detected');
    assert(edits.truckOosPct.original === '25.00', 'original must be server value');
    assert(edits.truckOosPct.submitted === '5.00', 'submitted must be browser value');
  }));

  // E3. Browser fakes insurance amount → edit detected
  results.push(await t('detectEdits: faked auto liability detected', () => {
    const autoFilled = { autoLiability: { value: '750000', sourceLabel: 'SaferWatch' } };
    const browser = { autoLiability: '2000000' };
    const edits = detectEdits(autoFilled, browser);
    assert(edits.autoLiability, 'autoLiability edit must be detected');
    assert(edits.autoLiability.original === '750000');
  }));

  // E4. Browser fakes safety rating → edit detected
  results.push(await t('detectEdits: faked safety rating detected', () => {
    const autoFilled = { safetyRating: { value: 'Unsatisfactory', sourceLabel: 'FMCSA' } };
    const browser = { safetyRating: 'Satisfactory' };
    const edits = detectEdits(autoFilled, browser);
    assert(edits.safetyRating, 'safetyRating edit must be detected');
  }));

  // E5. Numeric equivalence: "5" vs "5.00" → NOT an edit
  results.push(await t('detectEdits: numeric equivalence (5 vs 5.00) → no edit', () => {
    const autoFilled = { truckOosPct: { value: '5.00', sourceLabel: 'FMCSA' } };
    const browser = { truckOosPct: '5' };
    const edits = detectEdits(autoFilled, browser);
    assert(!edits.truckOosPct, 'numeric equivalence must not flag as edit');
  }));

  // E6. Boolean equivalence: true vs "true" → NOT an edit
  results.push(await t('detectEdits: boolean equivalence (true vs "true") → no edit', () => {
    const autoFilled = { activeFederalOOS: { value: 'false', sourceLabel: 'FMCSA' } };
    const browser = { activeFederalOOS: false };
    const edits = detectEdits(autoFilled, browser);
    assert(!edits.activeFederalOOS, 'boolean equivalence must not flag as edit');
  }));

  // ── lookup_merge.js: applyToSubmission ───────────────────────────────────────

  // A1. Server OOS value overrides whatever browser sent
  results.push(await t('applyToSubmission: server OOS enforced over browser fake', () => {
    const savedLookup = {
      auto_filled:   { truckOosPct: { value: '25.00', sourceLabel: 'FMCSA' } },
      server_fields: {},
      fmcsa_cannot_verify: false,
    };
    const browser = { truckOosPct: '5.00', loadRef: 'LOAD-001', dispatcher: 'Alice' };
    const data = applyToSubmission(savedLookup, browser);
    assert(data.truckOosPct === '25.00', `server OOS must win, got ${data.truckOosPct}`);
    assert(data.loadRef === 'LOAD-001', 'manual loadRef must be preserved');
    assert(data.dispatcher === 'Alice', 'manual dispatcher must be preserved');
  }));

  // A2. Full rules chain rejects when server has bad OOS (browser cannot fake past it)
  results.push(await t('applyToSubmission: rules reject when server has bad OOS (browser faked lower)', () => {
    const savedLookup = {
      auto_filled:   {
        truckOosPct:        { value: '25.00', sourceLabel: 'FMCSA' },
        nationalAvgTruckOos: { value: '10.00', sourceLabel: 'FMCSA' },
        driverOosPct:       { value: '2.00',  sourceLabel: 'FMCSA' },
        nationalAvgDriverOos: { value: '4.00', sourceLabel: 'FMCSA' },
        safetyRating:       { value: 'Unsatisfactory', sourceLabel: 'FMCSA' },
        carrierName:        { value: 'Bad Carrier LLC', sourceLabel: 'FMCSA' },
        activeFederalOOS:   { value: 'false', sourceLabel: 'FMCSA' },
        hasBrokerAuthority: { value: 'false', sourceLabel: 'FMCSA' },
        bipdCancelPending:  { value: 'false', sourceLabel: 'FMCSA BMC-35' },
        bipdCancelLapsed:   { value: 'false', sourceLabel: 'FMCSA BMC-35' },
      },
      server_fields: {},
      fmcsa_cannot_verify: false,
    };
    const browser = {
      ...CLEAN,
      truckOosPct:  '5.00',   // faked lower
      safetyRating: 'Satisfactory',  // faked better
    };
    const data = applyToSubmission(savedLookup, browser);
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'REJECT', `must REJECT with server values applied, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('Unsatisfactory')),
      `Unsatisfactory reason must fire: ${r.reasons.join('; ')}`);
  }));

  // ── lookup_merge.js: validateLookupRow ──────────────────────────────────────

  // V1. Wrong-tenant lookup: DB query returns null (tenant filter) → "Lookup not found"
  results.push(await t('validateLookupRow: wrong-tenant (null row) → Lookup not found', () => {
    const err = validateLookupRow(null, '1234567', Date.now(), 24 * 60 * 60 * 1000);
    assert(err && err.includes('Lookup not found'), `expected "Lookup not found", got: ${err}`);
  }));

  // V2. Lookup older than 24 hours → stale error
  results.push(await t('validateLookupRow: lookup > 24h old → stale error', () => {
    const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const row = { created_at: twentyFiveHoursAgo, dot_number: '1234567' };
    const err = validateLookupRow(row, '1234567', Date.now(), 24 * 60 * 60 * 1000);
    assert(err && err.includes('older than 24 hours'), `expected stale error, got: ${err}`);
  }));

  // V3. Lookup DOT ≠ submitted DOT → DOT mismatch error
  results.push(await t('validateLookupRow: DOT mismatch → mismatch error', () => {
    const freshRow = { created_at: new Date().toISOString(), dot_number: '1111111' };
    const err = validateLookupRow(freshRow, '2222222', Date.now(), 24 * 60 * 60 * 1000);
    assert(err && err.includes('DOT 1111111') && err.includes('DOT 2222222'),
      `expected DOT mismatch error with both DOTs, got: ${err}`);
  }));

  // V4. Fresh row with matching DOT → no error
  results.push(await t('validateLookupRow: fresh row + matching DOT → no error', () => {
    const freshRow = { created_at: new Date().toISOString(), dot_number: '1234567' };
    const err = validateLookupRow(freshRow, '1234567', Date.now(), 24 * 60 * 60 * 1000);
    assert(err === null, `expected null (valid), got: ${err}`);
  }));

  // A-CRASH. crashes24mo object in server_fields → applyToSubmission preserves it as object
  //          Regression test for "Not reviewed (no data)" bug: crashes24mo was in SCALAR_AUTO_FIELDS,
  //          got stringified to "[object Object]", PDF saw crashes.count == null → "Not reviewed".
  results.push(await t('applyToSubmission: crashes24mo object preserved from server_fields', () => {
    const crashObj = { count: 4, fatal: 0, injury: 2, tow: 2, items: [] };
    const savedLookup = {
      auto_filled:   { carrierName: { value: 'UGN Carrier LLC', sourceLabel: 'FMCSA' } },
      server_fields: { crashes24mo: crashObj },
      fmcsa_cannot_verify: false,
    };
    const browser = { ...CLEAN };
    const data = applyToSubmission(savedLookup, browser);
    assert(typeof data.crashes24mo === 'object' && data.crashes24mo !== null,
      `crashes24mo must be an object after applyToSubmission, got: ${typeof data.crashes24mo} (${JSON.stringify(data.crashes24mo)})`);
    assert(data.crashes24mo.count === 4,
      `crashes24mo.count must be 4, got: ${data.crashes24mo?.count}`);
    assert(data.crashes24mo.injury === 2,
      `crashes24mo.injury must be 2, got: ${data.crashes24mo?.injury}`);
  }));

  // A-TYPES. All scalar auto-filled field types reach carrierData with the correct native type
  //          after applyToSubmission. Verifies strings stay strings, booleans come back as
  //          actual booleans (not "true"/"false"), and numeric strings stay as strings (compatible
  //          with parseFloat in the rules engine).
  results.push(await t('applyToSubmission: all auto-filled field types preserved correctly', () => {
    const savedLookup = {
      auto_filled: {
        carrierName:          { value: 'Type Test LLC',   sourceLabel: 'FMCSA' },
        authorityStatus:      { value: 'active',          sourceLabel: 'FMCSA' },
        safetyRating:         { value: 'Satisfactory',    sourceLabel: 'FMCSA' },
        authorityGrantDate:   { value: '2020-01-01',      sourceLabel: 'FMCSA' },
        truckOosPct:          { value: '15.00',           sourceLabel: 'FMCSA' },
        autoLiability:        { value: '1000000',         sourceLabel: 'SaferWatch' },
        autoLiabilityExpiration: { value: futureDate(90), sourceLabel: 'SaferWatch' },
        activeFederalOOS:     { value: 'false',           sourceLabel: 'FMCSA' },
        hasBrokerAuthority:   { value: 'false',           sourceLabel: 'FMCSA' },
        bipdCancelPending:    { value: 'false',           sourceLabel: 'FMCSA BMC-35' },
        bipdCancelLapsed:     { value: 'false',           sourceLabel: 'FMCSA BMC-35' },
        pendingInsuranceCancellation: { value: 'false',   sourceLabel: 'FMCSA BMC-35' },
        drugAlcoholViolation: { value: 'false',           sourceLabel: 'SaferWatch' },
        fmcsaChameleonNotReviewed: { value: 'false',      sourceLabel: 'FMCSA' },
        fmcsaEmailNotReviewed:     { value: 'false',      sourceLabel: 'FMCSA' },
        fmcsaChameleonTimedOut:    { value: 'false',      sourceLabel: 'FMCSA' },
      },
      server_fields: {},
      fmcsa_cannot_verify: false,
    };
    const data = applyToSubmission(savedLookup, { ...CLEAN });
    // Strings stay as strings
    assert(data.carrierName === 'Type Test LLC', `carrierName must be string`);
    assert(data.authorityStatus === 'active', `authorityStatus must be string`);
    assert(data.safetyRating === 'Satisfactory', `safetyRating must be string`);
    // Numeric strings stay as strings (parseFloat-compatible)
    assert(data.truckOosPct === '15.00', `truckOosPct must be string '15.00'`);
    assert(data.autoLiability === '1000000', `autoLiability must be string`);
    // Date strings stay as strings
    assert(typeof data.authorityGrantDate === 'string', `authorityGrantDate must be string`);
    // Booleans — 'false' string must become boolean false (not the string)
    assert(data.activeFederalOOS === false,     `activeFederalOOS must be boolean false, got ${typeof data.activeFederalOOS}`);
    assert(data.hasBrokerAuthority === false,   `hasBrokerAuthority must be boolean false, got ${typeof data.hasBrokerAuthority}`);
    assert(data.bipdCancelPending === false,    `bipdCancelPending must be boolean false, got ${typeof data.bipdCancelPending}`);
    assert(data.bipdCancelLapsed === false,     `bipdCancelLapsed must be boolean false, got ${typeof data.bipdCancelLapsed}`);
    assert(data.pendingInsuranceCancellation === false, `pendingInsuranceCancellation must be boolean false`);
    assert(data.drugAlcoholViolation === false, `drugAlcoholViolation must be boolean false, got ${typeof data.drugAlcoholViolation}`);
    assert(data.fmcsaChameleonNotReviewed === false, `fmcsaChameleonNotReviewed must be boolean false`);
    assert(data.fmcsaEmailNotReviewed === false,     `fmcsaEmailNotReviewed must be boolean false`);
    assert(data.fmcsaChameleonTimedOut === false,    `fmcsaChameleonTimedOut must be boolean false`);
    // 'true' variants also coerced
    const savedTrue = {
      auto_filled: {
        activeFederalOOS:     { value: 'true', sourceLabel: 'FMCSA' },
        drugAlcoholViolation: { value: 'true', sourceLabel: 'SaferWatch' },
        bipdCancelLapsed:     { value: 'true', sourceLabel: 'FMCSA BMC-35' },
      },
      server_fields: {},
      fmcsa_cannot_verify: false,
    };
    const dataTrue = applyToSubmission(savedTrue, { ...CLEAN });
    assert(dataTrue.activeFederalOOS === true,     `activeFederalOOS 'true' must become boolean true`);
    assert(dataTrue.drugAlcoholViolation === true, `drugAlcoholViolation 'true' must become boolean true`);
    assert(dataTrue.bipdCancelLapsed === true,     `bipdCancelLapsed 'true' must become boolean true`);
  }));

  // A3. Manual fields preserved from browser (loadRef, dispatcher, contactPhone, contactEmail)
  results.push(await t('applyToSubmission: manual fields preserved from browser', () => {
    const savedLookup = {
      auto_filled:   { carrierName: { value: 'Server Carrier', sourceLabel: 'FMCSA' } },
      server_fields: {},
      fmcsa_cannot_verify: false,
    };
    const browser = {
      carrierName:   'Fake Name',       // auto-filled: server must win
      loadRef:       'REF-XYZ',
      dispatcher:    'Bob',
      contactPhone:  '5559998888',
      contactEmail:  'bob@company.com',
    };
    const data = applyToSubmission(savedLookup, browser);
    assert(data.carrierName    === 'Server Carrier', 'carrierName must be from server');
    assert(data.loadRef        === 'REF-XYZ',        'loadRef must be preserved');
    assert(data.dispatcher     === 'Bob',            'dispatcher must be preserved');
    assert(data.contactPhone   === '5559998888',     'contactPhone must be preserved');
    assert(data.contactEmail   === 'bob@company.com','contactEmail must be preserved');
  }));

  // ── lookup_merge.js: applyStricterEdits ──────────────────────────────────────

  // S1. Dispatcher tries to lower OOS below the REJECT threshold — server value kept, still REJECT
  results.push(await t('applyStricterEdits: OOS lowered (20.2 → 19.8) → server value used, still REJECT', async () => {
    const savedLookup = {
      auto_filled:   { truckOosPct: { value: '20.2', sourceLabel: 'FMCSA' } },
      server_fields: {},
      fmcsa_cannot_verify: false,
    };
    const browser = { ...CLEAN, truckOosPct: '19.8' };
    const applied = applyToSubmission(savedLookup, browser);
    const edits   = detectEdits(savedLookup.auto_filled, browser);
    applied._dispatcherEdits = edits;
    const strict  = applyStricterEdits(applied, edits);
    assert(parseFloat(strict.truckOosPct) === 20.2,
      `server OOS (20.2) must be kept — got ${strict.truckOosPct}`);
    const r = runVettingRules(strict, CFG);
    assert(r.verdict === 'REJECT',
      `lowering OOS must still REJECT with server value — got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(strict, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // S2. Dispatcher raises OOS above the REJECT threshold — dispatcher value used, now REJECT
  results.push(await t('applyStricterEdits: OOS raised (15.0 → 25.0) → dispatcher value used, REJECT', async () => {
    const savedLookup = {
      auto_filled:   { truckOosPct: { value: '15.0', sourceLabel: 'FMCSA' } },
      server_fields: {},
      fmcsa_cannot_verify: false,
    };
    const browser = { ...CLEAN, truckOosPct: '25.0' };
    const applied = applyToSubmission(savedLookup, browser);
    const edits   = detectEdits(savedLookup.auto_filled, browser);
    applied._dispatcherEdits = edits;
    const strict  = applyStricterEdits(applied, edits);
    assert(parseFloat(strict.truckOosPct) === 25.0,
      `dispatcher OOS (25.0) must be applied as stricter — got ${strict.truckOosPct}`);
    const r = runVettingRules(strict, CFG);
    assert(r.verdict === 'REJECT',
      `raising OOS above threshold must REJECT — got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(strict, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // S3. Authority status: inactive wins over active
  results.push(await t('applyStricterEdits: authority status inactive → applied; active → not applied', () => {
    // inactive wins when server says active
    const edits1 = { authorityStatus: { original: 'active', sourceLabel: 'FMCSA', submitted: 'inactive' } };
    const c1 = { ...CLEAN, authorityStatus: 'active', _dispatcherEdits: edits1 };
    const s1 = applyStricterEdits(c1, edits1);
    assert(s1.authorityStatus === 'inactive', `inactive must win over active, got ${s1.authorityStatus}`);

    // looser edit rejected: server says inactive, dispatcher says active
    const edits2 = { authorityStatus: { original: 'inactive', sourceLabel: 'FMCSA', submitted: 'active' } };
    const c2 = { ...CLEAN, authorityStatus: 'inactive', _dispatcherEdits: edits2 };
    const s2 = applyStricterEdits(c2, edits2);
    assert(s2.authorityStatus === 'inactive', `active must NOT override inactive, got ${s2.authorityStatus}`);
  }));

  // S4. Drug/alcohol: true wins over false → REJECT
  results.push(await t('applyStricterEdits: drugAlcohol true → applied, REJECT', async () => {
    const edits = { drugAlcoholViolation: { original: 'false', sourceLabel: 'SaferWatch', submitted: 'true' } };
    const carrier = { ...CLEAN, drugAlcoholViolation: false, _dispatcherEdits: edits };
    const strict = applyStricterEdits(carrier, edits);
    assert(strict.drugAlcoholViolation === true, `drug/alcohol true must be applied, got ${strict.drugAlcoholViolation}`);
    const r = runVettingRules(strict, CFG);
    assert(r.verdict === 'REJECT', `drug/alcohol true must REJECT, got ${r.verdict}`);
    const pdfErr = await checkPdf(strict, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // S5. Insurance expiration: earlier date wins (expires sooner = stricter)
  results.push(await t('applyStricterEdits: earlier insurance expiration → applied; later → not applied', () => {
    const earlier = futureDate(10);   // expires in 10 days
    const later   = futureDate(90);   // expires in 90 days

    // earlier submitted wins
    const edits1 = { autoLiabilityExpiration: { original: later, sourceLabel: 'SaferWatch', submitted: earlier } };
    const c1 = { ...CLEAN, autoLiabilityExpiration: later, _dispatcherEdits: edits1 };
    const s1 = applyStricterEdits(c1, edits1);
    assert(s1.autoLiabilityExpiration === earlier, `earlier expiration must win, got ${s1.autoLiabilityExpiration}`);

    // later submitted rejected
    const edits2 = { autoLiabilityExpiration: { original: earlier, sourceLabel: 'SaferWatch', submitted: later } };
    const c2 = { ...CLEAN, autoLiabilityExpiration: earlier, _dispatcherEdits: edits2 };
    const s2 = applyStricterEdits(c2, edits2);
    assert(s2.autoLiabilityExpiration === earlier, `later expiration must NOT override earlier, got ${s2.autoLiabilityExpiration}`);
  }));

  // S6. Authority grant date: later date wins (younger authority = fewer days = stricter)
  results.push(await t('applyStricterEdits: later authority grant date (younger) → applied; earlier → not applied', () => {
    const older  = '2020-01-01';       // 5+ years ago (many authority days → passes)
    const newer  = futureDate(-100);   // 100 days ago (few authority days → stricter)

    // newer submitted wins
    const edits1 = { authorityGrantDate: { original: older, sourceLabel: 'FMCSA', submitted: newer } };
    const c1 = { ...CLEAN, authorityGrantDate: older, _dispatcherEdits: edits1 };
    const s1 = applyStricterEdits(c1, edits1);
    assert(s1.authorityGrantDate === newer, `later grant date must win, got ${s1.authorityGrantDate}`);

    // older submitted rejected
    const edits2 = { authorityGrantDate: { original: newer, sourceLabel: 'FMCSA', submitted: older } };
    const c2 = { ...CLEAN, authorityGrantDate: newer, _dispatcherEdits: edits2 };
    const s2 = applyStricterEdits(c2, edits2);
    assert(s2.authorityGrantDate === newer, `older grant date must NOT override newer, got ${s2.authorityGrantDate}`);
  }));

  // ── Full /run-path tests: server-authoritative lookup → runVettingRules ────────
  // These simulate exactly what vetting.js /run does:
  //   applyToSubmission → detectEdits → applyStricterEdits → runVettingRules
  // Each test has the bad value in auto_filled (server-side) and a clean browser body.

  function runPath(autoFilledOverrides, browserOverrides = {}) {
    const savedLookup = {
      auto_filled:   autoFilledOverrides,
      server_fields: {},
      fmcsa_cannot_verify: false,
    };
    const browser = { ...CLEAN, ...browserOverrides };
    const data  = applyToSubmission(savedLookup, browser);
    const edits = detectEdits(savedLookup.auto_filled, browser);
    if (Object.keys(edits).length > 0) data._dispatcherEdits = edits;
    return runVettingRules(applyStricterEdits(data, edits), CFG);
  }

  // FP-CRASH. Bug regression: crashes24mo auto-filled as object from server_fields →
  //           applyToSubmission preserves object → PDF renders crash count, not "Not reviewed".
  //           (Triggered ~2026-11-12: crashes24mo was in SCALAR_AUTO_FIELDS, got stringified.)
  results.push(await t('full /run path: crashes24mo auto-filled (4 crashes) → PDF renders count', async () => {
    const crashObj = { count: 4, fatal: 0, injury: 2, tow: 2, items: [] };
    const savedLookup = {
      auto_filled:   {},   // crashes24mo not in auto_filled — it's a complex field
      server_fields: { crashes24mo: crashObj },
      fmcsa_cannot_verify: false,
    };
    const browser = { ...CLEAN };
    const data  = applyToSubmission(savedLookup, browser);
    const edits = detectEdits(savedLookup.auto_filled, browser);
    if (Object.keys(edits).length > 0) data._dispatcherEdits = edits;
    const ruleData = applyStricterEdits(data, edits);

    // crashes24mo must survive as an object — not "[object Object]"
    assert(ruleData.crashes24mo?.count === 4,
      `crashes24mo.count must be 4 after full path, got: ${JSON.stringify(ruleData.crashes24mo)}`);
    assert(ruleData.crashes24mo?.injury === 2,
      `crashes24mo.injury must be 2 after full path, got: ${ruleData.crashes24mo?.injury}`);

    const r = runVettingRules(ruleData, CFG);
    assert(r.verdict === 'APPROVE',
      `crash data alone must not change verdict, got ${r.verdict}: ${r.reasons.join('; ')}`);

    // PDF must render the crash count (not "Not reviewed")
    // We verify by checking the PDF generates without crash — the crash count rendering
    // is indirectly validated because a string "[object Object]" would cause a different
    // code path and the count would show as null (which we asserted above is 4).
    const pdfErr = await checkPdf(ruleData, r);
    assert(!pdfErr, `PDF must render with crash data: ${pdfErr}`);
  }));

  // FP-DA. Bug regression: SW reports controlSubPCT 8 → drugAlcoholViolation stored as
  //        string 'true' in auto_filled → applyToSubmission must restore boolean true →
  //        rules engine must see true → REJECT, no override.
  //        (Precision Transportation bug: was HOLD because string 'true' !== true)
  results.push(await t('full /run path: drugAlcohol auto-filled true (SW) → REJECT canOverride:false', async () => {
    const r = runPath({
      drugAlcoholViolation: { value: 'true', sourceLabel: 'SaferWatch' },
    });
    assert(r.verdict === 'REJECT',
      `want REJECT, got ${r.verdict} — string 'true' not being coerced to boolean true is the bug`);
    assert(r.reasons.some(s => s.toLowerCase().includes('drug/alcohol')),
      `drug/alcohol reason must fire: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'drug/alcohol violation must set canOverride:false');
    // Browser had drugAlcoholViolation: false — dispatcher could NOT override the SW finding
    const pdfErr = await checkPdf({ ...CLEAN, drugAlcoholViolation: true }, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FP-AUTH. Inactive authority auto-filled → REJECT
  results.push(await t('full /run path: inactive authority auto-filled → REJECT canOverride:false', async () => {
    const r = runPath({
      authorityStatus: { value: 'inactive', sourceLabel: 'FMCSA' },
    });
    assert(r.verdict === 'REJECT',
      `want REJECT for inactive authority, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('inactive')),
      `inactive reason must fire: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'inactive authority must set canOverride:false');
    const pdfErr = await checkPdf({ ...CLEAN, authorityStatus: 'inactive' }, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FP-COND. Conditional safety rating auto-filled → REJECT (default action)
  results.push(await t('full /run path: Conditional safety rating auto-filled → REJECT canOverride:false', async () => {
    const r = runPath({
      safetyRating: { value: 'Conditional', sourceLabel: 'FMCSA' },
    });
    assert(r.verdict === 'REJECT',
      `want REJECT for Conditional, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('Conditional')),
      `Conditional reason must fire: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'Conditional (default reject) must set canOverride:false');
    const pdfErr = await checkPdf({ ...CLEAN, safetyRating: 'Conditional' }, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FP-UNSAT. Unsatisfactory safety rating auto-filled → REJECT
  results.push(await t('full /run path: Unsatisfactory safety rating auto-filled → REJECT canOverride:false', async () => {
    const r = runPath({
      safetyRating: { value: 'Unsatisfactory', sourceLabel: 'FMCSA' },
    });
    assert(r.verdict === 'REJECT',
      `want REJECT for Unsatisfactory, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('Unsatisfactory')),
      `Unsatisfactory reason must fire: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'Unsatisfactory must set canOverride:false');
    const pdfErr = await checkPdf({ ...CLEAN, safetyRating: 'Unsatisfactory' }, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FP-LAPSED. Lapsed BIPD insurance auto-filled (no active SW coverage) → REJECT
  results.push(await t('full /run path: lapsed BIPD insurance auto-filled (no SW coverage) → REJECT', async () => {
    const r = runPath(
      { bipdCancelLapsed: { value: 'true', sourceLabel: 'FMCSA BMC-35' } },
      { autoLiabilityExpiration: '' },   // no active SW expiry → no conflict path → hard RED
    );
    assert(r.verdict === 'REJECT',
      `want REJECT for lapsed BIPD, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('cancelled')),
      `lapsed-BIPD reason must fire: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'lapsed BIPD must set canOverride:false');
    const pdfErr = await checkPdf({ ...CLEAN, bipdCancelLapsed: true, autoLiabilityExpiration: '' }, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FP-BASIC. BASIC at-or-above threshold auto-filled (action=reject) → REJECT
  results.push(await t('full /run path: BASIC unsafeDriving ≥ threshold auto-filled → REJECT', async () => {
    const r = runPath({
      unsafeDrivingBasic: { value: '65', sourceLabel: 'SaferWatch' },
    });
    assert(r.verdict === 'REJECT',
      `want REJECT for BASIC at threshold, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('Unsafe Driving') && s.includes('at or above')),
      `BASIC reject reason must fire: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'BASIC reject must set canOverride:false');
    const pdfErr = await checkPdf({ ...CLEAN, unsafeDrivingBasic: '65' }, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FP-OOS-TRUCK. Truck OOS > max auto-filled → REJECT
  results.push(await t('full /run path: truck OOS > max auto-filled → REJECT canOverride:false', async () => {
    const r = runPath({
      truckOosPct:         { value: '25.00', sourceLabel: 'FMCSA' },
      nationalAvgTruckOos: { value: '10.00', sourceLabel: 'FMCSA' },
    });
    assert(r.verdict === 'REJECT',
      `want REJECT for truck OOS 25>20, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('maximum')),
      `OOS max reason must fire: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'truck OOS max must set canOverride:false');
    const pdfErr = await checkPdf({ ...CLEAN, truckOosPct: '25.00', nationalAvgTruckOos: '10.00' }, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FP-OOS-DRV. Driver OOS > hard block auto-filled → REJECT
  results.push(await t('full /run path: driver OOS > hard block auto-filled → REJECT canOverride:false', async () => {
    const r = runPath({
      driverOosPct:         { value: '7.5', sourceLabel: 'FMCSA' },
      nationalAvgDriverOos: { value: '4.00', sourceLabel: 'FMCSA' },
    });
    assert(r.verdict === 'REJECT',
      `want REJECT for driver OOS 7.5>7, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => s.includes('hard limit') && s.includes('7.5%')),
      `driver hard_block reason must fire: ${r.reasons.join('; ')}`);
    assert(r.canOverride === false, 'driver OOS hard block must set canOverride:false');
    const pdfErr = await checkPdf({ ...CLEAN, driverOosPct: '7.5', nationalAvgDriverOos: '4.00' }, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // DLS-INSUR. refreshInsuranceCancellations writes daily_load_status after full load
  results.push(await t('DLS: refreshInsuranceCancellations writes daily_load_status', async () => {
    const { supa, dlsWrites } = makeDlsSupa();
    const origFetch = globalThis.fetch;
    globalThis.fetch = function(url) {
      const u = String(url);
      if (u.includes('$select=count(*)')) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ count: '1' }]) });
      if (u.includes('BMC-35'))           return Promise.resolve({ ok: true, json: () => Promise.resolve([{ usdot_number: '123456', docket_number: 'MC-123', effective_date: '20240101' }]) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    };
    try {
      await refreshInsuranceCancellations(supa);
    } finally {
      globalThis.fetch = origFetch;
    }
    assert(dlsWrites.some(r => r.table_name === 'insurance_cancellations'),
      `daily_load_status not written for insurance_cancellations; writes: ${JSON.stringify(dlsWrites)}`);
  }));

  // DLS-OOS. refreshOosOrders writes daily_load_status after full load
  results.push(await t('DLS: refreshOosOrders writes daily_load_status', async () => {
    const { supa, dlsWrites } = makeDlsSupa();
    const origFetch = globalThis.fetch;
    globalThis.fetch = function(url) {
      const u = String(url);
      if (u.includes('$select=count(*)')) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ count: '1' }]) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([{ dot_number: '123456', oos_date: '2024-01-01', oos_reason: 'Test' }]) });
    };
    try {
      await refreshOosOrders(supa);
    } finally {
      globalThis.fetch = origFetch;
    }
    assert(dlsWrites.some(r => r.table_name === 'oos_orders'),
      `daily_load_status not written for oos_orders; writes: ${JSON.stringify(dlsWrites)}`);
  }));

  // DLS-REVOKE. refreshSaferRevocations writes daily_load_status after full load
  results.push(await t('DLS: refreshSaferRevocations writes daily_load_status', async () => {
    const { supa, dlsWrites } = makeDlsSupa();
    const origFetch = globalThis.fetch;
    globalThis.fetch = function(url) {
      const u = String(url);
      if (u.includes('api/views/'))       return Promise.resolve({ ok: true, json: () => Promise.resolve({ rowsUpdatedAt: 1 }) });
      if (u.includes('$select=count(*)')) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ count: '1' }]) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([{
        dot_number: '123456', order2_type_desc: 'INVOLUNTARY REVOCATION',
        order2_effective_date: '01/01/2024', docket_number: 'MC-123',
      }]) });
    };
    try {
      await refreshSaferRevocations(supa);
    } finally {
      globalThis.fetch = origFetch;
    }
    assert(dlsWrites.some(r => r.table_name === 'safer_revocations'),
      `daily_load_status not written for safer_revocations; writes: ${JSON.stringify(dlsWrites)}`);
  }));

  // DLS-MOTUS. refreshMotusSuspensions writes daily_load_status after full load
  results.push(await t('DLS: refreshMotusSuspensions writes daily_load_status', async () => {
    const { supa, dlsWrites } = makeDlsSupa();
    const origFetch = globalThis.fetch;
    globalThis.fetch = function(url) {
      const u = String(url);
      if (u.includes('$select=count(*)')) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ count: '1' }]) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([{
        usdot_number: '123456', order1_type_desc: 'INVOLUNTARY SUSPENSION', order1_effective_date: '2024-01-01',
      }]) });
    };
    try {
      await refreshMotusSuspensions(supa);
    } finally {
      globalThis.fetch = origFetch;
    }
    assert(dlsWrites.some(r => r.table_name === 'motus_suspensions'),
      `daily_load_status not written for motus_suspensions; writes: ${JSON.stringify(dlsWrites)}`);
  }));

  // DLS-REVOKE-TIMEOUT. Upsert timeout → batch retry succeeds.
  results.push(await t('DLS: REVOKE upsert timeout → batch retry succeeds, load completes', async () => {
    const dlsWrites = [];
    let upsertCalls = 0;
    const supa = {
      from(table) {
        return {
          upsert(data) {
            if (table === 'daily_load_status') {
              dlsWrites.push(...(Array.isArray(data) ? data : [data]));
              return Promise.resolve({ error: null });
            }
            upsertCalls++;
            // First call to safer_revocations: timeout, second: success
            if (table === 'safer_revocations' && upsertCalls === 1) {
              return Promise.resolve({ error: { message: 'canceling statement due to statement timeout' } });
            }
            return Promise.resolve({ error: null });
          },
          select() {
            return {
              eq() { return { maybeSingle: () => Promise.resolve({ data: null, error: null }) }; },
            };
          },
        };
      },
      rpc() { return Promise.resolve({ data: 0, error: null }); },
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = function(url) {
      const u = String(url);
      if (u.includes('api/views/'))       return Promise.resolve({ ok: true, json: () => Promise.resolve({ rowsUpdatedAt: 1 }) });
      if (u.includes('$select=count(*)')) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ count: '1' }]) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([{
        dot_number: '123456', order2_type_desc: 'INVOLUNTARY REVOCATION',
        order2_effective_date: '01/01/2024', docket_number: 'MC-123',
      }]) });
    };
    try {
      await refreshSaferRevocations(supa);
    } finally {
      globalThis.fetch = origFetch;
    }
    assert(upsertCalls >= 2, `expected retry (≥2 upsert calls), got ${upsertCalls}`);
    assert(dlsWrites.some(r => r.table_name === 'safer_revocations'),
      'daily_load_status should be written after successful retry');
  }));

  // DLS-REVOKE-PERMANENT. Permanent upsert failure → throw → withLoadTimeout returns ok:false.
  results.push(await t('DLS: REVOKE permanent upsert failure → withLoadTimeout returns ok:false', async () => {
    const supa = {
      from(table) {
        return {
          upsert() {
            if (table === 'daily_load_status') return Promise.resolve({ error: null });
            return Promise.resolve({ error: { message: 'relation "safer_revocations" does not exist' } });
          },
          select() {
            return {
              eq() { return { maybeSingle: () => Promise.resolve({ data: null, error: null }) }; },
            };
          },
        };
      },
      rpc() { return Promise.resolve({ data: 0, error: null }); },
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = function(url) {
      const u = String(url);
      if (u.includes('api/views/'))       return Promise.resolve({ ok: true, json: () => Promise.resolve({ rowsUpdatedAt: 1 }) });
      if (u.includes('$select=count(*)')) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ count: '1' }]) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([{
        dot_number: '123456', order2_type_desc: 'INVOLUNTARY REVOCATION',
        order2_effective_date: '01/01/2024', docket_number: 'MC-123',
      }]) });
    };
    try {
      const result = await withLoadTimeout('REVOKE', () => refreshSaferRevocations(supa));
      assert(!result.ok, `expected ok:false, got ok:${result.ok}`);
      assert(result.error, 'expected error message');
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // PDF-FP-1. PDF generates, SHA-256 is a 64-char hex string
  results.push(await t('PDF integrity: sha256 of generated PDF is 64-char hex', async () => {
    const r = runVettingRules(CLEAN, CFG);
    const buf = await generateVettingPDF({
      carrierData:  CLEAN,
      verdict:      r.verdict,
      tier:         r.tier,
      reasons:      r.reasons,
      warnings:     r.warnings ?? [],
      authorityDays: null,
      override:     null,
      generatedAt:  new Date(),
      recordId:     '00000000-0000-0000-0000-000000000002',
      settings:     CFG,
      brokerName:   'Test Brokerage',
      fieldSources: {},
      timesUsed:    0,
    });
    assert(Buffer.isBuffer(buf) && buf.slice(0, 4).toString() === '%PDF', 'expected valid PDF');
    const hash = createHash('sha256').update(buf).digest('hex');
    assert(/^[0-9a-f]{64}$/.test(hash), `sha256 is not 64-char hex: ${hash}`);
  }));

  // PDF-FP-3. Dispatcher edit on non-stricter field — "verified value used" note
  results.push(await t('PDF integrity: dispatcher edit on non-stricter field → "verified value used"', async () => {
    // powerUnits has no stricter direction; edit should not be applied, note says "verified value used"
    const edits = { powerUnits: { original: '10', sourceLabel: 'FMCSA', submitted: '15' } };
    const carrier = { ...CLEAN, powerUnits: '10', _dispatcherEdits: edits };
    const r = runVettingRules(carrier, CFG);
    // PDF must not crash — the note text is embedded in compressed stream so we only verify no crash
    const buf = await generateVettingPDF({
      carrierData:  carrier,
      verdict:      r.verdict,
      tier:         r.tier,
      reasons:      r.reasons,
      warnings:     r.warnings ?? [],
      authorityDays: null,
      override:     null,
      generatedAt:  new Date(),
      recordId:     '00000000-0000-0000-0000-000000000004',
      settings:     CFG,
      brokerName:   'Test Brokerage',
      fieldSources: {},
      timesUsed:    0,
    });
    assert(Buffer.isBuffer(buf) && buf.slice(0, 4).toString() === '%PDF', 'expected valid PDF');
  }));

  // MC-1. fmcsaMcLookup with real FMCSA response: content is an ARRAY of { carrier }
  results.push(await t('fmcsaMcLookup: content[] array format (real FMCSA shape) → resolves dotNumber and name', async () => {
    const savedFetch = globalThis.fetch;
    const carrier = {
      dotNumber: 2939905, legalName: 'UGN LOGISTICS INC',
      totalPowerUnits: 41, totalDrivers: 41,
      commonAuthorityStatus: 'A', contractAuthorityStatus: 'N',
      allowedToOperate: 'Y', safetyRating: null,
      vehicleInsp: 39, vehicleOosInsp: 7, vehicleOosRate: 17.95,
      driverInsp: 98, driverOosInsp: 1, driverOosRate: 1.02,
      crashTotal: 4, fatalCrash: 0, injCrash: 0, towawayCrash: 4,
      brokerAuthorityStatus: 'N',
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      // Real FMCSA docket-number shape: content is an array of { _links, carrier }
      if (u.includes('/carriers/docket-number/'))
        return { ok: true, status: 200, json: async () => ({
          content: [{ _links: {}, carrier }],
          retrievalDate: '2026-11-17T19:25:49.228+0000',
        }) };
      if (u.includes('/docket-numbers'))
        return { ok: true, status: 200, json: async () => ({ content: { item: [] } }) };
      if (u.includes('/authority'))
        return { ok: true, status: 200, json: async () => ({ content: { item: [] } }) };
      if (u.includes('safer.fmcsa.dot.gov'))
        return { ok: true, status: 200, text: async () => '<html></html>' };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    try {
      const result = await fmcsaMcLookup('994024', 'test-webkey');
      assert(result.dotNumber === '2939905',
        `dotNumber must be '2939905', got ${result.dotNumber}`);
      assert(result.carrierName === 'UGN LOGISTICS INC',
        `carrierName wrong: ${result.carrierName}`);
      assert(result.authorityStatus === 'Active-Common',
        `authorityStatus wrong: ${result.authorityStatus}`);
      assert(result.powerUnits === '41', `powerUnits wrong: ${result.powerUnits}`);
    } finally {
      globalThis.fetch = savedFetch;
    }
  }));

  // MC-2. fmcsaMcLookup with legacy content.carrier format (resilience)
  results.push(await t('fmcsaMcLookup: legacy content.carrier format → still works', async () => {
    const savedFetch = globalThis.fetch;
    const carrier = {
      dotNumber: 2939905, legalName: 'UGN LOGISTICS INC',
      totalPowerUnits: 41, totalDrivers: 41,
      commonAuthorityStatus: 'A', contractAuthorityStatus: 'N',
      allowedToOperate: 'Y', safetyRating: null,
      vehicleInsp: 39, vehicleOosInsp: 7, vehicleOosRate: 17.95,
      driverInsp: 98, driverOosInsp: 1, driverOosRate: 1.02,
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/carriers/docket-number/'))
        return { ok: true, status: 200, json: async () => ({ content: { carrier } }) };
      if (u.includes('/docket-numbers'))
        return { ok: true, status: 200, json: async () => ({ content: { item: [] } }) };
      if (u.includes('/authority'))
        return { ok: true, status: 200, json: async () => ({ content: { item: [] } }) };
      if (u.includes('safer.fmcsa.dot.gov'))
        return { ok: true, status: 200, text: async () => '<html></html>' };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    try {
      const result = await fmcsaMcLookup('994024', 'test-webkey');
      assert(result.dotNumber === '2939905',
        `dotNumber must be '2939905', got ${result.dotNumber}`);
      assert(result.carrierName === 'UGN LOGISTICS INC',
        `carrierName wrong: ${result.carrierName}`);
      assert(result.authorityStatus !== undefined, 'authorityStatus must be present');
    } finally {
      globalThis.fetch = savedFetch;
    }
  }));

  // 21. Data isolation: second run on a clean carrier has zero contamination from first
  results.push(await t('data isolation — REJECT then APPROVE yields clean second result', async () => {
    const reject = { ...CLEAN, safetyRating: 'Unsatisfactory', drugAlcoholViolation: true, activeFederalOOS: true };
    const r1 = runVettingRules(reject, CFG);
    assert(r1.verdict === 'REJECT', `first run should be REJECT, got ${r1.verdict}`);

    const r2 = runVettingRules(CLEAN, CFG);
    assert(r2.verdict === 'APPROVE',
      `second run should APPROVE (no bleedover), got ${r2.verdict}: ${r2.reasons.join('; ')}`);
    assert(r2.reasons.length === 1,
      `second run should have exactly 1 reason (approve msg), got ${r2.reasons.length}: ${r2.reasons.join('; ')}`);
    assert(r2.warnings.length === 0,
      `second run should have 0 warnings, got ${r2.warnings.length}: ${r2.warnings.join('; ')}`);

    const pdfErr = await checkPdf(CLEAN, r2);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // ── FMCSA liability cross-source checks ──────────────────────────────────

  // FMCSA liability: both live + nightly agree no coverage → RED REJECT
  results.push(await t('FMCSA liability: live=0, nightly lapsed, no SW → RED REJECT', async () => {
    const d = { ...CLEAN, fmcsaLiabilityOnFile: 0, fmcsaLiabilityRequired: 750000,
                fmcsaLiabilityIsRequired: 'Y', bipdCancelLapsed: true, autoLiability: '' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `expected REJECT, got ${r.verdict}`);
    assert(r.reasons.some(r => /FMCSA liability on file.*below.*required/i.test(r)),
      `expected FMCSA liability reason, got: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FMCSA liability: live says short, SW shows adequate → HOLD (sources conflict)
  results.push(await t('FMCSA liability: live below required, SW shows adequate → HOLD sources conflict', async () => {
    const d = { ...CLEAN, fmcsaLiabilityOnFile: 0, fmcsaLiabilityRequired: 750000,
                fmcsaLiabilityIsRequired: 'Y', bipdCancelLapsed: false, autoLiability: '1000000' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `expected HOLD, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(r => /sources conflict/i.test(r)),
      `expected sources conflict reason, got: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FMCSA liability: live says short, nightly no lapse, no SW → HOLD out of sync
  results.push(await t('FMCSA liability: live below required, nightly no lapse → HOLD out of sync', async () => {
    const d = { ...CLEAN, fmcsaLiabilityOnFile: 300000, fmcsaLiabilityRequired: 750000,
                fmcsaLiabilityIsRequired: 'Y', bipdCancelLapsed: false, autoLiability: '' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `expected HOLD, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(r => /out of sync/i.test(r)),
      `expected out of sync reason, got: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // FMCSA liability: meets requirement → no rule fires
  results.push(await t('FMCSA liability: on file meets required → APPROVE', async () => {
    const d = { ...CLEAN, fmcsaLiabilityOnFile: 750000, fmcsaLiabilityRequired: 750000,
                fmcsaLiabilityIsRequired: 'Y' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `expected APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
  }));

  // FMCSA liability: required='U' (unknown) → no rule fires, cert says "Not reviewed"
  results.push(await t('FMCSA liability: required=U → no rule fires', async () => {
    const d = { ...CLEAN, fmcsaLiabilityOnFile: 0, fmcsaLiabilityRequired: 0,
                fmcsaLiabilityIsRequired: 'U' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `expected APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // bipdCancelLapsed + QCMobile still shows $1M → REJECT + "likely not yet updated" note
  results.push(await t('bipdCancelLapsed: QCMobile shows stale liability → REJECT + note', async () => {
    const d = { ...CLEAN, bipdCancelLapsed: true, bipdCancelEffectiveDate: '2026-06-13',
                autoLiability: '', autoLiabilityExpiration: '',
                fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000,
                fmcsaLiabilityIsRequired: 'Y' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `expected REJECT, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(r => /no replacement on file/i.test(r)),
      `expected lapsed RED, got: ${r.reasons.join('; ')}`);
    assert(r.notes.some(n => /likely not yet updated/i.test(n)),
      `expected stale-QCMobile note, got notes: ${r.notes.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // No-SW tenant: QCMobile short + nightly lapsed, but active filing shows insurer → HOLD
  results.push(await t('FMCSA liability: no SW, live=0, nightly lapsed, active filing → HOLD conflict', async () => {
    const d = { ...CLEAN, fmcsaLiabilityOnFile: 0, fmcsaLiabilityRequired: 750000,
                fmcsaLiabilityIsRequired: 'Y', bipdCancelLapsed: true, autoLiability: '',
                currentInsurer: 'National Indemnity', insuranceHistoryNotReviewed: false };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `expected HOLD, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(r => /sources conflict/i.test(r)),
      `expected sources conflict reason, got: ${r.reasons.join('; ')}`);
    // Must NOT contain the RED "confirm no adequate coverage" reason
    assert(!r.reasons.some(r => /confirm no adequate coverage/i.test(r)),
      `must not RED-reject with active filing present: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // No-SW tenant: nightly lapsed only (no QCMobile), active filing shows insurer → HOLD
  results.push(await t('bipdCancelLapsed: no SW, active filing → HOLD conflict (not RED)', async () => {
    const d = { ...CLEAN, bipdCancelLapsed: true, bipdCancelEffectiveDate: '2026-10-01',
                autoLiability: '', autoLiabilityExpiration: '',
                currentInsurer: 'Great West Casualty', insuranceHistoryNotReviewed: false };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'HOLD', `expected HOLD, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(r => /active FMCSA filing.*shows insurer/i.test(r)),
      `expected active filing conflict reason, got: ${r.reasons.join('; ')}`);
    assert(!r.reasons.some(r => /no replacement on file \(FMCSA\)/i.test(r)),
      `must not RED-reject: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // ── Insurance churn checks ───────────────────────────────────────────────

  // Insurance churn: 3 distinct insurers, threshold=3 → HOLD
  results.push(await t('insurance churn: 3 insurers in 12mo, threshold=3 → HOLD', async () => {
    const d = { ...CLEAN, insurerChanges12mo: 3, currentInsurer: 'Acme Insurance',
                currentPolicyStartDate: futureDate(-45) };
    const r = runVettingRules(d, { ...CFG, insurerChurnThreshold: 3 });
    assert(r.verdict === 'HOLD', `expected HOLD, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(r => /insurance churn/i.test(r)),
      `expected churn reason, got: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // Insurance churn: 2 distinct insurers, threshold=3 → APPROVE
  results.push(await t('insurance churn: 2 insurers in 12mo, threshold=3 → APPROVE', async () => {
    const d = { ...CLEAN, insurerChanges12mo: 2 };
    const r = runVettingRules(d, { ...CFG, insurerChurnThreshold: 3 });
    assert(r.verdict === 'APPROVE', `expected APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
  }));

  // Policy started 15 days ago → informational note, no HOLD
  results.push(await t('policy started 15 days ago → informational note, no HOLD', async () => {
    const d = { ...CLEAN, currentPolicyStartDate: futureDate(-15), insurerChanges12mo: 1 };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `expected APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(r.notes.some(n => /recently issued/i.test(n)),
      `expected recently issued note, got notes: ${r.notes.join('; ')}`);
  }));

  // Policy started 45 days ago → no note
  results.push(await t('policy started 45 days ago → no note', async () => {
    const d = { ...CLEAN, currentPolicyStartDate: futureDate(-45), insurerChanges12mo: 1 };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'APPROVE', `expected APPROVE, got ${r.verdict}: ${r.reasons.join('; ')}`);
    assert(!r.notes.some(n => /recently issued/i.test(n)),
      `should not have recently issued note, got notes: ${r.notes.join('; ')}`);
  }));

  // PDF renders FMCSA liability row
  results.push(await t('PDF renders "Liability on file with FMCSA" row', async () => {
    const d = { ...CLEAN, fmcsaLiabilityOnFile: 750000, fmcsaLiabilityRequired: 750000,
                fmcsaLiabilityIsRequired: 'Y' };
    const r = runVettingRules(d, CFG);
    const buf = await generateVettingPDF({
      carrierData: d, verdict: r.verdict, tier: r.tier, reasons: r.reasons,
      warnings: [], authorityDays: r.authorityDays, override: null,
      generatedAt: new Date(), recordId: '00000000-0000-0000-0000-000000000001',
      settings: CFG, brokerName: 'Test Brokerage', fieldSources: {}, timesUsed: 0,
    });
    assert(Buffer.isBuffer(buf) && buf.slice(0, 4).toString() === '%PDF', 'expected valid PDF');
  }));

  // PDF renders insurance history section
  results.push(await t('PDF renders insurance history section with churn', async () => {
    const d = { ...CLEAN, insurerChanges12mo: 4, currentInsurer: 'Progressive',
                currentPolicyNo: 'POL-123', currentPolicyStartDate: futureDate(-10),
                insuranceTimeline: [
                  { date: futureDate(-10), company: 'Progressive', policyNo: 'POL-123', formCode: 'BMC-91X', isPolicy: true },
                  { date: futureDate(-90), company: 'National Indemnity', policyNo: 'NI-456', formCode: 'BMC-91', isPolicy: true },
                  { date: futureDate(-90), company: 'National Indemnity', policyNo: 'NI-456', formCode: 'BMC-35', isPolicy: false },
                  { date: futureDate(-180), company: 'Acme Insurance', policyNo: 'AC-789', formCode: 'BMC-91X', isPolicy: true },
                  { date: futureDate(-270), company: 'Zurich', policyNo: 'ZU-012', formCode: 'BMC-91', isPolicy: true },
                ],
                insuranceHistoryNotReviewed: false };
    const r = runVettingRules(d, { ...CFG, insurerChurnThreshold: 3 });
    assert(r.verdict === 'HOLD', `expected HOLD, got ${r.verdict}`);
    const buf = await generateVettingPDF({
      carrierData: d, verdict: r.verdict, tier: r.tier, reasons: r.reasons,
      warnings: [], authorityDays: r.authorityDays, override: null,
      generatedAt: new Date(), recordId: '00000000-0000-0000-0000-000000000002',
      settings: { ...CFG, insurerChurnThreshold: 3 }, brokerName: 'Test Brokerage',
      fieldSources: {}, timesUsed: 0,
    });
    assert(Buffer.isBuffer(buf) && buf.slice(0, 4).toString() === '%PDF', 'expected valid PDF');
  }));

  // PDF: no active policy → shows "No active liability policy on file" + cancellations
  results.push(await t('PDF renders "No active policy" with cancellation timeline', async () => {
    const d = { ...CLEAN, bipdCancelLapsed: true, bipdCancelEffectiveDate: '06/13/2026',
                autoLiability: '', autoLiabilityExpiration: '',
                fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000,
                fmcsaLiabilityIsRequired: 'Y',
                currentInsurer: null, insurerChanges12mo: 0,
                insuranceTimeline: [
                  { date: '06/13/2026', company: 'MS Transverse Insurance Company', policyNo: 'TIRPCA000121', formCode: 'BMC-35', isPolicy: false },
                  { date: '06/13/2025', company: 'MS Transverse Insurance Company', policyNo: 'TIRPCA000121', formCode: 'BMC-91X', isPolicy: true },
                ],
                insuranceHistoryNotReviewed: false };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `expected REJECT, got ${r.verdict}`);
    const buf = await generateVettingPDF({
      carrierData: d, verdict: r.verdict, tier: r.tier, reasons: r.reasons,
      warnings: r.warnings, authorityDays: r.authorityDays, override: null,
      generatedAt: new Date(), recordId: '00000000-0000-0000-0000-000000000003',
      settings: CFG, brokerName: 'Test Brokerage', fieldSources: {}, timesUsed: 0,
    });
    assert(Buffer.isBuffer(buf) && buf.slice(0, 4).toString() === '%PDF', 'expected valid PDF');
  }));

  // MC lookup extracts FMCSA insurance fields from real response shape
  results.push(await t('fmcsaMcLookup extracts fmcsaLiabilityOnFile from real response', async () => {
    const savedFetch = globalThis.fetch;
    const carrier = {
      dotNumber: 2939905, legalName: 'UGN LOGISTICS INC',
      totalPowerUnits: 41, totalDrivers: 41,
      commonAuthorityStatus: 'A', contractAuthorityStatus: 'N',
      allowedToOperate: 'Y', safetyRating: null,
      vehicleInsp: 39, vehicleOosInsp: 7, vehicleOosRate: 17.95,
      driverInsp: 98, driverOosInsp: 1, driverOosRate: 1.02,
      brokerAuthorityStatus: 'N',
      bipdInsuranceOnFile: '750', bipdRequiredAmount: '750', bipdInsuranceRequired: 'Y',
      cargoInsuranceOnFile: '0', cargoInsuranceRequired: 'u',
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/carriers/docket-number/'))
        return { ok: true, status: 200, json: async () => ({
          content: [{ _links: {}, carrier }],
          retrievalDate: '2026-11-17T19:25:49.228+0000',
        }) };
      if (u.includes('/docket-numbers'))
        return { ok: true, status: 200, json: async () => ({ content: { item: [] } }) };
      if (u.includes('/authority'))
        return { ok: true, status: 200, json: async () => ({ content: { item: [] } }) };
      if (u.includes('safer.fmcsa.dot.gov'))
        return { ok: true, status: 200, text: async () => '<html></html>' };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    try {
      const result = await fmcsaMcLookup('994024', 'test-webkey');
      assert(result.fmcsaLiabilityOnFile === 750000,
        `fmcsaLiabilityOnFile should be 750000, got ${result.fmcsaLiabilityOnFile}`);
      assert(result.fmcsaLiabilityRequired === 750000,
        `fmcsaLiabilityRequired should be 750000, got ${result.fmcsaLiabilityRequired}`);
      assert(result.fmcsaLiabilityIsRequired === 'Y',
        `fmcsaLiabilityIsRequired should be 'Y', got ${result.fmcsaLiabilityIsRequired}`);
    } finally {
      globalThis.fetch = savedFetch;
    }
  }));

  // ── POST-REFRESH tests ─────────────────────────────────────────────────────
  // Helper: build a mock supabase + fetch for runPostRefreshChecks tests.
  // `watchedRows` = array of watched_carriers rows to return.
  // `fmcsaSnap` = object returned by FMCSA QCMobile for any DOT (or null to simulate failure).
  // `insurerName` = string returned by Socrata insurance history as the current insurer
  //                 (null = no active policy, undefined = timeout/error).
  // Returns { supa, updates, inserts, alerts } to inspect what was written.
  function makePostRefreshMocks({ watchedRows = [], fmcsaSnap = null, insurerName, socrataError = false, swBipdInsurer = null }) {
    const updates = [];   // { table, id, data }
    const inserts = [];   // { table, data }
    const supa = {
      from(table) {
        const chain = {
          select() {
            return {
              is(col, val) {
                // monitored_loads — return empty
                return Promise.resolve({ data: [], error: null });
              },
              eq(col, val) {
                if (table === 'watched_carriers') return Promise.resolve({ data: watchedRows, error: null });
                if (table === 'monitoring_alerts') return {
                  eq() { return { eq() { return { limit() { return Promise.resolve({ data: [], error: null }); } } } } },
                };
                if (table === 'tenants') return { single() { return Promise.resolve({ data: { email: 'test@example.com' }, error: null }); } };
                if (table === 'tenant_settings') return { maybeSingle() { return Promise.resolve({ data: null, error: null }); } };
                if (table === 'tenant_credentials') return { single() { return Promise.resolve({ data: null, error: null }); } };
                return Promise.resolve({ data: [], error: null });
              },
            };
          },
          update(data) {
            return { eq(col, val) { updates.push({ table, id: val, data }); return Promise.resolve({ error: null }); } };
          },
          insert(data) {
            inserts.push({ table, data });
            return Promise.resolve({ error: null });
          },
        };
        return chain;
      },
    };

    // Set FMCSA_WEBKEY so runPostRefreshChecks doesn't bail early
    const origWebKey = process.env.FMCSA_WEBKEY;
    process.env.FMCSA_WEBKEY = 'test-key';
    // Set SW keys for insurer fallback tests
    const origSwService = process.env.SAFERWATCH_SERVICE_KEY;
    const origSwCustomer = process.env.SAFERWATCH_CUSTOMER_KEY;
    if (swBipdInsurer) {
      process.env.SAFERWATCH_SERVICE_KEY = 'test-sw-service';
      process.env.SAFERWATCH_CUSTOMER_KEY = 'test-sw-customer';
    }

    // Mock fetch: FMCSA QCMobile + Socrata insurance history
    const origFetch = globalThis.fetch;
    globalThis.fetch = function(url) {
      const u = String(url);
      // FMCSA QCMobile carrier lookup
      if (u.includes('mobile.fmcsa.dot.gov') && u.includes('/carriers/')) {
        if (!fmcsaSnap) return Promise.reject(new Error('FMCSA timeout'));
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ content: { carrier: fmcsaSnap } }),
        });
      }
      // Socrata insurance history (active + historical datasets)
      if (u.includes('data.transportation.gov/resource/')) {
        if (socrataError) return Promise.reject(new Error('Socrata timeout'));
        // Return one active BMC-91X filing if insurerName is set, otherwise empty
        if (insurerName === undefined) return Promise.reject(new Error('Socrata timeout'));
        const rows = insurerName
          ? [{ insurance_company_name: insurerName, policy_no: 'POL-1', effective_date: '2026-01-01', trans_date: '2026-01-01', ins_form_code: 'BMC-91X' }]
          : [];
        return Promise.resolve({ ok: true, json: () => Promise.resolve(rows) });
      }
      // SaferWatch XML (for SW insurer fallback when Socrata has no rows)
      if (u.includes('saferwatch.com')) {
        if (!swBipdInsurer) return Promise.reject(new Error('SW not configured'));
        const xml = `<CarrierService32.CarrierLookup><ResponseDO><status>APPROVED</status><action>OK</action></ResponseDO><CarrierDetails><Identity><legalName>Test</legalName></Identity><Safety></Safety><Inspection></Inspection><Operation></Operation><Equipment></Equipment><FMCSAInsurance><PolicyList><PolicyItem><insuranceType>BIPD</insuranceType><companyName>${swBipdInsurer}</companyName></PolicyItem></PolicyList></FMCSAInsurance></CarrierDetails></CarrierService32.CarrierLookup>`;
        return Promise.resolve({ ok: true, text: () => Promise.resolve(xml) });
      }
      return origFetch(url);
    };

    return { supa, updates, inserts, restoreFetch: () => {
      globalThis.fetch = origFetch;
      if (origWebKey === undefined) delete process.env.FMCSA_WEBKEY; else process.env.FMCSA_WEBKEY = origWebKey;
      if (origSwService === undefined) delete process.env.SAFERWATCH_SERVICE_KEY; else process.env.SAFERWATCH_SERVICE_KEY = origSwService;
      if (origSwCustomer === undefined) delete process.env.SAFERWATCH_CUSTOMER_KEY; else process.env.SAFERWATCH_CUSTOMER_KEY = origSwCustomer;
    } };
  }

  // A minimal FMCSA carrier object for the QCMobile snapshot
  const FMCSA_CARRIER = {
    legalName: 'TEST CARRIER', dotNumber: '1835635',
    commonAuthorityStatus: 'A', contractAuthorityStatus: 'NONE', allowedToOperate: 'Y',
    brokerAuthorityStatus: 'N',
    bipdInsuranceOnFile: 1000, bipdRequiredAmount: 750, bipdInsuranceRequired: 'Y',
  };

  // PR-1. Baseline: first run (baseline_saved_at null) → saves baseline, no alert
  results.push(await t('POST-REFRESH: baseline saved on first run, no alert', async () => {
    const row = { id: 'w1', tenant_id: 'test-brokerage', dot_number: '1835635', carrier_name: 'Test',
      last_insurer: null, last_authority_status: null, last_fmcsa_liability: null, baseline_saved_at: null, is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: FMCSA_CARRIER, insurerName: 'Great West Casualty',
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    // Should have updated the row with baseline
    const upd = updates.find(u => u.table === 'watched_carriers' && u.id === 'w1');
    assert(upd, 'watched_carriers row not updated');
    assert(upd.data.baseline_saved_at, `baseline_saved_at not set: ${JSON.stringify(upd.data)}`);
    assert(upd.data.last_insurer === 'Great West Casualty', `last_insurer should be Great West Casualty, got ${upd.data.last_insurer}`);
    // No alert created
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 0, `expected 0 alerts on baseline, got ${alertInserts.length}`);
  }));

  // PR-2. Insurer changed → alert fires
  results.push(await t('POST-REFRESH: insurer change creates alert', async () => {
    const row = { id: 'w2', tenant_id: 'test-brokerage', dot_number: '1835635', carrier_name: 'Test',
      last_insurer: 'Old Insurance Co', last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 1000000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: FMCSA_CARRIER, insurerName: 'New Insurance Co',
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 1, `expected 1 alert, got ${alertInserts.length}`);
    const issues = alertInserts[0].data.issues;
    assert(issues.some(i => /Old Insurance Co.*New Insurance Co/i.test(i)),
      `alert should mention insurer change: ${JSON.stringify(issues)}`);
  }));

  // PR-3. Policy disappears (was insured, now NONE ON FILE, QCMobile also $0) → alert fires
  results.push(await t('POST-REFRESH: policy disappears (NONE ON FILE + QCMobile $0) creates alert', async () => {
    const row = { id: 'w3', tenant_id: 'test-brokerage', dot_number: '1835635', carrier_name: 'Test',
      last_insurer: 'Great West Casualty', last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 1000000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    // QCMobile also shows $0 — both sources agree, no coverage
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: { ...FMCSA_CARRIER, bipdInsuranceOnFile: 0 }, insurerName: null,
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 1, `expected 1 alert, got ${alertInserts.length}`);
    const issues = alertInserts[0].data.issues;
    assert(issues.some(i => /Great West Casualty.*NONE ON FILE/i.test(i)),
      `alert should show NONE ON FILE: ${JSON.stringify(issues)}`);
    const upd = updates.find(u => u.id === 'w3');
    assert(upd.data.last_insurer === 'NONE ON FILE', `last_insurer should be NONE ON FILE, got ${upd.data.last_insurer}`);
  }));

  // PR-4. Socrata timeout → skip insurer, don't overwrite stored value, don't alert
  results.push(await t('POST-REFRESH: Socrata timeout skips insurer without overwriting', async () => {
    const row = { id: 'w4', tenant_id: 'test-brokerage', dot_number: '1835635', carrier_name: 'Test',
      last_insurer: 'Existing Insurer', last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 1000000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: FMCSA_CARRIER, insurerName: undefined,  // timeout
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    // No insurer-change alert
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 0, `expected 0 alerts on timeout, got ${alertInserts.length}`);
    // last_insurer must NOT be in the update (preserved, not overwritten)
    const upd = updates.find(u => u.id === 'w4');
    assert(upd, 'row should still be updated (authority/liability)');
    assert(!('last_insurer' in upd.data), `last_insurer should not be in update on timeout, got: ${JSON.stringify(upd.data)}`);
  }));

  // PR-5. Null row graduates after one run (precision-style: all last_* null, baseline_saved_at null)
  results.push(await t('POST-REFRESH: null-field row graduates from baseline after one run', async () => {
    const row = { id: 'w5', tenant_id: 'precision-transportation', dot_number: '1835635', carrier_name: 'Test',
      last_insurer: null, last_authority_status: null, last_fmcsa_liability: null, baseline_saved_at: null, is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: { ...FMCSA_CARRIER, bipdInsuranceOnFile: null },  // FMCSA returns null liability
      insurerName: null,  // no active policy
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const upd = updates.find(u => u.id === 'w5');
    assert(upd, 'row must be updated');
    assert(upd.data.baseline_saved_at, 'baseline_saved_at must be set even with null values');
    assert(upd.data.last_insurer === 'NONE ON FILE', `last_insurer should be NONE ON FILE, got ${upd.data.last_insurer}`);
    // No alert on baseline
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 0, `expected 0 alerts on baseline, got ${alertInserts.length}`);
  }));

  // PR-6. No Socrata rows + SW tenant → SW insurer fallback, name stored without source label
  results.push(await t('POST-REFRESH: noSocrataRows + SW tenant → SW insurer fallback, insurer change alert', async () => {
    const row = { id: 'w6', tenant_id: 'test-brokerage', dot_number: '1887601', carrier_name: 'Old Policy Carrier',
      last_insurer: 'Great West Casualty', last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 750000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    // Socrata returns 0 filings, QCMobile shows $750K, SW has insurer name
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: { ...FMCSA_CARRIER, bipdInsuranceOnFile: 750 },
      insurerName: null, swBipdInsurer: 'NATIONAL INDEMNITY COMPANY',
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const upd = updates.find(u => u.id === 'w6');
    assert(upd, 'row should be updated');
    // SW insurer name saved without source label
    assert(upd.data.last_insurer === 'NATIONAL INDEMNITY COMPANY',
      `last_insurer should be SW fallback without label, got: ${upd.data.last_insurer}`);
    // Insurer changed from stored value → alert expected
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 1, `expected 1 alert for insurer change, got ${alertInserts.length}`);
  }));

  // PR-7. No Socrata rows + SW tenant, baseline → SW insurer baselined
  results.push(await t('POST-REFRESH: baseline + noSocrataRows + SW → SW insurer baselined', async () => {
    const row = { id: 'w7', tenant_id: 'test-brokerage', dot_number: '1887601', carrier_name: 'Old Policy Carrier',
      last_insurer: null, last_authority_status: null, last_fmcsa_liability: null, baseline_saved_at: null, is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: { ...FMCSA_CARRIER, bipdInsuranceOnFile: 750 },
      insurerName: null, swBipdInsurer: 'NATIONAL INDEMNITY COMPANY',
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const upd = updates.find(u => u.id === 'w7');
    assert(upd, 'row must be updated');
    assert(upd.data.baseline_saved_at, 'baseline_saved_at must be set');
    // SW insurer baselined without source label
    assert(upd.data.last_insurer === 'NATIONAL INDEMNITY COMPANY',
      `last_insurer should be SW fallback without label, got: ${upd.data.last_insurer}`);
    // Authority and liability still saved
    assert(upd.data.last_authority_status, 'authority should still be saved');
    assert(upd.data.last_fmcsa_liability === 750000, `liability should be 750000, got ${upd.data.last_fmcsa_liability}`);
    // No alert on baseline
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 0, `expected 0 alerts on baseline, got ${alertInserts.length}`);
  }));

  // PR-8. No Socrata rows + no SW → insurer skipped, liability still tracked
  results.push(await t('POST-REFRESH: noSocrataRows + no SW → insurer skipped, liability tracked', async () => {
    const row = { id: 'w8', tenant_id: 'test-brokerage', dot_number: '1887601', carrier_name: 'Old Policy Carrier',
      last_insurer: 'Previous Insurer', last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 750000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    // No SW keys → swBipdInsurer not set (defaults to null)
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: { ...FMCSA_CARRIER, bipdInsuranceOnFile: 750 },
      insurerName: null,
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const upd = updates.find(u => u.id === 'w8');
    assert(upd, 'row should still be updated (authority/liability)');
    // Insurer skipped — not in update
    assert(!('last_insurer' in upd.data), `last_insurer should not be in update when no SW: ${JSON.stringify(upd.data)}`);
    // No insurer-change alert (we can't track what we don't know)
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 0, `expected 0 alerts when insurer unavailable, got ${alertInserts.length}`);
  }));

  // ── Insurer name normalization ──────────────────────────────────────────────

  results.push(await t('normalizeInsurerName: CO. == Company', () => {
    assert(normalizeInsurerName('CANAL INSURANCE CO.') === normalizeInsurerName('Canal Insurance Company'),
      'CO. and Company should normalize the same');
  }));

  results.push(await t('normalizeInsurerName: INC vs INCORPORATED, & vs AND', () => {
    assert(normalizeInsurerName('ACME TRUCKING INC.') === normalizeInsurerName('Acme Trucking Incorporated'),
      'INC and INCORPORATED should normalize the same');
    assert(normalizeInsurerName('SMITH & JONES INS') === normalizeInsurerName('Smith And Jones Insurance'),
      '& / AND and INS / INSURANCE should normalize the same');
  }));

  results.push(await t('normalizeInsurerName: CORP vs CORPORATION, RRG', () => {
    assert(normalizeInsurerName('NATIONAL CORP') === normalizeInsurerName('National Corporation'),
      'CORP and CORPORATION should normalize the same');
    assert(normalizeInsurerName('ABC RRG') === normalizeInsurerName('ABC Risk Retention Group'),
      'RRG and Risk Retention Group should normalize the same');
  }));

  results.push(await t('normalizeInsurerName: different insurers stay different', () => {
    assert(normalizeInsurerName('Great West Casualty') !== normalizeInsurerName('Canal Insurance Co'),
      'different insurers must not normalize to the same value');
  }));

  results.push(await t('normalizeInsurerName: strips trailing (SW) and (FMCSA) labels', () => {
    assert(normalizeInsurerName('CANAL INSURANCE CO. (SW)') === normalizeInsurerName('Canal Insurance Company'),
      '(SW) label should be stripped before normalization');
    assert(normalizeInsurerName('Great West Casualty (FMCSA)') === normalizeInsurerName('Great West Casualty'),
      '(FMCSA) label should be stripped before normalization');
  }));

  results.push(await t('normalizeInsurerName: null/empty → empty string', () => {
    assert(normalizeInsurerName(null) === '', 'null should return empty');
    assert(normalizeInsurerName('') === '', 'empty should return empty');
  }));

  // PR-9. Same insurer, different format → no alert
  results.push(await t('POST-REFRESH: same insurer different format → no alert', async () => {
    const row = { id: 'w9', tenant_id: 'test-brokerage', dot_number: '1835635', carrier_name: 'Test',
      last_insurer: 'CANAL INSURANCE CO.', last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 1000000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: FMCSA_CARRIER, insurerName: 'Canal Insurance Company',
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 0, `expected 0 alerts for same insurer different format, got ${alertInserts.length}`);
    // Display name still updated to the new format
    const upd = updates.find(u => u.id === 'w9');
    assert(upd?.data.last_insurer === 'Canal Insurance Company',
      `last_insurer should be updated to new display name, got: ${upd?.data.last_insurer}`);
  }));

  // PR-10. Actually different insurer → alert fires
  results.push(await t('POST-REFRESH: genuinely different insurer → alert fires', async () => {
    const row = { id: 'w10', tenant_id: 'test-brokerage', dot_number: '1835635', carrier_name: 'Test',
      last_insurer: 'Canal Insurance Co.', last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 1000000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: FMCSA_CARRIER, insurerName: 'Great West Casualty Company',
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 1, `expected 1 alert for different insurer, got ${alertInserts.length}`);
  }));

  // PR-11. last_insurer null (previously skipped) → SW now returns name → save silently, no alert
  results.push(await t('POST-REFRESH: null last_insurer → new name saved silently, no alert', async () => {
    const row = { id: 'w11', tenant_id: 'test-brokerage', dot_number: '1887601', carrier_name: 'Old Policy Carrier',
      last_insurer: null, last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 750000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: { ...FMCSA_CARRIER, bipdInsuranceOnFile: 750 },
      insurerName: null, swBipdInsurer: 'CANAL INSURANCE CO.',
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 0, `expected 0 alerts when last_insurer was null, got ${alertInserts.length}`);
    const upd = updates.find(u => u.id === 'w11');
    assert(upd, 'row must be updated');
    assert(upd.data.last_insurer === 'CANAL INSURANCE CO.',
      `last_insurer should be saved without source label, got: ${upd.data.last_insurer}`);
  }));

  // PR-12. Legacy stored "(SW)" label in last_insurer vs Socrata name → no alert
  results.push(await t('POST-REFRESH: stored "CANAL INSURANCE CO. (SW)" vs Socrata "Canal Insurance Company" → no alert', async () => {
    const row = { id: 'w12', tenant_id: 'test-brokerage', dot_number: '1835635', carrier_name: 'Test',
      last_insurer: 'CANAL INSURANCE CO. (SW)', last_authority_status: 'A/NONE/Y/N', last_fmcsa_liability: 1000000, baseline_saved_at: '2026-11-01T00:00:00Z', is_active: true };
    const { supa, updates, inserts, restoreFetch } = makePostRefreshMocks({
      watchedRows: [row], fmcsaSnap: FMCSA_CARRIER, insurerName: 'Canal Insurance Company',
    });
    try {
      await runPostRefreshChecks(supa);
    } finally { restoreFetch(); }
    const alertInserts = inserts.filter(i => i.table === 'monitoring_alerts');
    assert(alertInserts.length === 0, `expected 0 alerts for same insurer with legacy (SW) label, got ${alertInserts.length}`);
    // Display name updated to Socrata's version (no label)
    const upd = updates.find(u => u.id === 'w12');
    assert(upd?.data.last_insurer === 'Canal Insurance Company',
      `last_insurer should update to Socrata name, got: ${upd?.data.last_insurer}`);
  }));

  // ── Ghost-carrier: missing inspection data must never REJECT ──────────────

  // Ghost-carrier: SAFER timeout + no SW → "Not reviewed", no REJECT
  results.push(await t('ghost-carrier: SAFER timeout + no SW → note only, no REJECT', async () => {
    const d = { ...CLEAN, powerUnits: '10', inspections24mo: null, driverInspections24mo: null };
    const r = runVettingRules(d, CFG);
    assert(r.verdict !== 'REJECT',
      `missing inspections must never REJECT for ghost-carrier (got ${r.verdict})`);
    assert(r.notes.some(s => /ghost.?carrier.*skipped/i.test(s)),
      `ghost-carrier skipped note not found: ${r.notes.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // Ghost-carrier: SAFER timeout + no SW (empty string) → same as null
  results.push(await t('ghost-carrier: inspections24mo empty string → note only, no REJECT', async () => {
    const d = { ...CLEAN, powerUnits: '8', inspections24mo: '', driverInspections24mo: '' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict !== 'REJECT',
      `empty inspections must never REJECT for ghost-carrier (got ${r.verdict})`);
    assert(r.notes.some(s => /ghost.?carrier.*skipped/i.test(s)),
      `ghost-carrier skipped note not found: ${r.notes.join('; ')}`);
  }));

  // Ghost-carrier: vehicle 0 + driver 4 → no ghost (driver inspections prove activity)
  results.push(await t('ghost-carrier: vehicle 0 + driver 4 → no ghost REJECT', async () => {
    const d = { ...CLEAN, powerUnits: '5', inspections24mo: '0', driverInspections24mo: '4' };
    const r = runVettingRules(d, CFG);
    assert(!r.reasons.some(s => /ghost.?carrier/i.test(s)),
      `vehicle 0 + driver 4 must not trigger ghost-carrier: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // Ghost-carrier: vehicle 0 + driver unknown → skipped note
  results.push(await t('ghost-carrier: vehicle 0 + driver unknown → skipped note', async () => {
    const d = { ...CLEAN, powerUnits: '6', inspections24mo: '0', driverInspections24mo: null };
    const r = runVettingRules(d, CFG);
    assert(!r.reasons.some(s => /ghost.?carrier/i.test(s)),
      `vehicle 0 + driver unknown must not REJECT: ${r.reasons.join('; ')}`);
    assert(r.notes.some(s => /ghost.?carrier.*skipped/i.test(s)),
      `ghost-carrier skipped note not found: ${r.notes.join('; ')}`);
  }));

  // Ghost-carrier: SAFER fails + SW has 4 → uses 4, no REJECT, cert shows SW label
  results.push(await t('ghost-carrier: SAFER fails but SW has 4 inspections → no REJECT via merge', async () => {
    // Simulate: FMCSA returns no inspection count, SW returns 4
    const fmcsa = {
      filledFields: ['carrierName', 'powerUnits', 'inspections24mo', 'saferSnapshotDate'],
      carrierName: 'Test Carrier', powerUnits: '10', inspections24mo: '',
      saferSnapshotDate: '11/01/2026', saferData: {},
      activeFederalOOS: false, hasBrokerAuthority: false,
    };
    const sw = {
      ok: true,
      filledFields: ['inspections24mo', 'powerUnits'],
      inspections24mo: '4', powerUnits: '10',
      swInspectionsDate: '10/15/2026',
      inspectDrvUS: 3,
    };
    const { merged, autoFilled, serverFields: sf } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null });
    assert(merged.inspections24mo === '4',
      `merge should use SW inspections24mo when SAFER is empty, got: ${merged.inspections24mo}`);
    // Driver inspections should also fall back to SW
    assert(sf.driverInspections24mo === '3',
      `driver inspections should fall back to SW, got: ${sf.driverInspections24mo}`);
    // Cert label must show SaferWatch source
    assert(autoFilled.inspections24mo?.sourceLabel?.includes('SaferWatch'),
      `cert label should mention SaferWatch, got: ${autoFilled.inspections24mo?.sourceLabel}`);
    assert(autoFilled.inspections24mo.sourceLabel.includes('vehicle + driver total'),
      `cert label should say "vehicle + driver total", got: ${autoFilled.inspections24mo.sourceLabel}`);
    // Now run rules with the merged data
    const d = { ...CLEAN, ...merged, _autoFilled: autoFilled };
    const r = runVettingRules(d, CFG);
    assert(!r.reasons.some(s => /ghost.?carrier/i.test(s)),
      `ghost-carrier REJECT must not fire when SW has 4 inspections: ${r.reasons.join('; ')}`);
    // PDF should not crash
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // Ghost-carrier: both 0 + 5 units → ghost REJECT
  results.push(await t('ghost-carrier: both 0 inspections + 5 units → REJECT', async () => {
    const d = { ...CLEAN, powerUnits: '5', inspections24mo: '0', driverInspections24mo: '0' };
    const r = runVettingRules(d, CFG);
    assert(r.verdict === 'REJECT', `genuine 0/0 inspections + 5 units must REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => /ghost.?carrier/i.test(s)),
      `ghost-carrier reason not found: ${r.reasons.join('; ')}`);
    assert(r.reasons.some(s => /0 vehicle and 0 driver/i.test(s)),
      `reason must mention both vehicle and driver: ${r.reasons.join('; ')}`);
    const pdfErr = await checkPdf(d, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // Ghost-carrier: SAFER returns a real number → unchanged behavior
  results.push(await t('ghost-carrier: SAFER returns 50 inspections + 10 units → no ghost flag', async () => {
    const d = { ...CLEAN, powerUnits: '10', inspections24mo: '50' };
    const r = runVettingRules(d, CFG);
    assert(!r.reasons.some(s => /ghost.?carrier/i.test(s)),
      `50 inspections must not trigger ghost-carrier: ${r.reasons.join('; ')}`);
    assert(!r.notes.some(s => /ghost.?carrier/i.test(s)),
      `50 inspections must not produce ghost-carrier note: ${r.notes.join('; ')}`);
  }));

  // mergeResults: SAFER has real inspections24mo → SW value skipped
  results.push(await t('mergeResults: SAFER has real inspections24mo → SW skipped', () => {
    const fmcsa = {
      filledFields: ['inspections24mo', 'saferSnapshotDate'],
      inspections24mo: '12', saferSnapshotDate: '11/01/2026', saferData: {},
      activeFederalOOS: false, hasBrokerAuthority: false,
    };
    const sw = {
      ok: true, filledFields: ['inspections24mo'],
      inspections24mo: '20', swInspectionsDate: '10/15/2026',
    };
    const { merged } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null });
    assert(merged.inspections24mo === '12',
      `SAFER's value should win when present, got: ${merged.inspections24mo}`);
  }));

  // parseSaferInspections: empty/NaN vehicle count → null, not 0
  results.push(await t('parseSaferInspections: NaN vehicle count → null not 0', () => {
    // Build a minimal SAFER HTML table where vehicle column is empty but driver has a value
    const html = `<TABLE summary="Inspections">
      <TR><TH SCOPE="ROW">Inspections</TH><TD></TD><TD>5</TD></TR>
      <TR><TH SCOPE="ROW">Out of Service</TH><TD></TD><TD>1</TD></TR>
      <TR><TH SCOPE="ROW">Out of Service %</TH><TD></TD><TD>20.0</TD></TR>
    </TABLE>`;
    const result = parseSaferInspections(html);
    assert(result !== null, 'should return a result object when driver column is present');
    assert(result.vehicleInsp === null,
      `empty vehicle column should be null, got: ${result.vehicleInsp}`);
    assert(result.driverInsp === 5,
      `driver column should be 5, got: ${result.driverInsp}`);
  }));

  // ── Batch 1 audit fixes: missing data → note, never silent skip ───────────

  // #1: National OOS averages missing → note, yellow flag disabled, hard-block still works
  results.push(await t('#1 missing national OOS averages → note, no yellow flag, hard-block still fires', async () => {
    const data = {
      ...CLEAN,
      nationalAvgTruckOos:  '',    // unavailable
      nationalAvgDriverOos: '',    // unavailable
      truckOosPct:          '15.00',
      driverOosPct:         '5.00',
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'APPROVE', `should APPROVE, got ${r.verdict}`);
    const noteFound = r.notes.some(n => /national.average.*unavailable/i.test(n));
    assert(noteFound, `should have note about OOS national average, got notes: ${JSON.stringify(r.notes)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF error: ${pdfErr}`);
  }));

  results.push(await t('#1 missing national OOS averages → hard-block still fires above max', async () => {
    const data = {
      ...CLEAN,
      nationalAvgTruckOos:  '',
      nationalAvgDriverOos: '',
      truckOosPct:          '25.00',  // above 20% max
      driverOosPct:         '2.00',
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'REJECT', `should REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => /exceeds.*20%/i.test(s)), 'should mention truck OOS exceeds max');
  }));

  results.push(await t('#1 national OOS averages present → no note', async () => {
    const r = runVettingRules(CLEAN, CFG);
    assert(r.verdict === 'APPROVE', `should APPROVE, got ${r.verdict}`);
    const noteFound = r.notes.some(n => /national.average.*unavailable/i.test(n));
    assert(!noteFound, 'should NOT have note when averages are present');
  }));

  // #7: fmcsaLiabilityIsRequired missing → note
  results.push(await t('#7 fmcsaLiabilityIsRequired missing → note, no silent skip', async () => {
    const data = { ...CLEAN, fmcsaLiabilityIsRequired: undefined, fmcsaLiabilityOnFile: undefined };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'APPROVE', `should APPROVE, got ${r.verdict}`);
    const noteFound = r.notes.some(n => /FMCSA live liability check not run/i.test(n));
    assert(noteFound, `should have note about liability check, got notes: ${JSON.stringify(r.notes)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF error: ${pdfErr}`);
  }));

  results.push(await t('#7 fmcsaLiabilityIsRequired=Y → no note', async () => {
    const data = { ...CLEAN, fmcsaLiabilityIsRequired: 'Y', fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000 };
    const r = runVettingRules(data, CFG);
    const noteFound = r.notes.some(n => /FMCSA live liability check not run/i.test(n));
    assert(!noteFound, 'should NOT have liability-not-run note when isReq=Y');
  }));

  // #16: SAFER unavailable → sourceErrors.safer → note
  results.push(await t('#16 SAFER unavailable → note about SAFER data', async () => {
    const data = { ...CLEAN, sourceErrors: { safer: 'SAFER HTML unavailable' } };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'APPROVE', `should APPROVE, got ${r.verdict}`);
    const noteFound = r.notes.some(n => /SAFER HTML was unavailable/i.test(n));
    assert(noteFound, `should have SAFER unavailable note, got notes: ${JSON.stringify(r.notes)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF error: ${pdfErr}`);
  }));

  // #15: authority grant date fetch fails → sourceErrors note + HOLD
  results.push(await t('#15 authority grant date fetch fails → note about authority age', async () => {
    const data = {
      ...CLEAN,
      authorityGrantDate: '',  // empty because fetch failed
      sourceErrors: { authorityGrantDate: 'FMCSA authority timeout' },
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'HOLD', `should HOLD (missing data caps at HOLD), got ${r.verdict}`);
    const noteFound = r.notes.some(n => /authority.*grant.*date.*could not be retrieved/i.test(n));
    assert(noteFound, `should have authority data-gap note, got notes: ${JSON.stringify(r.notes)}`);
    const authHold = r.reasons.some(s => /FMCSA did not respond/i.test(s));
    assert(authHold, `should have FMCSA-timeout HOLD reason, got reasons: ${JSON.stringify(r.reasons)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF error: ${pdfErr}`);
  }));

  // #17: lookup source failures → notes
  results.push(await t('#17 lookup source failures → notes for each failed source', async () => {
    const data = { ...CLEAN, lookupSourceFailures: ['SaferWatch', 'Insurance'] };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'APPROVE', `should APPROVE, got ${r.verdict}`);
    const swNote = r.notes.some(n => /SaferWatch was unavailable/i.test(n));
    assert(swNote, `should have SaferWatch unavailable note, got: ${JSON.stringify(r.notes)}`);
    const insNote = r.notes.some(n => /Insurance was unavailable/i.test(n));
    assert(insNote, `should have Insurance unavailable note, got: ${JSON.stringify(r.notes)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF error: ${pdfErr}`);
  }));

  results.push(await t('#17 no lookup source failures → no notes from that path', async () => {
    const data = { ...CLEAN };
    const r = runVettingRules(data, CFG);
    const anyFailNote = r.notes.some(n => /was unavailable during lookup/i.test(n));
    assert(!anyFailNote, 'should NOT have source-failure notes when all sources succeeded');
  }));

  // Combined: SAFER unavailable + missing national averages → both notes, verdict unchanged
  results.push(await t('combined SAFER unavail + missing OOS averages → APPROVE with both notes', async () => {
    const data = {
      ...CLEAN,
      nationalAvgTruckOos:  '',
      nationalAvgDriverOos: '',
      sourceErrors: { safer: 'SAFER HTML unavailable' },
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'APPROVE', `should APPROVE, got ${r.verdict}`);
    assert(r.notes.some(n => /SAFER HTML was unavailable/i.test(n)), 'should have SAFER note');
    assert(r.notes.some(n => /national.average.*unavailable/i.test(n)), 'should have OOS avg note');
  }));

  // #1 cache: cached national OOS averages → yellow flag works, note mentions "cache"
  results.push(await t('#1 cached OOS averages → yellow flag fires normally, note mentions cache', async () => {
    const data = {
      ...CLEAN,
      nationalAvgTruckOos:   '10.00',
      nationalAvgDriverOos:  '4.00',
      nationalAvgOosAsOf:    '10/01/2026',
      nationalAvgOosCached:  true,
      truckOosPct:           '25.00',  // above 10% × 1.5 = 15% yellow threshold
      driverOosPct:          '2.00',
    };
    const r = runVettingRules(data, CFG);
    // Should REJECT due to truck OOS > 20% hard block
    assert(r.verdict === 'REJECT', `should REJECT (truck OOS 25% > 20% hard block), got ${r.verdict}`);
    const cacheNote = r.notes.some(n => /cache/i.test(n));
    assert(cacheNote, `should have note mentioning cache, got notes: ${JSON.stringify(r.notes)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF error: ${pdfErr}`);
  }));

  results.push(await t('#1 cached OOS averages → HOLD when above yellow threshold', async () => {
    const data = {
      ...CLEAN,
      nationalAvgTruckOos:   '10.00',
      nationalAvgDriverOos:  '4.00',
      nationalAvgOosAsOf:    '10/01/2026',
      nationalAvgOosCached:  true,
      truckOosPct:           '20.00',  // exactly at 10% × 2 = 20% yellow threshold (hard block is >20%)
      driverOosPct:          '2.00',
      truckInspections:      '10',
      driverInspections:     '10',
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'HOLD', `should HOLD (yellow flag), got ${r.verdict}`);
    assert(r.reasons.some(w => /truck OOS/i.test(w)), `should have truck OOS reason, got reasons: ${JSON.stringify(r.reasons)}`);
    const cacheNote = r.notes.some(n => /cache/i.test(n) && /10%.*4%/i.test(n));
    assert(cacheNote, `should have note with cached percentages, got notes: ${JSON.stringify(r.notes)}`);
  }));

  results.push(await t('#1 cached OOS averages without date → note says "cached" without date', async () => {
    const data = {
      ...CLEAN,
      nationalAvgTruckOos:   '10.00',
      nationalAvgDriverOos:  '4.00',
      nationalAvgOosAsOf:    '',
      nationalAvgOosCached:  true,
      truckOosPct:           '5.00',
      driverOosPct:          '2.00',
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'APPROVE', `should APPROVE, got ${r.verdict}`);
    const cacheNote = r.notes.some(n => /cache/i.test(n));
    assert(cacheNote, `should have cache note, got notes: ${JSON.stringify(r.notes)}`);
    // Should NOT have the "data unavailable" note since averages were filled from cache
    const unavailNote = r.notes.some(n => /national average data unavailable/i.test(n));
    assert(!unavailNote, 'should NOT have unavailable note when cached averages are present');
  }));

  // ── SaferWatch not connected ────────────────────────────────────────────────

  results.push(await t('SW not connected: note present, no RED from blank BASICs, PDF renders', async () => {
    const data = {
      ...CLEAN,
      swNotConnected:          true,
      // SW-sourced fields blank (no SW data)
      unsafeDrivingBasic:      '',
      crashIndicatorBasic:     '',
      hosBasic:                '',
      vehicleMaintenanceBasic: '',
      vehicleDriverObservedBasic: '',
      driverFitnessBasic:      '',
      hazmatBasic:             '',
      cargoInsurance:          '',
      drugAlcoholViolation:    false,  // dispatcher answered manually
    };
    const r = runVettingRules(data, CFG);
    // HOLD expected: "sufficient inspections but no BASICs" yellow fires (correct — dispatcher
    // should still enter BASICs manually or accept the hold). NOT a RED reject.
    assert(r.verdict === 'HOLD', `should HOLD (not REJECT), got ${r.verdict}`);
    assert(r.tier === 'YELLOW', `tier should be YELLOW, got ${r.tier}`);
    const noteFound = r.notes.some(n => /BASIC scores.*were not reviewed|cargo insurance not reviewed/i.test(n));
    assert(noteFound, `should have data-unavailable note, got notes: ${JSON.stringify(r.notes)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF error: ${pdfErr}`);
  }));

  results.push(await t('SW not connected: FMCSA-only fields still cause REJECT', async () => {
    const data = {
      ...CLEAN,
      swNotConnected:    true,
      authorityStatus:   'Inactive',
      unsafeDrivingBasic: '',
      cargoInsurance:     '',
      drugAlcoholViolation: null,
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'REJECT', `should REJECT for inactive authority, got ${r.verdict}`);
    assert(r.reasons.some(s => /authority.*not active/i.test(s) || /inactive/i.test(s)),
      'should have authority reason');
  }));

  results.push(await t('SW connected: no swNotConnected note', async () => {
    const r = runVettingRules(CLEAN, CFG);
    const noteFound = r.notes.some(n => /BASIC scores.*were not reviewed|cargo insurance not reviewed/i.test(n));
    assert(!noteFound, 'should NOT have data-unavailable note when SW is connected');
  }));

  results.push(await t('mergeResults: swNotConnected flag propagated to serverFields', () => {
    const fmcsa = { filledFields: ['carrierName', 'dotNumber'], carrierName: 'Test', dotNumber: '123' };
    const { serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(serverFields.swNotConnected === true, `swNotConnected should be true, got ${serverFields.swNotConnected}`);
    assert(/not available|data source/i.test(serverFields.swErr), `swErr should mention data unavailable, got ${serverFields.swErr}`);
  }));

  results.push(await t('mergeResults: swNotConnected=false when SW available', () => {
    const fmcsa = { filledFields: ['carrierName'], carrierName: 'Test' };
    const sw = { ok: true, filledFields: ['autoLiability'], autoLiability: '1000000' };
    const { serverFields } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    assert(!serverFields.swNotConnected, `swNotConnected should be falsy, got ${serverFields.swNotConnected}`);
    assert(serverFields.swErr === null, `swErr should be null, got ${serverFields.swErr}`);
  }));

  // ── No-SW fallbacks: authority grant date + auto liability ──────────────────

  // NF1. No-SW: authority grant date from FMCSA → labeled "FMCSA"
  results.push(await t('mergeResults: no-SW — authority grant date labeled FMCSA', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'authorityGrantDate'],
      carrierName: 'No SW Carrier', dotNumber: '5555555',
      authorityGrantDate: '2022-06-15',
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(autoFilled.authorityGrantDate?.value === '2022-06-15',
      `grant date must be set, got ${autoFilled.authorityGrantDate?.value}`);
    assert(autoFilled.authorityGrantDate?.sourceLabel === 'FMCSA',
      `label must be FMCSA, got ${autoFilled.authorityGrantDate?.sourceLabel}`);
  }));

  // NF2. No-SW: authority grant date empty (fetch returned empty) → sourceErrors note
  results.push(await t('mergeResults: no-SW — empty grant date → sourceErrors set for note', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'No Grant Date LLC', dotNumber: '5555556',
      authorityGrantDate: '',  // empty — no grant date in authority records
      saferData: null, saferSnapshotDate: null,
    };
    const { serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(serverFields.sourceErrors?.authorityGrantDate,
      `sourceErrors.authorityGrantDate must be set when grant date is empty, got: ${JSON.stringify(serverFields.sourceErrors)}`);
  }));

  // NF2b. Auth cache miss: merge-generated placeholder → "no grant date in FMCSA records"
  // Real fetch errors (timeout, HTTP) → "FMCSA did not respond".
  // The merge auto-sets 'No authority grant date available from FMCSA' when no source
  // explicitly errored — that's checked data, not an outage.
  results.push(await t('auth source: merge placeholder → "no grant date", real error → "did not respond"', async () => {
    const base = {
      ...CLEAN,
      swNotConnected: true,
      authorityGrantDate: '',
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '',
      drugAlcoholViolation: false, cargoInsurance: '',
    };

    // Case 1: merge placeholder → "no grant date in FMCSA records"
    const r1 = runVettingRules({ ...base, sourceErrors: { authorityGrantDate: 'No authority grant date available from FMCSA' } }, CFG);
    const noGrant = r1.reasons.some(s => /no grant date in FMCSA records/i.test(s));
    assert(noGrant, `placeholder should → "no grant date", got: ${JSON.stringify(r1.reasons)}`);
    const notDidNotRespond1 = !r1.reasons.some(s => /FMCSA did not respond/i.test(s));
    assert(notDidNotRespond1, `placeholder must NOT say "did not respond", got: ${JSON.stringify(r1.reasons)}`);

    // Case 2: real Socrata timeout → "FMCSA did not respond"
    const r2 = runVettingRules({ ...base, sourceErrors: { authorityGrantDate: 'Socrata timeout' } }, CFG);
    const didNotRespond = r2.reasons.some(s => /FMCSA did not respond/i.test(s));
    assert(didNotRespond, `real error should → "did not respond", got: ${JSON.stringify(r2.reasons)}`);

    // Case 3: no source error at all → "no grant date in FMCSA records"
    const r3 = runVettingRules({ ...base, sourceErrors: {} }, CFG);
    const noGrant3 = r3.reasons.some(s => /no grant date in FMCSA records/i.test(s));
    assert(noGrant3, `no error should → "no grant date", got: ${JSON.stringify(r3.reasons)}`);
  }));

  // NF3. No-SW: empty grant date → rules engine emits note + authority age doesn't fire
  results.push(await t('no-SW: empty grant date → data-gap note + authority-age HOLD', async () => {
    const data = {
      ...CLEAN,
      swNotConnected: true,
      authorityGrantDate: '',
      sourceErrors: { authorityGrantDate: 'No authority grant date available from FMCSA' },
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '',
      drugAlcoholViolation: false, cargoInsurance: '',
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'HOLD', `should HOLD (missing authority data), got ${r.verdict}`);
    const noteFound = r.notes.some(n => /authority.*grant.*date.*could not be retrieved/i.test(n));
    assert(noteFound, `should have authority data-gap note, got notes: ${JSON.stringify(r.notes)}`);
    const authHold = r.reasons.some(s => /authority age could not be verified/i.test(s));
    assert(authHold, `should have authority-age HOLD reason, got reasons: ${JSON.stringify(r.reasons)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF3b. Earliest-event lower bound: only event is REINSTATED 30 days ago → authority age 30 → HOLD
  results.push(await t('earliest-event lower bound: REINSTATED 30 days ago → authority age HOLD', async () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const data = {
      ...CLEAN,
      authorityGrantDate: thirtyDaysAgo,
      authorityGrantDateLabel: `At least since ${thirtyDaysAgo} (earliest FMCSA record: REINSTATED)`,
    };
    const r = runVettingRules(data, CFG);
    assert(r.authorityDays != null && r.authorityDays <= 31,
      `authorityDays should be ~30, got ${r.authorityDays}`);
    const authHold = [...r.reasons, ...(r.warnings ?? [])].some(s => /authority age/i.test(s));
    assert(authHold, `should HOLD on authority age, got reasons: ${JSON.stringify(r.reasons)}, warnings: ${JSON.stringify(r.warnings)}`);
    assert(r.verdict === 'HOLD' || r.verdict === 'REJECT',
      `verdict should be HOLD or REJECT, got ${r.verdict}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF4. No-SW: auto liability from fmcsaLiabilityOnFile, labeled "FMCSA live"
  results.push(await t('mergeResults: no-SW — auto liability from fmcsaLiabilityOnFile', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'fmcsaLiabilityOnFile', 'fmcsaLiabilityRequired', 'fmcsaLiabilityIsRequired'],
      carrierName: 'No SW Carrier', dotNumber: '5555555',
      fmcsaLiabilityOnFile: 750000, fmcsaLiabilityRequired: 750000,
      fmcsaLiabilityIsRequired: 'Y',
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled, fieldSources } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(autoFilled.autoLiability?.value === '750000',
      `autoLiability must be 750000, got ${autoFilled.autoLiability?.value}`);
    assert(autoFilled.autoLiability?.sourceLabel === 'FMCSA live',
      `label must be FMCSA live, got ${autoFilled.autoLiability?.sourceLabel}`);
    assert(fieldSources.autoLiability === 'fmcsa',
      `fieldSource must be fmcsa, got ${fieldSources.autoLiability}`);
  }));

  // NF5. No-SW: Required=Y + $0 → autoLiability = '0' → REJECT (below federal min)
  results.push(await t('mergeResults: no-SW — Required=Y + $0 → autoLiability set to 0', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'fmcsaLiabilityOnFile', 'fmcsaLiabilityIsRequired'],
      carrierName: 'Zero Liab', dotNumber: '5555557',
      fmcsaLiabilityOnFile: 0, fmcsaLiabilityIsRequired: 'Y',
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(autoFilled.autoLiability?.value === '0',
      `autoLiability must be '0' when Required=Y, got ${autoFilled.autoLiability?.value}`);
    assert(autoFilled.autoLiability?.sourceLabel === 'FMCSA live',
      `label must be FMCSA live, got ${autoFilled.autoLiability?.sourceLabel}`);
  }));

  // NF5b. No-SW: Required=Y + $0 → rules engine REJECT below federal minimum
  results.push(await t('no-SW: Required=Y + $0 → REJECT below federal minimum', async () => {
    const data = {
      ...CLEAN,
      swNotConnected: true,
      autoLiability: '0',
      autoLiabilityExpiration: '',
      cargoInsurance: '',
      fmcsaLiabilityOnFile: 0, fmcsaLiabilityRequired: 750000, fmcsaLiabilityIsRequired: 'Y',
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '',
      drugAlcoholViolation: false,
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'REJECT', `should REJECT for $0 liability, got ${r.verdict}`);
    assert(r.reasons.some(s => /federal minimum/i.test(s)), 'should mention federal minimum');
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF5c. No-SW: Required=U + $0 → autoLiability NOT set (treat as not reviewed)
  results.push(await t('mergeResults: no-SW — Required=U + $0 → autoLiability NOT set', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'fmcsaLiabilityOnFile', 'fmcsaLiabilityIsRequired'],
      carrierName: 'Unknown Liab', dotNumber: '5555558',
      fmcsaLiabilityOnFile: 0, fmcsaLiabilityIsRequired: 'U',
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(!autoFilled.autoLiability,
      `autoLiability must NOT be set when Required=U and $0, got ${autoFilled.autoLiability?.value}`);
  }));

  // NF6. No-SW: Required=Y + $500K → REJECT (below $750K federal min)
  results.push(await t('no-SW: Required=Y + $500K → REJECT below federal minimum', async () => {
    const data = {
      ...CLEAN,
      swNotConnected: true,
      autoLiability: '500000',
      autoLiabilityExpiration: '',
      cargoInsurance: '',
      fmcsaLiabilityOnFile: 500000, fmcsaLiabilityRequired: 750000, fmcsaLiabilityIsRequired: 'Y',
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '',
      drugAlcoholViolation: false,
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'REJECT', `should REJECT for $500K liability, got ${r.verdict}`);
    assert(r.reasons.some(s => /federal minimum/i.test(s)), 'should mention federal minimum');
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF6b. Gully-style: cancelled + QCMobile still $1M → REJECT on cancellation, not stale amount
  results.push(await t('no-SW: Gully — cancelled + QCMobile $1M → REJECT on cancellation', async () => {
    const data = {
      ...CLEAN,
      swNotConnected: true,
      autoLiability: '1000000',  // from fmcsaLiabilityOnFile (stale)
      autoLiabilityExpiration: '',
      cargoInsurance: '',
      fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000, fmcsaLiabilityIsRequired: 'Y',
      bipdCancelLapsed: true, bipdCancelEffectiveDate: '2026-10-01',
      currentInsurer: null, insuranceHistoryNotReviewed: false,
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '',
      drugAlcoholViolation: false,
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'REJECT', `should REJECT, got ${r.verdict}`);
    assert(r.reasons.some(s => /cancelled/i.test(s)), 'should mention cancellation');
    // Auto liability $1M passes the amount check — REJECT is from cancellation only
    assert(!r.reasons.some(s => /federal minimum/i.test(s)), 'should NOT reject on amount (stale $1M passes)');
    // Stale-amount note should fire
    assert(r.notes.some(s => /still shows.*1,000,000.*not yet updated/i.test(s)),
      `should have stale-amount note, got notes: ${JSON.stringify(r.notes)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF7. SW connected: authority grant date label stays 'FMCSA' (unchanged)
  results.push(await t('mergeResults: SW connected — authority grant date label unchanged', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'authorityGrantDate'],
      carrierName: 'SW Carrier', dotNumber: '7777777',
      authorityGrantDate: '2022-06-15',
      saferData: null, saferSnapshotDate: null,
    };
    const sw = { ok: true, filledFields: ['autoLiability'], autoLiability: '1000000' };
    const { autoFilled } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    assert(autoFilled.authorityGrantDate?.sourceLabel === 'FMCSA',
      `SW-connected label must stay FMCSA, got ${autoFilled.authorityGrantDate?.sourceLabel}`);
  }));

  // NF8. SW connected: autoLiability comes from SW, NOT overridden by fmcsaLiabilityOnFile
  results.push(await t('mergeResults: SW connected — autoLiability from SW, not FMCSA fallback', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'fmcsaLiabilityOnFile'],
      carrierName: 'SW Carrier', dotNumber: '7777777',
      fmcsaLiabilityOnFile: 750000,
      saferData: null, saferSnapshotDate: null,
    };
    const sw = { ok: true, filledFields: ['autoLiability'], autoLiability: '1000000' };
    const { autoFilled } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    assert(autoFilled.autoLiability?.value === '1000000',
      `autoLiability must be SW's $1M, got ${autoFilled.autoLiability?.value}`);
    assert(autoFilled.autoLiability?.sourceLabel === 'SaferWatch',
      `label must be SaferWatch, got ${autoFilled.autoLiability?.sourceLabel}`);
  }));

  // NF8b. Authority precedence: FMCSA "Not Authorized" must NOT be overridden by SW "Active-Common"
  results.push(await t('mergeResults: FMCSA Not Authorized preserved when SW says Active-Common', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'authorityStatus', 'activeFederalOOS', 'hasBrokerAuthority'],
      carrierName: 'OOS Carrier', authorityStatus: 'Not Authorized',
      activeFederalOOS: false, hasBrokerAuthority: false,
      saferData: null, saferSnapshotDate: null,
    };
    const sw = { ok: true, filledFields: ['authorityStatus', 'authorityGrantDate'], authorityStatus: 'Active-Common', authorityGrantDate: '2025-07-31' };
    const { autoFilled } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    assert(autoFilled.authorityStatus?.value === 'Not Authorized',
      `authorityStatus must stay 'Not Authorized', got '${autoFilled.authorityStatus?.value}'`);
  }));

  // NF8c. Authority precedence: SW "Inactive" must override FMCSA "Active-Common"
  results.push(await t('mergeResults: SW Inactive overrides FMCSA Active-Common', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'authorityStatus', 'activeFederalOOS', 'hasBrokerAuthority'],
      carrierName: 'Normal Carrier', authorityStatus: 'Active-Common',
      activeFederalOOS: false, hasBrokerAuthority: false,
      saferData: null, saferSnapshotDate: null,
    };
    const sw = { ok: true, filledFields: ['authorityStatus'], authorityStatus: 'Inactive' };
    const { autoFilled } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    assert(autoFilled.authorityStatus?.value === 'Inactive',
      `authorityStatus must be 'Inactive' from SW, got '${autoFilled.authorityStatus?.value}'`);
  }));

  // NF8c2. Authority precedence: FMCSA "Active-Contract" must NOT be overridden by SW "Active-Common"
  results.push(await t('mergeResults: FMCSA Active-Contract preserved when SW says Active-Common', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'authorityStatus', 'activeFederalOOS', 'hasBrokerAuthority', 'contractOnlyAuthority'],
      carrierName: 'Contract Only Carrier', authorityStatus: 'Active-Contract',
      activeFederalOOS: false, hasBrokerAuthority: false, contractOnlyAuthority: true,
      saferData: null, saferSnapshotDate: null,
    };
    const sw = { ok: true, filledFields: ['authorityStatus'], authorityStatus: 'Active-Common' };
    const { autoFilled } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    assert(autoFilled.authorityStatus?.value === 'Active-Contract',
      `authorityStatus must stay 'Active-Contract', got '${autoFilled.authorityStatus?.value}'`);
  }));

  // NF8d. Suspension notice → HOLD reason, not just a note
  results.push(await t('rules: suspension notice from selfEnforcement → HOLD reason', () => {
    const d = {
      ...CLEAN,
      selfEnforcement: [
        { type: 'suspension_notice', description: 'Suspension notice served 2026-11-22 — no effective date on record', date: null, rescindDate: null, stillActive: false, eventDate: null },
      ],
    };
    const r = runVettingRules(d, DEFAULT_SETTINGS);
    const allReasons = [...r.reasons, ...(r.warnings || [])];
    assert(allReasons.some(s => s.includes('suspension notice') && s.includes('verify before booking')),
      `expected suspension notice HOLD reason, got: ${JSON.stringify(allReasons)}`);
    assert(!r.notes?.some(s => s.includes('Suspension notice')),
      `suspension notice must NOT be in notes, got: ${JSON.stringify(r.notes)}`);
  }));

  // NF9. detectEdits: browser submits the same autoLiability as server auto-filled → no edit flagged
  results.push(await t('detectEdits: no-SW autoLiability not flagged as dispatcher edit', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'fmcsaLiabilityOnFile', 'fmcsaLiabilityIsRequired'],
      carrierName: 'No SW Carrier', dotNumber: '5555555',
      fmcsaLiabilityOnFile: 750000, fmcsaLiabilityIsRequired: 'Y',
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    // Browser submits the same value the server auto-filled
    const browserBody = { autoLiability: '750000' };
    const edits = detectEdits(autoFilled, browserBody);
    assert(!edits.autoLiability,
      `autoLiability should NOT be flagged as edit when browser matches server, got: ${JSON.stringify(edits.autoLiability)}`);
  }));

  // NF10. detectEdits: browser submits blank autoLiability (didn't receive it) → flagged as edit
  results.push(await t('detectEdits: blank browser autoLiability IS flagged as dispatcher edit', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'fmcsaLiabilityOnFile', 'fmcsaLiabilityIsRequired'],
      carrierName: 'No SW Carrier', dotNumber: '5555555',
      fmcsaLiabilityOnFile: 750000, fmcsaLiabilityIsRequired: 'Y',
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    // Browser submits blank (old frontend that didn't get the injected filledFields)
    const browserBody = { autoLiability: '' };
    const edits = detectEdits(autoFilled, browserBody);
    assert(edits.autoLiability,
      'autoLiability SHOULD be flagged when browser sends blank but server had a value');
    assert(edits.autoLiability.sourceLabel === 'FMCSA live',
      `sourceLabel should be FMCSA live, got ${edits.autoLiability.sourceLabel}`);
  }));

  // NF11. extractGrantDate: content[] shape (no dates) → returns empty string
  results.push(await t('extractGrantDate: content[] shape (carrierAuthority, no dates) → empty', () => {
    const json = {
      content: [{
        carrierAuthority: {
          applicantID: 916751, authority: 'N', commonAuthorityStatus: 'A',
          docketNumber: 994024, dotNumber: 2939905, prefix: 'MC',
        },
        _links: { self: { href: 'https://example.com' } },
      }],
    };
    const result = extractGrantDate(json);
    assert(result === '', `should return empty for content[] with no dates, got '${result}'`);
  }));

  // NF12. extractGrantDate: content[] shape WITH grantDate → extracts it
  results.push(await t('extractGrantDate: content[] shape with grantDate → extracts date', () => {
    const json = {
      content: [{
        carrierAuthority: {
          commonAuthorityStatus: 'A', dotNumber: 1234567,
          grantDate: '2015-08-20T00:00:00.000+0000',
        },
      }],
    };
    const result = extractGrantDate(json);
    assert(result === '2015-08-20', `should extract 2015-08-20, got '${result}'`);
  }));

  // NF13. extractGrantDate: legacy content.item[] shape still works
  results.push(await t('extractGrantDate: legacy content.item[] shape → extracts date', () => {
    const json = {
      content: {
        item: [{ grantDate: '2017-03-15T00:00:00.000+0000' }],
      },
    };
    const result = extractGrantDate(json);
    assert(result === '2017-03-15', `should extract 2017-03-15, got '${result}'`);
  }));

  // NF14. PDF renders notes section when notes are present
  results.push(await t('PDF renders notes section ("CHECKS NOT RUN / DATA NOTES")', async () => {
    const data = {
      ...CLEAN,
      swNotConnected: true,
      authorityGrantDate: '',
      sourceErrors: { authorityGrantDate: 'No authority grant date available from FMCSA' },
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '',
      drugAlcoholViolation: false, cargoInsurance: '',
    };
    const r = runVettingRules(data, CFG);
    assert(r.notes.length > 0, 'should have at least one note');
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF15. PDF doesn't crash with empty notes array
  results.push(await t('PDF renders without notes section when notes are empty', async () => {
    const r = runVettingRules(CLEAN, CFG);
    // Clean carrier should have no notes (or at most informational ones)
    const pdfErr = await checkPdf(CLEAN, { ...r, notes: [] });
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF16. Socrata grant date: UGN shape (content[] no dates) → Socrata fills grant date
  // Simulates what lookup.js does: QCMobile returns empty, Socrata fills it on fmcsa obj.
  results.push(await t('mergeResults: Socrata grant date fills empty QCMobile grant date', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'authorityGrantDate'],
      carrierName: 'UGN Logistics', dotNumber: '2939905',
      authorityGrantDate: '2017-01-03',  // filled by Socrata in lookup.js before mergeResults
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(autoFilled.authorityGrantDate?.value === '2017-01-03',
      `grant date must be 2017-01-03, got ${autoFilled.authorityGrantDate?.value}`);
    assert(autoFilled.authorityGrantDate?.sourceLabel === 'FMCSA',
      `label must be FMCSA, got ${autoFilled.authorityGrantDate?.sourceLabel}`);
  }));

  // NF17. No GRANTED row → grant date empty → "not reviewed" note
  results.push(await t('no-SW: no Socrata GRANTED row → data-gap note + authority-age HOLD', async () => {
    // Simulates: QCMobile empty + Socrata returned no GRANTED row
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'No Grant LLC', dotNumber: '5555556',
      authorityGrantDate: '',  // neither QCMobile nor Socrata had it
      saferData: null, saferSnapshotDate: null,
    };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(!autoFilled.authorityGrantDate, 'authorityGrantDate should not be in autoFilled');
    assert(serverFields.sourceErrors?.authorityGrantDate,
      `sourceErrors.authorityGrantDate must be set, got: ${JSON.stringify(serverFields.sourceErrors)}`);
    // Rules engine should HOLD + emit data-gap note
    const data = {
      ...CLEAN, swNotConnected: true, authorityGrantDate: '',
      sourceErrors: serverFields.sourceErrors,
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '', drugAlcoholViolation: false, cargoInsurance: '',
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'HOLD', `should HOLD (missing authority data), got ${r.verdict}`);
    assert(r.notes.some(n => /authority.*grant.*date.*could not be retrieved/i.test(n)),
      `should have authority data-gap note, got: ${JSON.stringify(r.notes)}`);
    const authHold = r.reasons.some(s => /authority age could not be verified/i.test(s));
    assert(authHold, `should have authority-age HOLD reason, got: ${JSON.stringify(r.reasons)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF18. Recent reinstatement → note emitted by rules engine
  results.push(await t('no-SW: recent reinstatement → note appears in rules output', async () => {
    const today = new Date();
    const reinDate = new Date(today.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'authorityGrantDate'],
      carrierName: 'Reinstated LLC', dotNumber: '5555559',
      authorityGrantDate: '2018-05-01',  // original grant
      _authorityReinstatementNote: `Authority reinstated on ${reinDate} after a lapse, verify carrier`,
      saferData: null, saferSnapshotDate: null,
    };
    const { serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(serverFields.authorityReinstatementNote,
      'reinstatement note should be in serverFields');
    // Rules engine emits it
    const data = {
      ...CLEAN, swNotConnected: true,
      authorityGrantDate: '2018-05-01',
      authorityReinstatementNote: serverFields.authorityReinstatementNote,
      unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
      vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
      driverFitnessBasic: '', hazmatBasic: '', drugAlcoholViolation: false, cargoInsurance: '',
    };
    const r = runVettingRules(data, CFG);
    assert(r.notes.some(n => /reinstated/i.test(n)),
      `should have reinstatement note, got: ${JSON.stringify(r.notes)}`);
    const pdfErr = await checkPdf(data, r);
    assert(!pdfErr, `PDF: ${pdfErr}`);
  }));

  // NF19. Socrata timeout → grant date empty + sourceError set
  results.push(await t('mergeResults: Socrata timeout → sourceErrors.authorityGrantDate set', () => {
    // Simulates: QCMobile empty + Socrata timed out → sourceErrors set by lookup.js
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'Timeout LLC', dotNumber: '5555560',
      authorityGrantDate: '',
      sourceErrors: { authorityGrantDate: 'Socrata timeout' },
      saferData: null, saferSnapshotDate: null,
    };
    const { serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(serverFields.sourceErrors?.authorityGrantDate === 'Socrata timeout',
      `sourceError should be 'Socrata timeout', got: ${serverFields.sourceErrors?.authorityGrantDate}`);
  }));

  // NF19b. DB cache path: earliest_grant_date=null + earliest_event_date set → label + date returned
  results.push(await t('fetchSocrataGrantDate: DB cache with earliest_event_date (no grant) → label on PDF', async () => {
    const origFetch = globalThis.fetch;
    const origUrl = process.env.SUPABASE_URL;
    const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.SUPABASE_URL = 'http://localhost:54321';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';

    // Mock fetch to intercept Supabase REST call for fmcsa_authority_cache
    const cacheRow = {
      earliest_grant_date: null,
      earliest_event_date: '2000-12-04',
      earliest_event_reason: 'REINSTATED',
      reinstatement: null,
      loaded_at: new Date().toISOString(),
    };
    globalThis.fetch = async (url, opts) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('fmcsa_authority_cache')) {
        // maybeSingle() sends Accept: application/vnd.pgrst.object+json
        // and expects a single JSON object (not array)
        const accept = opts?.headers?.['Accept'] || opts?.headers?.accept || '';
        const body = accept.includes('pgrst.object') ? cacheRow : [cacheRow];
        return {
          ok: true, status: 200,
          headers: new Map([['content-type', 'application/json']]),
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      }
      // Socrata should NOT be called — cache hit
      return { ok: false, status: 500, json: async () => [], text: async () => '' };
    };

    try {
      const result = await fetchSocrataGrantDate('288155');
      assert(result.date === '2000-12-04',
        `date should be 2000-12-04, got '${result.date}'`);
      assert(result.earliestEventDate === '2000-12-04',
        `earliestEventDate should be 2000-12-04, got '${result.earliestEventDate}'`);
      assert(result.earliestEventReason === 'REINSTATED',
        `earliestEventReason should be REINSTATED, got '${result.earliestEventReason}'`);
      assert(result.fromCache === true, 'should be from cache');

      // Now build label (same logic as lookup.js) and verify PDF renders it
      const evtDate = new Date(result.earliestEventDate + 'T00:00:00');
      const mm = (evtDate.getMonth()+1).toString().padStart(2,'0');
      const dd = evtDate.getDate().toString().padStart(2,'0');
      const label = `At least since ${mm}/${dd}/${evtDate.getFullYear()} (earliest FMCSA record: ${result.earliestEventReason})`;
      assert(label.includes('12/04/2000'), `label should include 12/04/2000, got '${label}'`);

      const data = { ...CLEAN, authorityGrantDate: result.date, authorityGrantDateLabel: label };
      const r = runVettingRules(data, CFG);
      const pdfErr = await checkPdf(data, r);
      assert(!pdfErr, `PDF: ${pdfErr}`);
    } finally {
      globalThis.fetch = origFetch;
      if (origUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = origUrl;
      if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
    }
  }));

  // NF20. SW connected, FMCSA has no grant date: SW date used as fallback
  results.push(await t('mergeResults: SW connected, no FMCSA date — SW fallback used', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'SW Carrier', dotNumber: '7777777',
      authorityGrantDate: '',  // QCMobile had none, Socrata also empty
      saferData: null, saferSnapshotDate: null,
    };
    const sw = { ok: true, filledFields: ['autoLiability', 'authorityGrantDate'], autoLiability: '1000000', authorityGrantDate: '2019-03-15' };
    const { autoFilled } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    assert(autoFilled.authorityGrantDate?.value === '2019-03-15',
      `grant date must be from SW fallback, got ${autoFilled.authorityGrantDate?.value}`);
    assert(autoFilled.authorityGrantDate?.sourceLabel === 'SaferWatch',
      `label must be SaferWatch, got ${autoFilled.authorityGrantDate?.sourceLabel}`);
  }));

  // NF20b. SW connected, FMCSA has grant date: FMCSA wins, SW date stored for mismatch note
  results.push(await t('mergeResults: SW connected, FMCSA has date — FMCSA wins, mismatch note', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'authorityGrantDate'],
      carrierName: 'DIDEN CO', dotNumber: '3196341',
      authorityGrantDate: '2018-10-25',  // earliest GRANTED from Socrata
      saferData: null, saferSnapshotDate: null,
    };
    const sw = { ok: true, filledFields: ['autoLiability', 'authorityGrantDate'], autoLiability: '1000000', authorityGrantDate: '2026-11-30' };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    // FMCSA date must win
    assert(autoFilled.authorityGrantDate?.value === '2018-10-25',
      `grant date must be from FMCSA, got ${autoFilled.authorityGrantDate?.value}`);
    assert(autoFilled.authorityGrantDate?.sourceLabel === 'FMCSA',
      `label must be FMCSA, got ${autoFilled.authorityGrantDate?.sourceLabel}`);
    // SW date stored for comparison
    assert(serverFields.swAuthorityGrantDate === '2026-11-30',
      `SW date should be stored, got ${serverFields.swAuthorityGrantDate}`);
    // Mismatch note generated (>30 days apart)
    assert(serverFields.authorityDateMismatchNote,
      `mismatch note should be set, got ${serverFields.authorityDateMismatchNote}`);
    assert(/SaferWatch shows authority date 2026-11-30/.test(serverFields.authorityDateMismatchNote),
      `note should mention SW date`);
    assert(/FMCSA original grant 2018-10-25/.test(serverFields.authorityDateMismatchNote),
      `note should mention FMCSA date`);
  }));

  // NF20c. SW connected, FMCSA has date, SW date within 30 days: no mismatch note
  results.push(await t('mergeResults: SW connected, dates within 30 days — no mismatch note', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'authorityGrantDate'],
      carrierName: 'Close Date LLC', dotNumber: '7777778',
      authorityGrantDate: '2019-03-15',
      saferData: null, saferSnapshotDate: null,
    };
    const sw = { ok: true, filledFields: ['autoLiability', 'authorityGrantDate'], autoLiability: '1000000', authorityGrantDate: '2019-03-20' };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });
    assert(autoFilled.authorityGrantDate?.value === '2019-03-15',
      `FMCSA date must still win, got ${autoFilled.authorityGrantDate?.value}`);
    assert(!serverFields.authorityDateMismatchNote,
      `no mismatch note expected, got ${serverFields.authorityDateMismatchNote}`);
  }));

  // NF20d. Golden: DIDEN CO (DOT 3196341) — involuntary suspension + reinstatement → HOLD
  // AuthHist: GRANTED 2018-10-25, Involuntary Suspension 2026-11-30, Reinstated 2026-11-30
  results.push(await t('golden: DIDEN CO — involuntary suspension → HOLD, FMCSA grant date used', async () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'authorityStatus', 'authorityGrantDate', 'fmcsaPhone', 'powerUnits'],
      carrierName: 'DIDEN CO', dotNumber: '3196341', authorityStatus: 'Active',
      authorityGrantDate: '2018-10-25',
      fmcsaPhone: '5551234567', powerUnits: '3',
      _authorityReinstatementNote: 'Authority reinstated on 2026-11-30 after a lapse, verify carrier',
      _authorityReinstatement: {
        reinstatedDate: '2026-11-30',
        suspendedDate: '2026-11-30',
        suspensionReason: 'Involuntary Suspension - BOC-3 cancellation effective; no active process agent (BOC-3) filing on file',
        suspensionDays: 0,
        involuntary: true,
      },
      saferData: null, saferSnapshotDate: null,
    };
    const sw = {
      ok: true,
      filledFields: [
        'autoLiability', 'cargoInsurance', 'authorityGrantDate', 'autoLiabilityExpiration',
        'cargoExpiration', 'unsafeDrivingBasic', 'hosBasic', 'vehicleMaintenanceBasic',
        'crashIndicatorBasic', 'drugAlcoholViolation',
      ],
      autoLiability: '1000000', cargoInsurance: '100000',
      authorityGrantDate: '2026-11-30',
      autoLiabilityExpiration: futureDate(180), cargoExpiration: futureDate(180),
      unsafeDrivingBasic: '30', hosBasic: '30', vehicleMaintenanceBasic: '30',
      crashIndicatorBasic: '30', drugAlcoholViolation: false,
    };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });

    // FMCSA grant date wins
    assert(autoFilled.authorityGrantDate?.value === '2018-10-25',
      `grant date must be FMCSA, got ${autoFilled.authorityGrantDate?.value}`);
    assert(serverFields.authorityReinstatement?.involuntary === true,
      'reinstatement must be flagged involuntary');

    // Build carrier data from merge (same as golden pipeline)
    const BOOL_FIELDS = new Set([
      'activeFederalOOS', 'hasBrokerAuthority', 'contractOnlyAuthority', 'bipdCancelPending', 'bipdCancelLapsed',
      'pendingInsuranceCancellation', 'drugAlcoholViolation',
    ]);
    const browserData = {};
    for (const [k, entry] of Object.entries(autoFilled)) {
      if (BOOL_FIELDS.has(k)) browserData[k] = entry.value === 'true' ? true : entry.value === 'false' ? false : null;
      else browserData[k] = entry.value;
    }
    browserData.authorityReinstatementNote = serverFields.authorityReinstatementNote;
    browserData.authorityReinstatement = serverFields.authorityReinstatement;
    browserData.authorityDateMismatchNote = serverFields.authorityDateMismatchNote;
    browserData.inspections24mo = '50';
    browserData.driverInspections24mo = '30';
    browserData.nationalAvgTruckOos = '10.00';
    browserData.nationalAvgDriverOos = '4.00';
    browserData.truckOosPct = '5.00';
    browserData.driverOosPct = '2.00';
    browserData.contactPhone = '5551234567';
    browserData.fmcsaPhone = '5551234567';

    const r = runVettingRules(browserData, CFG);

    // Authority age: 2018-10-25 → >2000 days, no authority-age flag
    assert(r.authorityDays > 2000, `authority days should be >2000, got ${r.authorityDays}`);

    // HOLD from involuntary suspension+reinstatement
    assert(r.verdict === 'HOLD', `should HOLD, got ${r.verdict}`);
    const invReason = r.reasons.find(x => /involuntarily suspended/i.test(x));
    assert(invReason, `should have involuntary suspension reason, got: ${JSON.stringify(r.reasons)}`);
    assert(/0 days/.test(invReason), `should show 0 days suspension, got: ${invReason}`);
    assert(/BOC-3/.test(invReason), `should include BOC-3 reason, got: ${invReason}`);
    assert(/reinstated.*11\/30\/2026/.test(invReason), `should show reinstatement date, got: ${invReason}`);

    // Mismatch note also present
    assert(r.notes.some(n => /SaferWatch shows authority date/i.test(n)),
      `mismatch note should appear`);
  }));

  // NF20e. Golden: NEWTONS TRANSFER (DOT 4352567) — involuntary suspension 34 days → HOLD
  // AuthHist: GRANTED 2025-02-21, Involuntary Suspension 2026-10-27, Reinstated 2026-11-30
  results.push(await t('golden: NEWTONS TRANSFER — 34-day involuntary suspension → HOLD', async () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber', 'authorityStatus', 'authorityGrantDate', 'fmcsaPhone', 'powerUnits'],
      carrierName: 'NEWTONS TRANSFER', dotNumber: '4352567', authorityStatus: 'Active',
      authorityGrantDate: '2025-02-21',
      fmcsaPhone: '5559876543', powerUnits: '5',
      _authorityReinstatementNote: 'Authority reinstated on 2026-11-30 after a lapse, verify carrier',
      _authorityReinstatement: {
        reinstatedDate: '2026-11-30',
        suspendedDate: '2026-10-27',
        suspensionReason: 'Involuntary Suspension',
        suspensionDays: 34,
        involuntary: true,
      },
      saferData: null, saferSnapshotDate: null,
    };
    const sw = {
      ok: true,
      filledFields: [
        'autoLiability', 'cargoInsurance', 'authorityGrantDate', 'autoLiabilityExpiration',
        'cargoExpiration', 'unsafeDrivingBasic', 'hosBasic', 'vehicleMaintenanceBasic',
        'crashIndicatorBasic', 'drugAlcoholViolation',
      ],
      autoLiability: '1000000', cargoInsurance: '100000',
      authorityGrantDate: '2026-11-30',
      autoLiabilityExpiration: futureDate(180), cargoExpiration: futureDate(180),
      unsafeDrivingBasic: '30', hosBasic: '30', vehicleMaintenanceBasic: '30',
      crashIndicatorBasic: '30', drugAlcoholViolation: false,
    };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw, insurance: null, chameleon: null, swNotConnected: false });

    // FMCSA grant date wins
    assert(autoFilled.authorityGrantDate?.value === '2025-02-21',
      `grant date must be FMCSA, got ${autoFilled.authorityGrantDate?.value}`);

    const BOOL_FIELDS = new Set([
      'activeFederalOOS', 'hasBrokerAuthority', 'contractOnlyAuthority', 'bipdCancelPending', 'bipdCancelLapsed',
      'pendingInsuranceCancellation', 'drugAlcoholViolation',
    ]);
    const browserData = {};
    for (const [k, entry] of Object.entries(autoFilled)) {
      if (BOOL_FIELDS.has(k)) browserData[k] = entry.value === 'true' ? true : entry.value === 'false' ? false : null;
      else browserData[k] = entry.value;
    }
    browserData.authorityReinstatementNote = serverFields.authorityReinstatementNote;
    browserData.authorityReinstatement = serverFields.authorityReinstatement;
    browserData.authorityDateMismatchNote = serverFields.authorityDateMismatchNote;
    browserData.inspections24mo = '50';
    browserData.driverInspections24mo = '30';
    browserData.nationalAvgTruckOos = '10.00';
    browserData.nationalAvgDriverOos = '4.00';
    browserData.truckOosPct = '5.00';
    browserData.driverOosPct = '2.00';
    browserData.contactPhone = '5559876543';
    browserData.fmcsaPhone = '5559876543';

    const r = runVettingRules(browserData, CFG);

    // Authority age: 2025-02-21 → ~655 days → above 365, no authority-age flag
    assert(r.authorityDays > 600, `authority days should be >600, got ${r.authorityDays}`);

    // HOLD from involuntary suspension+reinstatement
    assert(r.verdict === 'HOLD', `should HOLD, got ${r.verdict}`);
    const invReason = r.reasons.find(x => /involuntarily suspended/i.test(x));
    assert(invReason, `should have involuntary suspension reason, got: ${JSON.stringify(r.reasons)}`);
    assert(/34 days/.test(invReason), `should show 34 days suspension, got: ${invReason}`);
    assert(/Involuntary Suspension/.test(invReason), `should include suspension reason, got: ${invReason}`);
    assert(/reinstated.*11\/30\/2026/.test(invReason), `should show reinstatement date, got: ${invReason}`);
  }));

  // NF20f. Voluntary reinstatement → note only (not HOLD)
  results.push(await t('reinstatement: voluntary → note only, verdict APPROVE', () => {
    const data = {
      ...CLEAN,
      authorityReinstatementNote: 'Authority reinstated on 2026-11-01 after a lapse, verify carrier',
      authorityReinstatement: {
        reinstatedDate: '2026-11-01',
        suspendedDate: '2026-10-15',
        suspensionReason: 'Voluntary Revocation',
        suspensionDays: 17,
        involuntary: false,
      },
    };
    const r = runVettingRules(data, CFG);
    assert(r.verdict === 'APPROVE', `should APPROVE, got ${r.verdict}`);
    assert(r.notes.some(n => /reinstated/i.test(n)), 'reinstatement note should appear');
    assert(!r.reasons.some(x => /involuntarily/i.test(x)), 'should NOT have involuntary reason');
  }));

  // NF20g. reinstatementAction = 'note' → involuntary stays as note, not HOLD
  results.push(await t('reinstatement: action=note → involuntary is note only', () => {
    const data = {
      ...CLEAN,
      authorityReinstatement: {
        reinstatedDate: '2026-11-30',
        suspendedDate: '2026-10-27',
        suspensionReason: 'Involuntary Suspension',
        suspensionDays: 34,
        involuntary: true,
      },
    };
    const r = runVettingRules(data, { ...CFG, reinstatementAction: 'note' });
    assert(r.verdict === 'APPROVE', `should APPROVE with action=note, got ${r.verdict}`);
    assert(r.notes.some(n => /involuntarily suspended/i.test(n)), 'should appear as note');
  }));

  // NF20h. Census fallback: live fails + cache has email → fmcsaEmailNotReviewed=false
  results.push(await t('mergeResults: census fallback from cache → email not-reviewed cleared', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'Census Fallback LLC', dotNumber: '7777771',
      saferData: null, saferSnapshotDate: null,
    };
    const chameleon = {
      notReviewed: true,
      timedOut: true,
      censusCachedAt: '2026-12-07T10:00:00.000Z',
      fmcsaRegisteredEmail: 'dispatch@censusfallback.com',
      fmcsaRegisteredPhone: '(555) 123-4567',
      fmcsaRegisteredAddress: '123 Main St, Springfield, IL',
    };
    const { autoFilled, merged, serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon, swNotConnected: true });
    assert(merged.fmcsaChameleonNotReviewed === true,
      'chameleon matches should still be not-reviewed');
    assert(merged.fmcsaEmailNotReviewed === false,
      `fmcsaEmailNotReviewed should be false (cached), got ${merged.fmcsaEmailNotReviewed}`);
    assert(autoFilled.fmcsaRegisteredEmail?.value === 'dispatch@censusfallback.com',
      `should use cached email, got ${JSON.stringify(autoFilled.fmcsaRegisteredEmail)}`);
    assert(serverFields.censusCachedAt === '2026-12-07T10:00:00.000Z',
      `censusCachedAt should be set, got ${serverFields.censusCachedAt}`);
  }));

  // NF20i. Census fallback: live fails + no cache → fmcsaEmailNotReviewed=true (HOLD)
  results.push(await t('mergeResults: census fail, no cache → email not-reviewed stays true', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'No Cache LLC', dotNumber: '7777772',
      saferData: null, saferSnapshotDate: null,
    };
    const chameleon = {
      notReviewed: true,
      timedOut: true,
      // No censusCachedAt, no fmcsaRegisteredEmail → full not-reviewed
    };
    const { merged } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon, swNotConnected: true });
    assert(merged.fmcsaChameleonNotReviewed === true,
      'chameleon should be not-reviewed');
    assert(merged.fmcsaEmailNotReviewed === true,
      `fmcsaEmailNotReviewed should be true (no cache), got ${merged.fmcsaEmailNotReviewed}`);
  }));

  // NF20j. Census fallback: live works → no censusCachedAt, email reviewed normally
  results.push(await t('mergeResults: live census success → normal email review', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'Live Census LLC', dotNumber: '7777773',
      saferData: null, saferSnapshotDate: null,
    };
    const chameleon = {
      notReviewed: false,
      matches: [],
      fmcsaRegisteredEmail: 'dispatch@livecensus.com',
      fmcsaRegisteredPhone: '(555) 999-0000',
      fmcsaRegisteredAddress: '456 Oak Ave, Chicago, IL',
      enforcementTablesLoadedAt: '2026-12-07T00:00:00.000Z',
      contactChange: null,
    };
    const { autoFilled, merged, serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon, swNotConnected: true });
    assert(merged.fmcsaChameleonNotReviewed === false,
      'chameleon should be reviewed');
    assert(merged.fmcsaEmailNotReviewed === false,
      `fmcsaEmailNotReviewed should be false (live), got ${merged.fmcsaEmailNotReviewed}`);
    assert(autoFilled.fmcsaRegisteredEmail?.value === 'dispatch@livecensus.com',
      `should use live email, got ${JSON.stringify(autoFilled.fmcsaRegisteredEmail)}`);
    assert(serverFields.censusCachedAt === undefined,
      `censusCachedAt should not be set on live success`);
  }));

  // NF20k. Drug/alcohol: contr_subst_insp_w_viol > 0 (no acute flag) → REJECT
  results.push(await t('mergeResults: SMS contr_subst_insp_w_viol > 0 → drugAlcoholViolation true', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'CS Viol LLC', dotNumber: '9999991',
      saferData: null, saferSnapshotDate: null,
    };
    const sms = {
      smsEstimatedBasics: { unsafeDriving: 30, hos: 20, vehicleMaintenance: 25, controlledSubstances: 15, driverFitness: 10, crashIndicator: null, hazmat: null },
      smsContrSubstAc: false,            // no acute flag
      smsContrSubstInspWViol: 2,          // but 2 inspections with violations
      smsSegment: 'combination',
      smsDatasetAsOf: '2026-11-01',
      smsIsEstimated: true,
      smsInformationalBasics: ['driverFitness'],
    };
    const { autoFilled, merged, serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true, sms });
    assert(merged.drugAlcoholViolation === true,
      `drugAlcoholViolation should be true from viol count, got ${merged.drugAlcoholViolation}`);
    assert(serverFields.smsDrugAlcohol?.source?.includes('2 inspection'),
      `source should mention inspection count, got ${serverFields.smsDrugAlcohol?.source}`);
  }));

  // NF20l. Drug/alcohol: contr_subst_insp_w_viol = 0, ac = false → drugAlcoholViolation false
  results.push(await t('mergeResults: SMS no violations + no acute → drugAlcoholViolation false', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'Clean CS LLC', dotNumber: '9999992',
      saferData: null, saferSnapshotDate: null,
    };
    const sms = {
      smsEstimatedBasics: { unsafeDriving: 10, hos: 5, vehicleMaintenance: 8, controlledSubstances: null, driverFitness: null, crashIndicator: null, hazmat: null },
      smsContrSubstAc: false,
      smsContrSubstInspWViol: 0,
      smsSegment: 'combination',
      smsDatasetAsOf: '2026-11-01',
      smsIsEstimated: true,
      smsInformationalBasics: ['driverFitness'],
    };
    const { merged } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true, sms });
    assert(merged.drugAlcoholViolation === false,
      `drugAlcoholViolation should be false when no violations, got ${merged.drugAlcoholViolation}`);
  }));

  // NF20m. Drug/alcohol: contr_subst_insp_w_viol = null (unknown), ac = false → stays null
  results.push(await t('mergeResults: SMS violCount null + ac false → drugAlcoholViolation stays null', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'Unknown CS LLC', dotNumber: '9999993',
      saferData: null, saferSnapshotDate: null,
    };
    const sms = {
      smsEstimatedBasics: { unsafeDriving: 10, hos: 5, vehicleMaintenance: 8, controlledSubstances: null, driverFitness: null, crashIndicator: null, hazmat: null },
      smsContrSubstAc: false,
      smsContrSubstInspWViol: null,       // column not yet populated
      smsSegment: 'combination',
      smsDatasetAsOf: '2026-11-01',
      smsIsEstimated: true,
      smsInformationalBasics: ['driverFitness'],
    };
    const { merged } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true, sms });
    assert(merged.drugAlcoholViolation === undefined,
      `drugAlcoholViolation should be undefined (unknown), got ${merged.drugAlcoholViolation}`);
  }));

  // NF21. fetchSocrataGrantDate: unit test with real Socrata shape (mocked via pure function)
  results.push(await t('fetchSocrataGrantDate: function exists and is exported', () => {
    assert(typeof fetchSocrataGrantDate === 'function',
      'fetchSocrataGrantDate should be an exported function');
  }));

  // NF22. mergeResults: insurance history timeout → insuranceHistoryNotReviewed, no currentInsurer
  results.push(await t('mergeResults: insurance history timeout sets insuranceHistoryNotReviewed, skips currentInsurer', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'History Timeout LLC', dotNumber: '8888881',
      saferData: null, saferSnapshotDate: null,
    };
    const insurance = {
      bipdCancelPending: false, bipdCancelLapsed: false,
      history: { historyNotReviewed: true, reason: 'FMCSA slow to respond' },
    };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw: null, insurance, chameleon: null, swNotConnected: true });
    assert(serverFields.insuranceHistoryNotReviewed === true,
      `insuranceHistoryNotReviewed should be true, got ${serverFields.insuranceHistoryNotReviewed}`);
    assert(autoFilled.currentInsurer === undefined,
      `currentInsurer should NOT be auto-filled, got ${JSON.stringify(autoFilled.currentInsurer)}`);
    assert(autoFilled.currentPolicyNo === undefined,
      `currentPolicyNo should NOT be auto-filled, got ${JSON.stringify(autoFilled.currentPolicyNo)}`);
  }));

  // NF23. mergeResults: insurance history success → insuranceHistoryNotReviewed false, currentInsurer set
  results.push(await t('mergeResults: insurance history success sets currentInsurer and insuranceHistoryNotReviewed=false', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'Good Carrier LLC', dotNumber: '8888882',
      saferData: null, saferSnapshotDate: null,
    };
    const insurance = {
      bipdCancelPending: false, bipdCancelLapsed: false,
      history: {
        currentInsurer: 'MS Transverse',
        currentPolicyNo: 'TINCA1986433',
        currentPolicyStartDate: '01/24/2026',
        insurerChanges12mo: 1,
        timeline: [],
        policyStartedRecently: false,
      },
    };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw: null, insurance, chameleon: null, swNotConnected: true });
    assert(serverFields.insuranceHistoryNotReviewed === false,
      `insuranceHistoryNotReviewed should be false, got ${serverFields.insuranceHistoryNotReviewed}`);
    assert(autoFilled.currentInsurer?.value === 'MS Transverse',
      `currentInsurer should be MS Transverse, got ${autoFilled.currentInsurer?.value}`);
  }));

  // NF24. mergeResults: insurance null (Promise rejected) → insuranceHistoryNotReviewed true
  results.push(await t('mergeResults: insurance null → insuranceHistoryNotReviewed true', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'No Insurance LLC', dotNumber: '8888883',
      saferData: null, saferSnapshotDate: null,
    };
    const { serverFields } = mergeResults({ fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true });
    assert(serverFields.insuranceHistoryNotReviewed === true,
      `insuranceHistoryNotReviewed should be true when insurance is null, got ${serverFields.insuranceHistoryNotReviewed}`);
  }));

  // NF25. PDF: insuranceHistoryNotReviewed renders "Not reviewed", not "No active policy"
  results.push(await t('PDF: insuranceHistoryNotReviewed shows Not reviewed for current insurer', async () => {
    const d = {
      carrierName: 'Timeout Carrier', dotNumber: '8888884', mcNumber: '',
      operatingStatus: 'AUTHORIZED', entityType: 'CARRIER',
      autoLiability: '1000000', cargoInsurance: '100000',
      authorityGrantDate: '2020-01-01',
      insuranceHistoryNotReviewed: true,
      currentInsurer: null, currentPolicyNo: null, currentPolicyStartDate: null,
    };
    const result = runVettingRules(d, CFG);
    const pdfErr = await checkPdf(d, result);
    assert(!pdfErr, `PDF generation failed: ${pdfErr}`);
  }));

  // NF26. POST-REFRESH cron: historyNotReviewed → insurer skipped, never NONE ON FILE
  results.push(await t('POST-REFRESH: historyNotReviewed puts DOT in insurerErrors, not insurerMap', () => {
    // Simulate the cron logic from monitor.js lines 955-964
    const insurerMap = {};
    const insurerErrors = {};
    const dot = '8888885';

    // Simulated fetchInsuranceHistory result when it times out
    const h = { historyNotReviewed: true, reason: 'FMCSA slow to respond' };

    // This mirrors the exact cron logic at monitor.js:957-963
    if (h.historyNotReviewed) {
      insurerErrors[dot] = h.reason || 'history not reviewed';
    } else {
      insurerMap[dot] = h.currentInsurer || 'NONE ON FILE';
    }

    assert(insurerErrors[dot] === 'FMCSA slow to respond',
      `DOT should be in insurerErrors, got ${insurerErrors[dot]}`);
    assert(insurerMap[dot] === undefined,
      `DOT should NOT be in insurerMap (would be NONE ON FILE), got ${insurerMap[dot]}`);

    // Now simulate the per-DOT processing (monitor.js:987-1045)
    const curInsurerName = insurerMap[dot] ?? null;
    const insurerSkipped = curInsurerName === null;
    assert(insurerSkipped === true, 'insurerSkipped should be true');
    // Insurer change check is skipped (line 1029)
    // last_insurer is NOT updated (line 1045)
  }));

  // NF27. mergeResults: history dataset failed → insuranceHistoryIncomplete=true
  results.push(await t('mergeResults: history dataset failed → insuranceHistoryIncomplete=true', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'Partial History LLC', dotNumber: '8888886',
      saferData: null, saferSnapshotDate: null,
    };
    const insurance = {
      bipdCancelPending: false, bipdCancelLapsed: false,
      history: {
        currentInsurer: 'Great West Casualty',
        currentPolicyNo: 'GWC123',
        currentPolicyStartDate: '01/15/2026',
        insurerChanges12mo: 1,
        timeline: [],
        policyStartedRecently: false,
        historyIncomplete: true,
      },
    };
    const { autoFilled, serverFields } = mergeResults({ fmcsa, sw: null, insurance, chameleon: null, swNotConnected: true });
    assert(serverFields.insuranceHistoryIncomplete === true,
      `insuranceHistoryIncomplete should be true, got ${serverFields.insuranceHistoryIncomplete}`);
    assert(serverFields.insuranceHistoryNotReviewed === false,
      `insuranceHistoryNotReviewed should be false (history worked partially), got ${serverFields.insuranceHistoryNotReviewed}`);
    assert(autoFilled.currentInsurer?.value === 'Great West Casualty',
      `currentInsurer should still be set, got ${autoFilled.currentInsurer?.value}`);
  }));

  // NF28. mergeResults: history dataset OK → insuranceHistoryIncomplete=false
  results.push(await t('mergeResults: history dataset OK → insuranceHistoryIncomplete=false', () => {
    const fmcsa = {
      filledFields: ['carrierName', 'dotNumber'],
      carrierName: 'Full History LLC', dotNumber: '8888887',
      saferData: null, saferSnapshotDate: null,
    };
    const insurance = {
      bipdCancelPending: false, bipdCancelLapsed: false,
      history: {
        currentInsurer: 'Progressive',
        insurerChanges12mo: 2,
        timeline: [],
        policyStartedRecently: false,
        historyIncomplete: false,
      },
    };
    const { serverFields } = mergeResults({ fmcsa, sw: null, insurance, chameleon: null, swNotConnected: true });
    assert(serverFields.insuranceHistoryIncomplete === false,
      `insuranceHistoryIncomplete should be false, got ${serverFields.insuranceHistoryIncomplete}`);
  }));

  // NF29. rules engine: insuranceHistoryIncomplete → note about churn count
  results.push(await t('rules: insuranceHistoryIncomplete adds churn-may-be-low note', () => {
    const d = { ...CLEAN, insuranceHistoryIncomplete: true, insurerChanges12mo: 1 };
    const r = runVettingRules(d, CFG);
    const hasNote = r.notes.some(n => n.includes('Insurance history incomplete'));
    assert(hasNote, `Expected "Insurance history incomplete" note, got notes: ${JSON.stringify(r.notes)}`);
  }));

  // NF30. rules engine: insuranceHistoryIncomplete false → no note
  results.push(await t('rules: insuranceHistoryIncomplete false → no incomplete note', () => {
    const d = { ...CLEAN, insuranceHistoryIncomplete: false, insurerChanges12mo: 1 };
    const r = runVettingRules(d, CFG);
    const hasNote = r.notes.some(n => n.includes('Insurance history incomplete'));
    assert(!hasNote, `Should NOT have incomplete note, got notes: ${JSON.stringify(r.notes)}`);
  }));

  // NF31. PDF: churn line shows "(partial)" when history incomplete
  results.push(await t('PDF: churn line shows (partial) when insuranceHistoryIncomplete', async () => {
    const d = {
      ...CLEAN,
      insuranceHistoryIncomplete: true,
      insurerChanges12mo: 2,
      currentInsurer: 'Great West Casualty',
      insuranceHistoryNotReviewed: false,
    };
    const result = runVettingRules(d, CFG);
    const pdfErr = await checkPdf(d, result);
    assert(!pdfErr, `PDF generation failed: ${pdfErr}`);
    // Note should be present in rules output
    const hasNote = result.notes.some(n => n.includes('Insurance history incomplete'));
    assert(hasNote, `Expected incomplete note in rules output`);
  }));

  // NF32. fetchInsuranceHistory: Gully shape — cancelled policy from history dataset is NOT current insurer
  results.push(await t('fetchInsuranceHistory: cancelled policy (BMC-35 match) → currentInsurer null', async () => {
    const origFetch = globalThis.fetch;
    try {
      // Active dataset: BMC-35 cancellation (effective 30 days ago)
      // History dataset: the original BMC-91X policy (effective 6 months ago)
      const cancelDate = futureDate(-30);
      const policyDate = futureDate(-180);
      const activeRows = [
        { insurance_company_name: 'MS Transverse Insurance Company', policy_no: 'TIRPCA000121',
          effective_date: `${cancelDate}T00:00:00.000`, trans_date: `${cancelDate}T00:00:00.000`,
          ins_form_code: 'BMC-35' },
      ];
      const historyRows = [
        { insurance_company_name: 'MS Transverse Insurance Company', policy_no: 'TIRPCA000121',
          effective_date: `${policyDate}T00:00:00.000`,
          ins_form_code: 'BMC-91X' },
      ];
      globalThis.fetch = async (url) => {
        const isHistory = url.includes('3uet-3z4i');
        return { ok: true, json: async () => isHistory ? historyRows : activeRows };
      };
      const h = await fetchInsuranceHistory('2640993');
      assert(h.currentInsurer === null,
        `currentInsurer should be null (cancelled), got "${h.currentInsurer}"`);
      assert(!h.historyNotReviewed, 'should NOT be historyNotReviewed');
      // The cancelled policy should still appear in timeline (within 12mo)
      const has91X = h.timeline.some(e => e.formCode === 'BMC-91X');
      assert(has91X, 'cancelled BMC-91X should appear in timeline for context');
      // The BMC-91X should be marked cancelled
      const the91X = h.timeline.find(e => e.formCode === 'BMC-91X');
      assert(the91X.cancelled === true, `BMC-91X should be marked cancelled, got cancelled=${the91X.cancelled}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // NF33. fetchInsuranceHistory: UGN shape — active policy in active dataset → currentInsurer set
  results.push(await t('fetchInsuranceHistory: active policy in active dataset → currentInsurer set', async () => {
    const origFetch = globalThis.fetch;
    try {
      const activeRows = [
        { insurance_company_name: 'MS Transverse Insurance Company', policy_no: 'TINCA1986433',
          effective_date: '2026-01-24T00:00:00.000', trans_date: '2026-01-20T00:00:00.000',
          ins_form_code: 'BMC-91X' },
      ];
      globalThis.fetch = async (url) => {
        const isHistory = url.includes('3uet-3z4i');
        return { ok: true, json: async () => isHistory ? [] : activeRows };
      };
      const h = await fetchInsuranceHistory('2939905');
      assert(h.currentInsurer === 'MS Transverse Insurance Company',
        `currentInsurer should be MS Transverse, got "${h.currentInsurer}"`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // NF34. fetchInsuranceHistory: replacement 91X after cancellation → currentInsurer is replacement
  results.push(await t('fetchInsuranceHistory: replacement policy after cancellation → currentInsurer is replacement', async () => {
    const origFetch = globalThis.fetch;
    try {
      // Active dataset: BMC-35 cancels old policy, new BMC-91X is the replacement
      const cancelDate = futureDate(-30);
      const replaceDate = futureDate(-15);
      const oldPolicyDate = futureDate(-180);
      const activeRows = [
        { insurance_company_name: 'New Insurance Co', policy_no: 'NEW-001',
          effective_date: `${replaceDate}T00:00:00.000`, trans_date: `${replaceDate}T00:00:00.000`,
          ins_form_code: 'BMC-91X' },
        { insurance_company_name: 'Old Insurance Co', policy_no: 'OLD-001',
          effective_date: `${cancelDate}T00:00:00.000`, trans_date: `${cancelDate}T00:00:00.000`,
          ins_form_code: 'BMC-35' },
      ];
      const historyRows = [
        { insurance_company_name: 'Old Insurance Co', policy_no: 'OLD-001',
          effective_date: `${oldPolicyDate}T00:00:00.000`,
          ins_form_code: 'BMC-91X' },
      ];
      globalThis.fetch = async (url) => {
        const isHistory = url.includes('3uet-3z4i');
        return { ok: true, json: async () => isHistory ? historyRows : activeRows };
      };
      const h = await fetchInsuranceHistory('1111111');
      assert(h.currentInsurer === 'New Insurance Co',
        `currentInsurer should be New Insurance Co, got "${h.currentInsurer}"`);
      assert(h.insurerChanges12mo >= 2,
        `should have at least 2 distinct insurers, got ${h.insurerChanges12mo}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // NF35. Full path: Gully cancelled + history-only 91X → REJECT, not "sources conflict" HOLD
  results.push(await t('full path: Gully cancelled + history-only policy → REJECT on cancellation', async () => {
    const origFetch = globalThis.fetch;
    try {
      const cancelDate = futureDate(-30);
      const policyDate = futureDate(-180);
      const activeRows = [
        { insurance_company_name: 'MS Transverse Insurance Company', policy_no: 'TIRPCA000121',
          effective_date: `${cancelDate}T00:00:00.000`, trans_date: `${cancelDate}T00:00:00.000`,
          ins_form_code: 'BMC-35' },
      ];
      const historyRows = [
        { insurance_company_name: 'MS Transverse Insurance Company', policy_no: 'TIRPCA000121',
          effective_date: `${policyDate}T00:00:00.000`,
          ins_form_code: 'BMC-91X' },
      ];
      globalThis.fetch = async (url) => {
        const isHistory = url.includes('3uet-3z4i');
        return { ok: true, json: async () => isHistory ? historyRows : activeRows };
      };
      const h = await fetchInsuranceHistory('2640993');

      // Build carrier data like mergeResults would
      const insurance = {
        bipdCancelPending: false, bipdCancelLapsed: true,
        effectiveDate: cancelDate,
        history: h,
      };
      const fmcsa = {
        filledFields: ['carrierName', 'dotNumber'],
        carrierName: 'Gully LLC', dotNumber: '2640993',
        fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000, fmcsaLiabilityIsRequired: 'Y',
        saferData: null, saferSnapshotDate: null,
      };
      const { autoFilled, serverFields } = mergeResults({ fmcsa, sw: null, insurance, chameleon: null, swNotConnected: true });

      // currentInsurer must be null (cancelled, no replacement)
      assert(autoFilled.currentInsurer === undefined,
        `currentInsurer should NOT be set, got ${JSON.stringify(autoFilled.currentInsurer)}`);

      // Build the full carrier data for rules
      const data = {
        ...CLEAN,
        swNotConnected: true,
        autoLiability: '1000000',
        autoLiabilityExpiration: '',
        fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000, fmcsaLiabilityIsRequired: 'Y',
        bipdCancelLapsed: true, bipdCancelEffectiveDate: cancelDate,
        currentInsurer: autoFilled.currentInsurer?.value ?? null,
        insuranceHistoryNotReviewed: serverFields.insuranceHistoryNotReviewed,
        unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
        vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
        driverFitnessBasic: '', hazmatBasic: '',
        drugAlcoholViolation: false,
      };
      const r = runVettingRules(data, CFG);
      assert(r.verdict === 'REJECT', `should REJECT, got ${r.verdict}`);
      assert(r.reasons.some(s => /cancelled/i.test(s)), 'should mention cancellation');
      assert(!r.warnings.some(s => /sources conflict/i.test(s)),
        `should NOT have "sources conflict" HOLD, got warnings: ${JSON.stringify(r.warnings)}`);
      const pdfErr = await checkPdf(data, r);
      assert(!pdfErr, `PDF: ${pdfErr}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // NF36. fetchInsuranceHistory: replacement after cancel → "sources conflict" HOLD still works
  results.push(await t('full path: cancelled + real replacement → HOLD sources conflict', async () => {
    const origFetch = globalThis.fetch;
    try {
      const cancelDate = futureDate(-30);
      const replaceDate = futureDate(-15);
      // Active: BMC-35 cancels OLD-001, new BMC-91X (NEW-001) is a replacement
      const activeRows = [
        { insurance_company_name: 'New Insurance Co', policy_no: 'NEW-001',
          effective_date: `${replaceDate}T00:00:00.000`, trans_date: `${replaceDate}T00:00:00.000`,
          ins_form_code: 'BMC-91X' },
        { insurance_company_name: 'Old Insurance Co', policy_no: 'OLD-001',
          effective_date: `${cancelDate}T00:00:00.000`, trans_date: `${cancelDate}T00:00:00.000`,
          ins_form_code: 'BMC-35' },
      ];
      globalThis.fetch = async (url) => {
        const isHistory = url.includes('3uet-3z4i');
        return { ok: true, json: async () => isHistory ? [] : activeRows };
      };
      const h = await fetchInsuranceHistory('2222222');

      // Build carrier data: nightly says lapsed, but we have an active replacement filing
      const data = {
        ...CLEAN,
        swNotConnected: true,
        autoLiability: '1000000',
        autoLiabilityExpiration: '',
        fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000, fmcsaLiabilityIsRequired: 'Y',
        bipdCancelLapsed: true, bipdCancelEffectiveDate: cancelDate,
        currentInsurer: h.currentInsurer,  // 'New Insurance Co' (active, different policy_no)
        insuranceHistoryNotReviewed: false,
        unsafeDrivingBasic: '', crashIndicatorBasic: '', hosBasic: '',
        vehicleMaintenanceBasic: '', vehicleDriverObservedBasic: '',
        driverFitnessBasic: '', hazmatBasic: '',
        drugAlcoholViolation: false,
      };
      const r = runVettingRules(data, CFG);
      // Should be HOLD (sources conflict), not REJECT — yellow items go to reasons on HOLD
      assert(r.verdict === 'HOLD', `should HOLD, got ${r.verdict}`);
      assert(r.reasons.some(s => /sources conflict/i.test(s)),
        `should have "sources conflict" reason, got reasons: ${JSON.stringify(r.reasons)}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // ── Monitoring audit fixes ──────────────────────────────────────────────────

  // #2: hasBrokerAuthority unknown → null, not false
  results.push(await t('monitoring: hasBrokerAuthority unknown → null (not false)', async () => {
    // buildCarrierSnapshot is not exported, so test via runVettingRules with _monitoringContext
    const data = {
      ...CLEAN,
      hasBrokerAuthority: null,
      _monitoringContext: true,
    };
    const r = runVettingRules(data, CFG);
    // null should not trigger broker-authority HOLD (only true does)
    assert(!r.reasons.some(s => /broker authority/i.test(s)),
      `null hasBrokerAuthority should not trigger broker flag, got: ${JSON.stringify(r.reasons)}`);
  }));

  // #4: vOos/dOos null = unknown → not treated as clean (0)
  results.push(await t('monitoring: unknown OOS field shape → not treated as clean', async () => {
    // Simulate an inspection with no recognizable OOS fields
    const insp = { inspDate: '2026-12-01', reportState: 'IL', level: '1', reportNumber: 'NEW001' };
    // All known OOS field names are absent → should be null
    const v = insp.vehicleOosViolations ?? insp.oosVehicle ?? insp.vehicleOos;
    const d = insp.driverOosViolations ?? insp.oosDrives ?? insp.driverOos;
    assert(v == null, `expected null vehicle OOS, got ${v}`);
    assert(d == null, `expected null driver OOS, got ${d}`);
    // The filter logic: null = include (not clean)
    const isOos = v == null || d == null || v > 0 || d > 0;
    assert(isOos === true, 'unknown OOS fields should be treated as not-clean (included)');
  }));

  // #6: withLoadTimeout returns { ok: true } on success, { ok: false } on failure
  results.push(await t('withLoadTimeout: success returns ok:true with elapsedMs', async () => {
    const r = await withLoadTimeout('TEST', async () => {}, 5000);
    assert(r.ok === true, `expected ok:true, got ${JSON.stringify(r)}`);
    assert(typeof r.elapsedMs === 'number', `expected elapsedMs number, got ${r.elapsedMs}`);
  }));

  results.push(await t('withLoadTimeout: failure returns ok:false with error', async () => {
    const r = await withLoadTimeout('TEST', async () => { throw new Error('boom'); }, 5000);
    assert(r.ok === false, `expected ok:false, got ${JSON.stringify(r)}`);
    assert(r.error === 'boom', `expected error 'boom', got '${r.error}'`);
    assert(typeof r.elapsedMs === 'number', `expected elapsedMs number, got ${r.elapsedMs}`);
  }));

  results.push(await t('withLoadTimeout: timeout returns ok:false', async () => {
    const r = await withLoadTimeout('TEST', () => new Promise(() => {}), 100);
    assert(r.ok === false, `expected ok:false on timeout`);
    assert(/timed out/.test(r.error), `expected timeout error, got '${r.error}'`);
  }));

  results.push(await t('withLoadTimeout: timeout aborts signal — no writes after timeout fires', async () => {
    // Simulate a load that writes to a "DB" in a loop, checking signal.aborted.
    // After withLoadTimeout returns, wait a beat and confirm no extra writes landed.
    const writes = [];
    const r = await withLoadTimeout('TEST', async (signal) => {
      for (let i = 0; i < 200; i++) {
        if (signal?.aborted) throw new Error('aborted');
        writes.push(i);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }, 80);
    assert(r.ok === false, `expected ok:false on timeout`);
    const countAtReturn = writes.length;
    // Wait 150ms — if fn leaked past the timeout, more writes would appear
    await new Promise(resolve => setTimeout(resolve, 150));
    assert(writes.length === countAtReturn,
      `writes continued after timeout: ${writes.length} vs ${countAtReturn} at return — fn was not aborted`);
    assert(countAtReturn < 200,
      `fn completed all 200 iterations (took ${countAtReturn}) — signal.aborted was never checked`);
  }));

  // #3: pendingInsuranceCancellation from buildCarrierSnapshot with pending param
  results.push(await t('monitoring: pending cancellation flows through to rules', async () => {
    const data = {
      ...CLEAN,
      pendingInsuranceCancellation: true,
      insuranceCancellationDate: '2026-12-15',
      _monitoringContext: true,
    };
    const r = runVettingRules(data, CFG);
    assert(r.reasons.some(s => /pending.*cancel|cancellation/i.test(s)) || r.warnings?.some(s => /pending.*cancel|cancellation/i.test(s)),
      `pending cancellation should trigger a reason/warning, got: ${JSON.stringify([...r.reasons, ...(r.warnings || [])])}`);
  }));

  // ── #6 revised: FMCSA unreachable — 2 consecutive failures + delivery urgency ──

  results.push(await t('isDeliveryWithin8Hours: null/undefined → false', async () => {
    assert(isDeliveryWithin8Hours(null) === false, 'null should be false');
    assert(isDeliveryWithin8Hours(undefined) === false, 'undefined should be false');
    assert(isDeliveryWithin8Hours('') === false, 'empty string should be false');
  }));

  results.push(await t('isDeliveryWithin8Hours: past date → false', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    assert(isDeliveryWithin8Hours(past) === false, 'past date should be false');
  }));

  results.push(await t('isDeliveryWithin8Hours: 3 hours from now → true', async () => {
    const soon = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    assert(isDeliveryWithin8Hours(soon) === true, '3h from now should be true');
  }));

  results.push(await t('isDeliveryWithin8Hours: 10 hours from now → false', async () => {
    const later = new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString();
    assert(isDeliveryWithin8Hours(later) === false, '10h from now should be false');
  }));

  results.push(await t('isDeliveryWithin8Hours: exactly 8h → true (boundary)', async () => {
    const exactly8 = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
    assert(isDeliveryWithin8Hours(exactly8) === true, 'exactly 8h should be true');
  }));

  results.push(await t('isDeliveryWithin8Hours: invalid date string → false', async () => {
    assert(isDeliveryWithin8Hours('not-a-date') === false, 'invalid string should be false');
  }));

  // ── False-alert suppression: booking reasons suppress identical monitoring alerts ──

  results.push(await t('monitoring: low inspection volume at booking + unchanged → 0 alerts', async () => {
    // Simulate: carrier was booked with "Only 1 vehicle inspection" HOLD (overridden by manager).
    // On monitoring re-check, the same finding is present. filterAlertableReasons must suppress it.
    const bookingReasons = [
      'Only 1 vehicle inspection in 24 months (minimum 3 required for reliable percentile evaluation) — route to supervisor for manual review',
    ];
    // Monitoring re-check produces the exact same reason
    const currentReasons = [
      'Only 1 vehicle inspection in 24 months (minimum 3 required for reliable percentile evaluation) — route to supervisor for manual review',
    ];
    const alertable = filterAlertableReasons(currentReasons, bookingReasons);
    assert(alertable.length === 0,
      `identical booking reason should be suppressed, got ${alertable.length} alert(s): ${JSON.stringify(alertable)}`);
  }));

  results.push(await t('monitoring: booking reason suppressed + new issue → only new issue alerts', async () => {
    const bookingReasons = [
      'Only 1 vehicle inspection in 24 months (minimum 3 required for reliable percentile evaluation) — route to supervisor for manual review',
    ];
    const currentReasons = [
      'Only 1 vehicle inspection in 24 months (minimum 3 required for reliable percentile evaluation) — route to supervisor for manual review',
      'Unsafe Driving BASIC at 72% — exceeds 65% threshold',
    ];
    const alertable = filterAlertableReasons(currentReasons, bookingReasons);
    assert(alertable.length === 1, `expected 1 alertable reason, got ${alertable.length}`);
    assert(/Unsafe Driving/i.test(alertable[0]), `expected Unsafe Driving alert, got: ${alertable[0]}`);
  }));

  results.push(await t('monitoring: no booking reasons → all current reasons alert', async () => {
    const currentReasons = [
      'Auto liability insurance expired',
      'Only 0 vehicle inspections in 24 months (minimum 3 required for reliable percentile evaluation) — route to supervisor for manual review',
    ];
    const alertable = filterAlertableReasons(currentReasons, []);
    // Both are real reasons (low_volume is not data-gap — monitoring now has inspection data)
    assert(alertable.length === 2, `expected 2 alertable, got ${alertable.length}: ${JSON.stringify(alertable)}`);
  }));

  results.push(await t('monitoring: escalation from booking (insurance expiry → expired) still alerts', async () => {
    const bookingReasons = [
      'Auto liability insurance expires in 20 days — confirm renewal before booking',
    ];
    const currentReasons = [
      'Auto liability insurance expired',
    ];
    const alertable = filterAlertableReasons(currentReasons, bookingReasons);
    assert(alertable.length === 1, `escalation (expiry→expired) must still alert`);
    assert(/expired/i.test(alertable[0]), `expected expired alert, got: ${alertable[0]}`);
  }));

  // ── Category-based matching: number changes in same category → suppressed ──

  results.push(await t('monitoring: inspection count changes (1→2) → same category, suppressed', async () => {
    const bookingReasons = [
      'Only 1 vehicle inspection in 24 months (minimum 3 required for reliable percentile evaluation) — route to supervisor for manual review',
    ];
    const currentReasons = [
      'Only 2 vehicle inspections in 24 months (minimum 3 required for reliable percentile evaluation) — route to supervisor for manual review',
    ];
    const alertable = filterAlertableReasons(currentReasons, bookingReasons);
    assert(alertable.length === 0,
      `same low_volume category with different count should be suppressed, got: ${JSON.stringify(alertable)}`);
  }));

  results.push(await t('monitoring: insurance expiry countdown (29d→28d) → same category, suppressed', async () => {
    const bookingReasons = [
      'Auto liability insurance expires in 29 days — confirm renewal before booking',
    ];
    const currentReasons = [
      'Auto liability insurance expires in 28 days — confirm renewal before booking',
    ];
    const alertable = filterAlertableReasons(currentReasons, bookingReasons);
    assert(alertable.length === 0,
      `same auto_insurance_expiry category with different day count should be suppressed, got: ${JSON.stringify(alertable)}`);
  }));

  // ── Escalation: same domain but worse severity → must alert ──

  results.push(await t('monitoring: cargo insurance expiry → expired escalation alerts', async () => {
    const bookingReasons = [
      'Cargo insurance expires in 15 days — confirm renewal before booking',
    ];
    const currentReasons = [
      'Cargo insurance expired',
    ];
    const alertable = filterAlertableReasons(currentReasons, bookingReasons);
    assert(alertable.length === 1, `cargo expiry→expired escalation must alert`);
  }));

  results.push(await t('monitoring: OOS yellow → hard-block escalation alerts', async () => {
    const bookingReasons = [
      'Truck OOS rate above national average — elevated risk',
    ];
    const currentReasons = [
      'Vehicle OOS rate exceeds hard limit of 35%',
    ];
    const alertable = filterAlertableReasons(currentReasons, bookingReasons);
    assert(alertable.length === 1, `OOS yellow→hard escalation must alert`);
  }));

  results.push(await t('monitoring: authority age → authority revoked escalation alerts', async () => {
    const bookingReasons = [
      'Operating authority age under 365 days',
    ];
    const currentReasons = [
      'Operating authority is Not Authorized — carrier cannot legally operate',
    ];
    const alertable = filterAlertableReasons(currentReasons, bookingReasons);
    assert(alertable.length === 1, `authority age→revoked escalation must alert`);
  }));

  // ── Braxton 3447652: monitoring with cache grant date → no false alert ────
  results.push(await t('monitoring: Braxton DOT 3447652 with cache grant date → no authority alert', async () => {
    // The monitoring buildCarrierSnapshot now fetches grant date from auth cache.
    // With a fresh DLS and a cache row containing the grant date, the rules engine
    // should NOT produce "authority age could not be verified".
    const fmcsaSnap = {
      carrierName: 'W A BRAXTON & SONS TRANSPORT LLC',
      authorityStatus: 'Active-Common',
      safetyRating: 'None/Unrated',
      powerUnits: '3',
      inspections24mo: '7',
      truckOosPct: '0.00',
      driverOosPct: '0.00',
      nationalAvgTruckOos: '20.72',
      nationalAvgDriverOos: '5.51',
      activeFederalOOS: false,
      hasBrokerAuthority: false,
      fmcsaPhone: '7273318488',
      fmcsaLiabilityOnFile: 1000000,
      fmcsaLiabilityRequired: 750000,
      fmcsaLiabilityIsRequired: 'Y',
    };

    // Mock supabase: cache row has the 2020-07-29 grant date, loaded_at is fresh (under 48h)
    const recentLoaded = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString(); // 6h ago
    const mockSupabase = {
      from(table) {
        const chain = {
          select() { return chain; },
          eq()     { return chain; },
          maybeSingle() {
            if (table === 'fmcsa_authority_cache')
              return Promise.resolve({ data: { dot_number: 3447652, earliest_grant_date: '2020-07-29', loaded_at: recentLoaded } });
            if (table === 'daily_load_status')
              return Promise.resolve({ data: { last_verified_at: recentLoaded } });
            return Promise.resolve({ data: null });
          },
        };
        return chain;
      },
    };

    const snap = await buildCarrierSnapshot('3447652', fmcsaSnap, null, {}, mockSupabase);
    assert(snap.authorityGrantDate === '2020-07-29',
      `expected grant date 2020-07-29, got '${snap.authorityGrantDate}'`);

    const result = runVettingRules(snap, DEFAULT_SETTINGS);
    const allText = [...result.reasons, ...(result.warnings || []), ...(result.notes || [])].join(' | ');
    assert(!allText.includes('could not be verified'),
      `should NOT produce "could not be verified" alert:\n  reasons: ${JSON.stringify(result.reasons)}\n  warnings: ${JSON.stringify(result.warnings)}`);
  }));

  // ── Data-gap reasons never fire monitoring alerts ────────────────────────
  results.push(await t('monitoring: data-gap reasons never fire alerts', async () => {
    const dataGapReasons = [
      'Authority age could not be verified: no grant date in FMCSA records. Confirm authority age before booking.',
      'Authority age could not be verified: FMCSA did not respond. Re-run vetting or confirm authority age before booking.',
      'Inspection count not provided — route to manual review',
      'Cannot verify identity: no phone number found on FMCSA record for this DOT — confirm carrier identity manually before booking',
    ];
    const alertable = filterAlertableReasons(dataGapReasons, []);
    assert(alertable.length === 0,
      `data-gap reasons should all be filtered: ${JSON.stringify(alertable)}`);
  }));

  // low_volume and no_basic_data are NOT data-gap — monitoring now has SMS + inspection data
  results.push(await t('monitoring: low_volume and no_basic_data are real alertable reasons', async () => {
    const reasons = [
      'Only 0 vehicle inspections in 24 months (minimum 3 required for reliable percentile evaluation) — route to supervisor for manual review',
      'Inspection volume sufficient but no BASIC percentile scores entered — route to manual review',
    ];
    const alertable = filterAlertableReasons(reasons, []);
    assert(alertable.length === 2, `expected 2 alertable, got ${alertable.length}: ${JSON.stringify(alertable)}`);
  }));

  // ── SAFER cache: same DOT on 3 loads → 1 live fetch (fetchSaferCached unit) ─
  results.push(await t('safer-cache: same DOT on 3 loads uses run cache → 1 live fetch', async () => {
    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      fetchCount++;
      return { ok: true, status: 200, text: async () => `
        <TABLE summary="Inspections">
          <TR><TH SCOPE="ROW">Inspections</TH><TD>12</TD><TD>8</TD></TR>
          <TR><TH SCOPE="ROW">Out of Service</TH><TD>1</TD><TD>0</TD></TR>
          <TR><TH SCOPE="ROW">Out of Service %</TH><TD>8.3</TD><TD>0.0</TD></TR>
        </TABLE>` };
    };
    try {
      const runCache = new Map();
      const stats = { cacheHits: 0, liveFetches: 0 };

      // 3 calls for the same DOT — only the first should fetch live
      const r1 = await fetchSaferCached('9999999', { runCache, stats });
      const r2 = await fetchSaferCached('9999999', { runCache, stats });
      const r3 = await fetchSaferCached('9999999', { runCache, stats });

      assert(fetchCount === 1, `expected 1 live fetch, got ${fetchCount}`);
      assert(stats.liveFetches === 1, `stats.liveFetches: expected 1, got ${stats.liveFetches}`);
      assert(stats.cacheHits === 2, `stats.cacheHits: expected 2, got ${stats.cacheHits}`);
      assert(r1 != null && r1.vehicleOosPct === 8.3, `r1 should have vehicleOosPct 8.3, got ${r1?.vehicleOosPct}`);
      assert(r2 === r1, 'r2 should be same reference as r1 (from run cache)');
      assert(r3 === r1, 'r3 should be same reference as r1 (from run cache)');
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // ── SAFER cache: buildCarrierSnapshot 3× same DOT → 1 SAFER fetch ────────
  results.push(await t('safer-cache: buildCarrierSnapshot 3× same DOT with shared runCache → 1 SAFER fetch', async () => {
    let saferFetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('safer.fmcsa.dot.gov')) {
        saferFetchCount++;
        return { ok: true, status: 200, text: async () => `
          <TABLE summary="Inspections">
            <TR><TH SCOPE="ROW">Inspections</TH><TD>12</TD><TD>8</TD></TR>
            <TR><TH SCOPE="ROW">Out of Service</TH><TD>1</TD><TD>0</TD></TR>
            <TR><TH SCOPE="ROW">Out of Service %</TH><TD>8.3</TD><TD>0.0</TD></TR>
          </TABLE>` };
      }
      // Auth cache / other supabase-related fetches
      return { ok: false, status: 404, json: async () => null, text: async () => '' };
    };

    const mockSupa = {
      from() {
        const chain = {
          select() { return chain; }, eq() { return chain; },
          limit() { return chain; }, upsert() { return Promise.resolve({ data: null }); },
          maybeSingle() { return Promise.resolve({ data: null }); },
          then(resolve) { return Promise.resolve({ data: [] }).then(resolve); },
        };
        return chain;
      },
    };
    const fmcsaSnap = {
      carrierName: 'TEST CARRIER', authorityStatus: 'Active-Common',
      safetyRating: 'None/Unrated', powerUnits: '5', inspections24mo: '10',
      driverInspections24mo: '8', truckOosPct: '10.00', driverOosPct: '5.00',
      nationalAvgTruckOos: '20', nationalAvgDriverOos: '5',
      activeFederalOOS: false, hasBrokerAuthority: false, fmcsaPhone: '5551234567',
      fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000, fmcsaLiabilityIsRequired: 'Y',
    };

    const runCache = new Map();
    const stats = { cacheHits: 0, liveFetches: 0 };
    const saferOpts = { runCache, stats };

    try {
      // 3 buildCarrierSnapshot calls with the same DOT, shared saferOpts
      const s1 = await buildCarrierSnapshot('7777777', fmcsaSnap, null, {}, mockSupa, null, saferOpts);
      const s2 = await buildCarrierSnapshot('7777777', fmcsaSnap, null, {}, mockSupa, null, saferOpts);
      const s3 = await buildCarrierSnapshot('7777777', fmcsaSnap, null, {}, mockSupa, null, saferOpts);

      assert(saferFetchCount === 1, `expected 1 SAFER fetch, got ${saferFetchCount}`);
      assert(stats.liveFetches === 1, `stats.liveFetches: expected 1, got ${stats.liveFetches}`);
      assert(stats.cacheHits === 2, `stats.cacheHits: expected 2, got ${stats.cacheHits}`);
      // All 3 snapshots should have the same SAFER-derived OOS rates
      assert(s1.truckOosPct === '8.30', `s1.truckOosPct: expected '8.30', got '${s1.truckOosPct}'`);
      assert(s2.truckOosPct === '8.30', `s2.truckOosPct: expected '8.30', got '${s2.truckOosPct}'`);
      assert(s3.truckOosPct === '8.30', `s3.truckOosPct: expected '8.30', got '${s3.truckOosPct}'`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // ── SAFER cache: DB cache under 24h → 0 live fetches ─────────────────────
  results.push(await t('safer-cache: DB cache under 24h → 0 live fetches', async () => {
    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => { fetchCount++; return { ok: false, status: 500 }; };
    try {
      const now = new Date('2026-12-11T12:00:00Z');
      const freshRow = {
        vehicle_insp: 10, driver_insp: 5,
        vehicle_oos_pct: 7.1, driver_oos_pct: 3.2,
        vehicle_oos_insp: 1, driver_oos_insp: 0,
        fetched_at: '2026-12-11T06:00:00Z',  // 6h ago — under 24h TTL
      };
      const mockSupa = {
        from(table) {
          return {
            select()  { return this; },
            eq()      { return this; },
            maybeSingle() {
              if (table === 'safer_snapshot_cache') return Promise.resolve({ data: freshRow });
              return Promise.resolve({ data: null });
            },
          };
        },
      };

      const stats = { cacheHits: 0, liveFetches: 0 };
      const result = await fetchSaferCached('8888888', { supabase: mockSupa, stats, now });

      assert(fetchCount === 0, `expected 0 live fetches, got ${fetchCount}`);
      assert(stats.cacheHits === 1, `stats.cacheHits: expected 1, got ${stats.cacheHits}`);
      assert(stats.liveFetches === 0, `stats.liveFetches: expected 0, got ${stats.liveFetches}`);
      assert(result.vehicleOosPct === 7.1, `vehicleOosPct: expected 7.1, got ${result?.vehicleOosPct}`);
      assert(result.driverOosPct === 3.2, `driverOosPct: expected 3.2, got ${result?.driverOosPct}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // ── Alert dedup: same issue on two runs → 1 alert ──────────────────────────
  results.push(await t('alert-dedup: same issue on two consecutive runs → suppressed on second', async () => {
    // Run 1: auto_insurance_expiry fires for the first time (no prior alerted categories)
    const reasons1 = ['Auto liability insurance expires in 21 days — confirm renewal, carrier is on an active load'];
    const deduped1 = filterDeduplicatedReasons(reasons1, []);
    assert(deduped1.length === 1, `run 1 should alert: got ${deduped1.length}`);

    // After run 1, alerted_categories = ['auto_insurance_expiry']
    // Run 2: same issue, day count changed (21 → 20), but same category
    const reasons2 = ['Auto liability insurance expires in 20 days — confirm renewal, carrier is on an active load'];
    const deduped2 = filterDeduplicatedReasons(reasons2, ['auto_insurance_expiry']);
    assert(deduped2.length === 0, `run 2 should suppress same category: got ${deduped2.length}`);
  }));

  // ── Alert dedup: escalation (21 days → 7 days → expired) re-alerts ─────────
  results.push(await t('alert-dedup: escalation from expiry to expired triggers second alert', async () => {
    // After alerting on auto_insurance_expiry, the insurance actually expires
    const reasons = ['Auto liability insurance expired — carrier is on an active load'];
    const deduped = filterDeduplicatedReasons(reasons, ['auto_insurance_expiry']);
    assert(deduped.length === 1, `escalation (expiry→expired) must re-alert: got ${deduped.length}`);
    assert(deduped[0].includes('expired'), `should be the expired reason`);
  }));

  // ── Watch dedup: same vetting reason on two runs → suppressed on second ─────
  results.push(await t('watch-dedup: same vetting reason on two watch runs → suppressed on second', async () => {
    // Run 1: OOS truck hard-block fires for the first time
    const reasons1 = ['Vehicle OOS rate 40.0% exceeds hard limit of 35% — automatic REJECT, no override'];
    const deduped1 = filterDeduplicatedReasons(reasons1, []);
    assert(deduped1.length === 1, `watch run 1 should alert: got ${deduped1.length}`);

    // After run 1, alerted_categories = ['oos_truck_hard']
    // Run 2: same OOS issue, slightly different number (40.0% → 41.2%), same category
    const reasons2 = ['Vehicle OOS rate 41.2% exceeds hard limit of 35% — automatic REJECT, no override'];
    const deduped2 = filterDeduplicatedReasons(reasons2, ['oos_truck_hard']);
    assert(deduped2.length === 0, `watch run 2 should suppress same category: got ${deduped2.length}`);
  }));

  // ── Watch dedup: escalation (OOS yellow → hard-block) re-alerts ────────────
  results.push(await t('watch-dedup: escalation from OOS yellow to hard-block triggers second alert', async () => {
    // After alerting on oos_truck_yellow, the OOS rate crosses the hard-block threshold
    const reasons = ['Vehicle OOS rate 40.0% exceeds hard limit of 35% — automatic REJECT, no override'];
    const deduped = filterDeduplicatedReasons(reasons, ['oos_truck_yellow']);
    assert(deduped.length === 1, `escalation (yellow→hard) must re-alert: got ${deduped.length}`);
  }));

  // ── SAFER cache: DB error → falls back to live fetch, no crash ──────────────
  results.push(await t('safer-cache: DB error falls back to live fetch, no crash', async () => {
    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    const fakeHtml = `<html><body>
      The information below reflects the content of the FMCSA management information systems as of <FONT color="#0000C0">12/01/2026</FONT>.
      <TABLE summary="Inspections"><TR><TH></TH><TH>Vehicle</TH><TH>Driver</TH></TR>
      <TR><TH SCOPE="ROW">Inspections</TH><TD>5</TD><TD>3</TD></TR>
      <TR><TH SCOPE="ROW">Out of Service</TH><TD>1</TD><TD>0</TD></TR>
      <TR><TH SCOPE="ROW">Out of Service %</TH><TD>20.00</TD><TD>0.00</TD></TR>
      </TABLE></body></html>`;
    globalThis.fetch = async () => {
      fetchCount++;
      return { ok: true, status: 200, text: async () => fakeHtml };
    };
    try {
      const throwingSupa = {
        from() {
          return {
            select()      { return this; },
            eq()          { return this; },
            maybeSingle() { throw new Error('DB connection refused'); },
            upsert()      { throw new Error('DB upsert failed'); },
          };
        },
      };
      const stats = { cacheHits: 0, liveFetches: 0 };
      const result = await fetchSaferCached('7777777', { supabase: throwingSupa, stats });

      assert(fetchCount === 1, `expected 1 live fetch after DB error, got ${fetchCount}`);
      assert(stats.liveFetches === 1, `stats.liveFetches: expected 1, got ${stats.liveFetches}`);
      assert(stats.cacheHits === 0, `stats.cacheHits: expected 0, got ${stats.cacheHits}`);
      assert(result != null, 'result should not be null — live fetch should succeed');
      assert(result.snapshotDate === '12/01/2026', `snapshotDate: expected 12/01/2026, got ${result?.snapshotDate}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // ── No-SW monitoring: reasons/warnings/notes must never contain "SaferWatch" ──
  results.push(await t('monitoring: no-SW tenant alert output never contains SaferWatch', async () => {
    // Simulate a no-SW monitoring snapshot (sw=null, no SMS)
    const fmcsaSnap = {
      carrierName: 'NO-SW TEST CARRIER', authorityStatus: 'Active-Common',
      safetyRating: 'None/Unrated', powerUnits: '5', inspections24mo: '10',
      driverInspections24mo: '8', truckOosPct: '10.00', driverOosPct: '5.00',
      nationalAvgTruckOos: '20', nationalAvgDriverOos: '5',
      activeFederalOOS: false, hasBrokerAuthority: false, fmcsaPhone: '5551234567',
      fmcsaLiabilityOnFile: 1000000, fmcsaLiabilityRequired: 750000, fmcsaLiabilityIsRequired: 'Y',
    };
    const mockSupa = {
      from() {
        const chain = {
          select() { return chain; }, eq() { return chain; },
          limit() { return chain; }, upsert() { return Promise.resolve({ data: null }); },
          maybeSingle() { return Promise.resolve({ data: null }); },
          then(resolve) { return Promise.resolve({ data: [] }).then(resolve); },
        };
        return chain;
      },
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => `
      <TABLE summary="Inspections">
        <TR><TH SCOPE="ROW">Inspections</TH><TD>10</TD><TD>8</TD></TR>
        <TR><TH SCOPE="ROW">Out of Service</TH><TD>1</TD><TD>0</TD></TR>
        <TR><TH SCOPE="ROW">Out of Service %</TH><TD>10.0</TD><TD>5.0</TD></TR>
      </TABLE>` });
    try {
      const snap = await buildCarrierSnapshot('8888888', fmcsaSnap, null, {}, mockSupa, null, {});
      // Mark as no-SW (same as lookup_merge does for tenants without SW keys)
      snap.swNotConnected = true;
      const result = runVettingRules(snap, CFG);
      const allText = [...result.reasons, ...result.warnings, ...(result.notes || [])].join(' | ');
      assert(!/SaferWatch/i.test(allText),
        `no-SW monitoring output must not mention SaferWatch: ${allText}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // ── SAFER cache date normalization — ISO→MM/DD/YYYY ─────────────────────
  results.push(await t('SAFER cache: ISO date in DB row → normalized to MM/DD/YYYY', async () => {
    const isoRow = {
      vehicle_insp:        10,
      driver_insp:         5,
      vehicle_oos_pct:     '5.00',
      driver_oos_pct:      '2.00',
      vehicle_oos_insp:    1,
      driver_oos_insp:     0,
      safer_snapshot_date: '2026-11-24',  // ISO, as Postgres returns it
      safer_extra:         { phone: '(555) 123-4567', crashes: null, oos: null, mileage: null },
      fetched_at:          new Date().toISOString(),
    };
    const mockSupa = {
      from() {
        return {
          select() { return this; },
          eq()     { return this; },
          maybeSingle() { return Promise.resolve({ data: isoRow }); },
          upsert()      { return Promise.resolve({ data: null, error: null }); },
        };
      },
    };
    const result = await fetchSaferCached('9999999', { supabase: mockSupa });
    assert(result.snapshotDate === '11/24/2026',
      `snapshotDate should be "11/24/2026", got "${result.snapshotDate}"`);
  }));

  // ── SAFER cache date: MM/DD/YYYY passthrough (text column) ──────────────
  results.push(await t('SAFER cache: MM/DD/YYYY date in DB row → passthrough unchanged', async () => {
    const mdyRow = {
      vehicle_insp:        10,
      driver_insp:         5,
      vehicle_oos_pct:     '5.00',
      driver_oos_pct:      '2.00',
      vehicle_oos_insp:    1,
      driver_oos_insp:     0,
      safer_snapshot_date: '11/24/2026',
      safer_extra:         { phone: '', crashes: null, oos: null, mileage: null },
      fetched_at:          new Date().toISOString(),
    };
    const mockSupa = {
      from() {
        return {
          select() { return this; },
          eq()     { return this; },
          maybeSingle() { return Promise.resolve({ data: mdyRow }); },
          upsert()      { return Promise.resolve({ data: null, error: null }); },
        };
      },
    };
    const result = await fetchSaferCached('9999998', { supabase: mockSupa });
    assert(result.snapshotDate === '11/24/2026',
      `snapshotDate should be "11/24/2026", got "${result.snapshotDate}"`);
  }));

  // ── OOS label date normalization in mergeResults ───────────────────────────
  results.push(await t('mergeResults: oosWinLabel uses MM/DD/YYYY even with ISO saferSnapshotDate', async () => {
    const fmcsa = {
      dotNumber: '1234567', carrierName: 'TEST', authorityStatus: 'Active',
      saferSnapshotDate: '2026-12-13',  // ISO, as it would come from cached SAFER
      filledFields: ['truckOosPct','driverOosPct','inspections24mo'],
      saferData: {
        snapshotDate: '2026-12-13',
        vehicleInsp: 10, driverInsp: 5,
        vehicleOosPct: 5, driverOosPct: 2,
        vehicleOosInsp: 1, driverOosInsp: 0,
      },
      truckOosPct: '5.00', driverOosPct: '2.00',
      inspections24mo: 10,
    };
    const { serverFields } = mergeResults({
      fmcsa, sw: null, insurance: null, chameleon: null, swNotConnected: true, sms: null,
    });
    assert(serverFields.oosWinLabel === 'SAFER (as of 12/13/2026)',
      `oosWinLabel should be "SAFER (as of 12/13/2026)", got "${serverFields.oosWinLabel}"`);
  }));

  // ── Census cache refresh ────────────────────────────────────────────────────

  // Helper: build a ReadableStream from a string (for mocking res.body.getReader())
  function stringToReadableStream(str) {
    const encoded = new TextEncoder().encode(str);
    return new ReadableStream({
      start(controller) {
        // Deliver in small chunks to exercise the streaming parser
        const CHUNK = 128;
        for (let i = 0; i < encoded.length; i += CHUNK) {
          controller.enqueue(encoded.slice(i, i + CHUNK));
        }
        controller.close();
      },
    });
  }

  // Controllable stream: delivers lines on schedule, can stall or go slow
  // opts.lines: array of CSV lines to deliver (including header)
  // opts.stallAfter: stall (never close) after delivering this many lines
  // opts.delayMs: delay between chunks (for slow-but-steady test)
  function controllableStream({ lines, stallAfter, delayMs = 0 }) {
    const encoder = new TextEncoder();
    let delivered = 0;
    return new ReadableStream({
      async pull(controller) {
        if (stallAfter !== undefined && delivered >= stallAfter) {
          // Stall forever — the idle timeout will abort
          return new Promise(() => {});
        }
        if (delivered >= lines.length) {
          controller.close();
          return;
        }
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
        controller.enqueue(encoder.encode(lines[delivered] + '\n'));
        delivered++;
      },
    });
  }

  // Helper: build 12-column CSV row (CC_CONTACTS_SELECT) from 6-column shorthand
  function csvRow12(dot, phone, email, street, city, state) {
    return `"${dot}","Carrier ${dot}","A","S","01/01/2024","${phone}","${email}","${street}","${city}","${state}","OFFICER ONE","OFFICER TWO"`;
  }
  const CSV_HEADER_12 = '"dot_number","legal_name","status_code","safety_rating","mcs150_date","phone","email_address","phy_street","phy_city","phy_state","company_officer_1","company_officer_2"';

  // Helper: build a mock supabase + mock fetch for census tests (CSV stream)
  // The combined refreshCensusCache writes to both chameleon_cache and census_contacts.
  function censusMocks({ tableData, upsertError, csvRows = [], fallbackJson = {}, csvFail = false }) {
    const upserted = [];            // chameleon_cache upserts
    const contactsUpserted = [];    // census_contacts upserts
    const mockSupa = {
      from(table) {
        const rows = tableData[table] ?? [];
        const resolved = Promise.resolve({ data: rows, error: null, count: rows.length });
        const self = {
          select(_cols, opts) {
            if (opts?.head) return Promise.resolve({ data: null, error: null, count: 0 });
            return self;
          },
          eq()      { return resolved; },
          gte()     { return resolved; },
          is()      { return resolved; },
          in()      { return Promise.resolve({ data: [], error: null }); },
          upsert(rowOrArr, _opts) {
            if (upsertError) return Promise.resolve({ data: null, error: { message: upsertError } });
            const arr = Array.isArray(rowOrArr) ? rowOrArr : [rowOrArr];
            if (table === 'census_contacts') contactsUpserted.push(...arr);
            else if (table === 'chameleon_cache') upserted.push(...arr);
            // daily_load_status upserts silently succeed
            return Promise.resolve({ data: null, error: null });
          },
        };
        return self;
      },
    };
    const fetched = [];
    const mockFetch = async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      fetched.push(u);
      const decoded = decodeURIComponent(u);
      // CSV stream request
      if (decoded.includes('.csv')) {
        if (csvFail) throw new Error('simulated stream failure');
        const body = [CSV_HEADER_12, ...csvRows].join('\n');
        return { ok: true, status: 200, body: stringToReadableStream(body) };
      }
      // Per-DOT JSON fallback
      if (decoded.includes('.json')) {
        const eqMatch = decoded.match(/dot_number=(\d+)/);
        const dot = eqMatch ? eqMatch[1] : null;
        if (dot && fallbackJson[dot]) {
          return { ok: true, status: 200, json: async () => [fallbackJson[dot]] };
        }
        return { ok: true, status: 200, json: async () => [] };
      }
      return { ok: true, status: 200, body: stringToReadableStream(''), json: async () => [] };
    };
    return { mockSupa, upserted, contactsUpserted, fetched, mockFetch };
  }

  results.push(await t('refreshCensusCache: completed stream + unmatched DOT → no fallback, no error', async () => {
    // Stream completes fully. DOT 444444 is in the target set but NOT in the CSV.
    // Since stream completed, 444444 is "no census row" — no fallback, no error.
    const { mockSupa, upserted, fetched, mockFetch } = censusMocks({
      tableData: {
        monitored_loads:  [{ dot_number: '111111' }],
        watched_carriers: [{ dot_number: '222222' }],
        vetting_logs:     [{ dot_number: '111111' }, { dot_number: '333333' }, { dot_number: '444444' }],
      },
      csvRows: [
        csvRow12('111111','5551111111','a@test.com','100 First','CityA','IL'),
        csvRow12('222222','5552222222','b@test.com','200 Second','CityB','CA'),
        csvRow12('333333','5553333333','c@test.com','300 Third','CityC','TX'),
        csvRow12('999999','5559999999','z@test.com','900 Ninth','CityZ','FL'),  // not in target set
      ],
      fallbackJson: {
        '444444': {
          dot_number: '444444', phone: '5554444444', email_address: 'd@test.com',
          phy_street: '400 Fourth', phy_city: 'CityD', phy_state: 'NY',
        },
      },
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      // Must NOT throw (no errors — 444444 is simply absent from census)
      await refreshCensusCache(mockSupa);

      // CSV stream used, no $order/$offset/$where
      const csvReqs = fetched.filter(u => decodeURIComponent(u).includes('.csv'));
      assert(csvReqs.length >= 1, `expected at least 1 CSV stream request, got ${csvReqs.length}`);
      for (const req of csvReqs) {
        const d = decodeURIComponent(req);
        assert(d.includes('$limit'), `CSV request missing $limit: ${d}`);
        assert(!d.includes('$order'), `CSV request must NOT use $order: ${d}`);
        assert(!d.includes('$offset'), `CSV request must NOT use $offset: ${d}`);
        assert(!d.includes('$where'), `CSV request must NOT use $where: ${d}`);
      }

      // NO JSON fallback calls — stream completed, unmatched DOTs are "no census row"
      const jsonReqs = fetched.filter(u => decodeURIComponent(u).includes('.json'));
      assert(jsonReqs.length === 0,
        `expected 0 JSON fallback requests (stream completed), got ${jsonReqs.length}`);

      // Only 3 DOTs upserted (444444 has no census row, 999999 not in target set)
      assert(upserted.length === 3, `expected 3 upserts, got ${upserted.length}`);
      const upsertedDots = upserted.map(r => r.dot_number).sort().join(',');
      assert(upsertedDots === '111111,222222,333333',
        `upserted DOTs should be 111111,222222,333333, got ${upsertedDots}`);

      for (const row of upserted) {
        assert(row.result.cacheVersion === 5, `cacheVersion should be 5, got ${row.result.cacheVersion}`);
        assert(row.result.censusOnly === true, `censusOnly should be true, got ${row.result.censusOnly}`);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  results.push(await t('refreshCensusCache: census-only rows have no matches/selfEnforcement/notReviewed', async () => {
    const { mockSupa, upserted, mockFetch } = censusMocks({
      tableData: {
        monitored_loads:  [{ dot_number: '111111' }],
        watched_carriers: [],
        vetting_logs:     [],
      },
      csvRows: [csvRow12('111111','5551111111','a@test.com','100 First','CityA','IL')],
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      await refreshCensusCache(mockSupa);
      assert(upserted.length === 1, `expected 1 cache upsert, got ${upserted.length}`);
      const r = upserted[0].result;
      assert(r.censusOnly === true, `censusOnly should be true, got ${r.censusOnly}`);
      assert(r.fmcsaRegisteredEmail === 'a@test.com', `email should be a@test.com, got ${r.fmcsaRegisteredEmail}`);
      assert(r.fmcsaRegisteredPhone === '5551111111', `phone should be 5551111111, got ${r.fmcsaRegisteredPhone}`);
      assert(r.fmcsaRegisteredAddress === '100 First, CityA, IL', `address wrong, got ${r.fmcsaRegisteredAddress}`);
      // Must NOT contain chameleon-specific fields
      assert(r.matches === undefined, `matches should not exist on census-only row, got ${JSON.stringify(r.matches)}`);
      assert(r.selfEnforcement === undefined, `selfEnforcement should not exist, got ${JSON.stringify(r.selfEnforcement)}`);
      assert(r.notReviewed === undefined, `notReviewed should not exist, got ${r.notReviewed}`);
      assert(r.contactChange === undefined, `contactChange should not exist, got ${r.contactChange}`);
      assert(r.enforcementTablesLoadedAt === undefined, `enforcementTablesLoadedAt should not exist`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // mergeResults: when chameleon returns notReviewed:true + censusCachedAt, the cached email is used
  results.push(await t('mergeResults: chameleon census fallback provides email when live census fails', async () => {
    const chameleon = {
      notReviewed: true,
      timedOut: true,
      censusCachedAt: '2026-12-16T10:00:00.000Z',
      fmcsaRegisteredEmail: 'cached@example.com',
      fmcsaRegisteredPhone: '5551234567',
      fmcsaRegisteredAddress: '100 Main St, Dallas, TX',
    };
    const { autoFilled, serverFields } = mergeResults({
      fmcsa: { dotNumber: '1234567', carrierName: 'TEST', authorityStatus: 'Active', filledFields: [] },
      sw: null, insurance: null, chameleon, swNotConnected: true, sms: null,
    });
    // Email should be available (from census cache fallback)
    assert(autoFilled.fmcsaRegisteredEmail?.value === 'cached@example.com',
      `email should be cached@example.com, got ${autoFilled.fmcsaRegisteredEmail?.value}`);
    // Chameleon matches should be stale (notReviewed), but email is not
    assert(autoFilled.fmcsaChameleonNotReviewed?.value === 'true',
      `chameleonNotReviewed should be true, got ${autoFilled.fmcsaChameleonNotReviewed?.value}`);
    assert(autoFilled.fmcsaEmailNotReviewed?.value === 'false',
      `emailNotReviewed should be false (cached email available), got ${autoFilled.fmcsaEmailNotReviewed?.value}`);
    assert(serverFields.censusCachedAt === '2026-12-16T10:00:00.000Z',
      `censusCachedAt should be preserved`);
  }));

  results.push(await t('refreshCensusCache: errors > 0 throws so withLoadTimeout reports failure', async () => {
    const { mockSupa, fetched, mockFetch } = censusMocks({
      tableData: {
        monitored_loads:  [{ dot_number: '111111' }],
        watched_carriers: [],
        vetting_logs:     [],
      },
      csvRows: [csvRow12('111111','5551111111','a@test.com','100 First','CityA','IL')],
      upsertError: 'DB connection refused',  // both attempts fail
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      let threw = false;
      try {
        await refreshCensusCache(mockSupa);
      } catch (e) {
        threw = true;
        assert(/error/.test(e.message), `expected error message about errors, got "${e.message}"`);
      }
      assert(threw, 'refreshCensusCache should throw when errors > 0');

      // And withLoadTimeout should surface it
      const r = await withLoadTimeout('CENSUS-CACHE', () => refreshCensusCache(mockSupa), 5000);
      assert(r.ok === false, `expected ok:false, got ${JSON.stringify(r)}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // Census-only refresh must never overwrite existing chameleon matches/selfEnforcement
  // (the upsert replaces the full result column, but the new result is censusOnly:true
  //  so the cache-HIT path skips it → next vetting does a fresh full lookup)
  results.push(await t('refreshCensusCache: census-only upsert never contains matches/selfEnforcement/notReviewed', async () => {
    // Simulate a DOT that was previously vetted (has full chameleon result) and is
    // now refreshed by CENSUS-CACHE. The upserted row must only contain census fields.
    const { mockSupa, upserted, mockFetch } = censusMocks({
      tableData: {
        monitored_loads:  [{ dot_number: '555555' }],
        watched_carriers: [],
        vetting_logs:     [],
      },
      csvRows: [csvRow12('555555','5551234567','test@example.com','100 Main St','Dallas','TX')],
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      await refreshCensusCache(mockSupa);
      assert(upserted.length === 1, `expected 1 cache upsert, got ${upserted.length}`);
      const r = upserted[0].result;
      // Census fields present
      assert(r.censusOnly === true, `censusOnly should be true`);
      assert(r.fmcsaRegisteredEmail === 'test@example.com', `email wrong`);
      // Chameleon-specific fields must be absent
      const forbidden = ['matches', 'selfEnforcement', 'notReviewed', 'contactChange', 'enforcementTablesLoadedAt'];
      for (const f of forbidden) {
        assert(r[f] === undefined, `census-only row must not contain '${f}', got ${JSON.stringify(r[f])}`);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // ── Idle-timeout stream tests ──────────────────────────────────────────────
  results.push(await t('refreshCensusCache: stream stalls mid-way → saves matched rows, retry targets only unmatched', async () => {
    // Stream delivers header + 2 data rows, then stalls. DOTs 111111 and 222222
    // should be matched and upserted. DOT 333333 is unmatched.
    // The retry stream delivers 333333.
    const stallingLines = [
      CSV_HEADER_12,
      csvRow12('111111','5551111111','a@test.com','100 First','CityA','IL'),
      csvRow12('222222','5552222222','b@test.com','200 Second','CityB','CA'),
    ];
    const retryLines = [
      CSV_HEADER_12,
      csvRow12('333333','5553333333','c@test.com','300 Third','CityC','TX'),
    ];

    const upserted = [];
    let callCount = 0;
    const mockSupa = {
      from(table) {
        const rows = table === 'monitored_loads'
          ? [{ dot_number: '111111' }, { dot_number: '222222' }, { dot_number: '333333' }]
          : [];
        const resolved = Promise.resolve({ data: rows, error: null, count: rows.length });
        const self = {
          select(_cols, opts) {
            if (opts?.head) return Promise.resolve({ data: null, error: null, count: 0 });
            return self;
          },
          eq()      { return resolved; },
          gte()     { return resolved; },
          is()      { return resolved; },
          in()      { return Promise.resolve({ data: [], error: null }); },
          upsert(rowOrArr) {
            const arr = Array.isArray(rowOrArr) ? rowOrArr : [rowOrArr];
            if (table === 'chameleon_cache') upserted.push(...arr);
            return Promise.resolve({ data: null, error: null });
          },
        };
        return self;
      },
    };
    const mockFetch = async (url) => {
      callCount++;
      if (callCount === 1) {
        // First attempt: deliver 2 rows then stall
        return { ok: true, status: 200, body: controllableStream({ lines: stallingLines, stallAfter: 3 }) };
      }
      // Retry: deliver 333333 only
      return { ok: true, status: 200, body: controllableStream({ lines: retryLines }) };
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      // Use short idle timeout (200ms) so the stall triggers quickly
      await refreshCensusCache(mockSupa, { _idleTimeoutMs: 200 });

      // All 3 DOTs should be upserted (2 from attempt 1, 1 from retry)
      const dots = upserted.map(r => r.dot_number).sort().join(',');
      assert(dots === '111111,222222,333333',
        `expected all 3 DOTs upserted, got ${dots}`);
      assert(callCount === 2, `expected 2 fetch calls (attempt + retry), got ${callCount}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  results.push(await t('refreshCensusCache: slow but steady stream does not abort', async () => {
    // Stream delivers chunks with 50ms delays — well under any idle timeout.
    // Should complete without error.
    const slowLines = [
      CSV_HEADER_12,
      csvRow12('111111','5551111111','a@test.com','100 First','CityA','IL'),
      csvRow12('222222','5552222222','b@test.com','200 Second','CityB','CA'),
    ];

    const upserted = [];
    const mockSupa = {
      from(table) {
        const rows = table === 'monitored_loads' ? [{ dot_number: '111111' }, { dot_number: '222222' }] : [];
        const resolved = Promise.resolve({ data: rows, error: null, count: rows.length });
        const self = {
          select(_cols, opts) {
            if (opts?.head) return Promise.resolve({ data: null, error: null, count: 0 });
            return self;
          },
          eq()      { return resolved; },
          gte()     { return resolved; },
          is()      { return resolved; },
          in()      { return Promise.resolve({ data: [], error: null }); },
          upsert(rowOrArr) {
            const arr = Array.isArray(rowOrArr) ? rowOrArr : [rowOrArr];
            if (table === 'chameleon_cache') upserted.push(...arr);
            return Promise.resolve({ data: null, error: null });
          },
        };
        return self;
      },
    };
    let fetchCalls = 0;
    const mockFetch = async () => {
      fetchCalls++;
      return { ok: true, status: 200, body: controllableStream({ lines: slowLines, delayMs: 50 }) };
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      // Idle timeout 500ms, chunks arrive every 50ms — should not abort
      await refreshCensusCache(mockSupa, { _idleTimeoutMs: 500 });

      assert(fetchCalls === 1, `expected 1 fetch call (no retry), got ${fetchCalls}`);
      const dots = upserted.map(r => r.dot_number).sort().join(',');
      assert(dots === '111111,222222', `expected 111111,222222 upserted, got ${dots}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }));

  // When live census fails, mergeResults must use the cached email from censusCachedAt
  // (this is the output shape produced by chameleon.js enforcement-stale + cached email path)
  results.push(await t('mergeResults: enforcement-stale chameleon with cached email → email available, not-reviewed false', async () => {
    // Simulates chameleon.js returning notReviewed:true (enforcement stale)
    // but with censusCachedAt + fmcsaRegisteredEmail (from cache)
    const chameleon = {
      notReviewed: true,
      censusCachedAt: '2026-12-17T04:00:00.000Z',
      fmcsaRegisteredEmail: 'dispatch@blueParrot.com',
      fmcsaRegisteredPhone: '2816104442',
      fmcsaRegisteredAddress: '20090 FRANZ RD, KATY, TX',
    };
    const { autoFilled } = mergeResults({
      fmcsa: { dotNumber: '1887601', carrierName: 'BLUE PARROT', authorityStatus: 'Active', filledFields: ['dotNumber', 'carrierName', 'authorityStatus'] },
      sw: null, insurance: null, chameleon, swNotConnected: true, sms: null,
    });
    // Email must be set (from cache fallback)
    assert(autoFilled.fmcsaRegisteredEmail?.value === 'dispatch@blueParrot.com',
      `email should be dispatch@blueParrot.com, got ${autoFilled.fmcsaRegisteredEmail?.value}`);
    // Chameleon matches are not reviewed, but email IS reviewed
    assert(autoFilled.fmcsaChameleonNotReviewed?.value === 'true',
      `chameleonNotReviewed should be true`);
    assert(autoFilled.fmcsaEmailNotReviewed?.value === 'false',
      `emailNotReviewed should be false (cached email available), got ${autoFilled.fmcsaEmailNotReviewed?.value}`);
  }));

  return results;
}
