// golden.test.js — Replays captured fixtures through the full lookup->merge->rules
// pipeline with no network calls.  Runs in both SW-connected and no-SW modes.
//
// npm run test:golden

import { readFileSync, readdirSync, existsSync, writeFileSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import { XMLParser } from 'fast-xml-parser';

import {
  fmcsaDotLookup, fetchSocrataGrantDate,
  parseSaferSnapshotDate, parseSaferInspections, parseSaferPhone,
  parseSaferCrashes, parseSaferOosAverages, parseSaferMileage,
} from '../../routes/fmcsa.js';
import { fetchInsuranceHistory } from '../../routes/insurance.js';
import { mergeResults, applyToSubmission, detectEdits } from '../../lib/lookup_merge.js';
import { runVettingRules, DEFAULT_SETTINGS } from '../../lib/rules_engine.js';
import { generateVettingPDF } from '../../lib/pdf_generator.js';
import { rowToCfg } from '../../lib/settings.js';
import { buildSmsOverlay } from '../../lib/sms.js';
import { buildCarrierSnapshot, filterAlertableReasons, categorizeReason } from '../../lib/monitor.js';
import { normalizeAuthorityStatus, isContractOnly } from '../../lib/authority.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES  = join(__dirname, 'fixtures');
const DB_DIR    = join(FIXTURES, 'db');

// ── Load DB fixtures ─────────────────────────────────────────────────────────

function loadJson(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

const SETTINGS_ROW       = loadJson(join(DB_DIR, 'tenant_settings.json'));
const INSUR_CANCELLATIONS = loadJson(join(DB_DIR, 'insurance_cancellations.json')) || [];
const ENFORCEMENT        = loadJson(join(DB_DIR, 'enforcement.json')) || {};
const OOS_AVERAGES       = loadJson(join(DB_DIR, 'oos_averages.json'));
const SMS_META           = loadJson(join(DB_DIR, 'sms_dataset_meta.json'));
const SMS_ESTIMATES_RAW  = loadJson(join(DB_DIR, 'sms_basic_estimates.json'));
const SMS_ESTIMATES      = new Map(
  (SMS_ESTIMATES_RAW?.rows ?? []).map(r => [r.dot_number, r])
);

// Build settings: DB row -> rowToCfg -> merge with defaults.
// Filter out undefined values so they don't override defaults (matches production behavior
// when a rowToCfg key maps a DB column that doesn't exist yet).
const rawMapped = SETTINGS_ROW ? rowToCfg(SETTINGS_ROW) : {};
const definedMapped = Object.fromEntries(Object.entries(rawMapped).filter(([, v]) => v !== undefined));
const CFG = { ...DEFAULT_SETTINGS, ...definedMapped };

// Validate: every rowToCfg key that maps to a DEFAULT_SETTINGS key must not be undefined,
// UNLESS the DB column genuinely doesn't exist (listed in DB_COLUMN_MISSING).
if (SETTINGS_ROW) {
  const mapped = rawMapped;
  // Columns that rowToCfg maps but don't exist in the DB table yet — default is used.
  const DB_COLUMN_MISSING = new Set(['chameleonLookbackDays', 'pickupGeofenceMiles', 'pickupCheckinExpiryHours', 'mcs150ChangeDays', 'mcs150ChangeAction', 'reinstatementAction']);
  for (const [key, val] of Object.entries(mapped)) {
    if (DB_COLUMN_MISSING.has(key)) continue;
    if (val === undefined && key in DEFAULT_SETTINGS) {
      throw new Error(`[GOLDEN] Settings mapping gap: rowToCfg produced undefined for '${key}' — ` +
        `check tenant_settings.json has the matching DB column`);
    }
  }
  // Reverse check: every DEFAULT_SETTINGS key (except intentionally unmapped ones) should
  // have a corresponding rowToCfg output.
  const INTENTIONALLY_UNMAPPED = new Set([]);
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (INTENTIONALLY_UNMAPPED.has(key)) continue;
    if (!(key in mapped)) {
      throw new Error(`[GOLDEN] Settings mapping gap: DEFAULT_SETTINGS key '${key}' has no rowToCfg mapping — ` +
        `add it to rowToCfg or INTENTIONALLY_UNMAPPED`);
    }
  }

  // Column-coverage check: every column in the fixture (except metadata) must be consumed
  // by rowToCfg. Catches DB columns that exist but rowToCfg silently ignores.
  const METADATA_KEYS = new Set(['_comment', 'tenant_slug', 'updated_at', 'id', 'created_at']);
  const baseline = JSON.stringify(rowToCfg({}));
  for (const snakeKey of Object.keys(SETTINGS_ROW)) {
    if (METADATA_KEYS.has(snakeKey)) continue;
    // Run rowToCfg with ONLY this key — if output differs from empty-row baseline, the key is consumed
    const probe = JSON.stringify(rowToCfg({ [snakeKey]: SETTINGS_ROW[snakeKey] }));
    if (probe === baseline) {
      throw new Error(`[GOLDEN] Fixture column '${snakeKey}' is not consumed by rowToCfg — ` +
        `add a mapping in settings.js or remove the column from tenant_settings.json`);
    }
  }
}

// ── SaferWatch XML parser (mirrors saferwatch.js logic) ─────────────────────

function str(v) { return v != null ? String(v) : ''; }

function parseMoney(raw) {
  if (raw == null || raw === '') return '';
  const n = parseFloat(String(raw).replace(/[$,\s]/g, ''));
  if (isNaN(n)) return '';
  return String(Math.round(n / 1000) * 1000);
}

function fmtOos(raw) {
  if (raw == null || raw === '') return '';
  const n = parseFloat(raw);
  return isNaN(n) ? '' : n.toFixed(2);
}

function normalizeDate(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (s === '0000-00-00') return '';
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdy) return `${mdy[3]}-${mdy[1].padStart(2, '0')}-${mdy[2].padStart(2, '0')}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return '';
}

function swNormalizeAuthority(common, contract, revocation) {
  if ((revocation || '').toLowerCase() === 'yes') return 'Revocation Pending';
  const c = (common   || '').toLowerCase().trim();
  const k = (contract || '').toLowerCase().trim();
  if (c === 'active')   return 'Active-Common';
  if (k === 'active')   return 'Active-Contract';
  if ((c === 'inactive' || c === 'none') && (k === 'inactive' || k === 'none' || k === '')) return 'Inactive';
  if ((k === 'inactive' || k === 'none') && (c === 'inactive' || c === 'none' || c === '')) return 'Inactive';
  return '';
}

function swNormalizeRating(raw) {
  const r = (raw || '').toLowerCase().trim();
  if (r === 'satisfactory')   return 'Satisfactory';
  if (r === 'conditional')    return 'Conditional';
  if (r === 'unsatisfactory') return 'Unsatisfactory';
  return 'None/Unrated';
}

function extractCargo(certData) {
  const empty = { amount: '', expiration: '' };
  if (!certData) return empty;
  const certs = certData.Certificate;
  if (!certs) return empty;
  const certList = Array.isArray(certs) ? certs : [certs];
  for (const cert of certList) {
    const covs = cert.Coverage;
    if (!covs) continue;
    const covList = Array.isArray(covs) ? covs : [covs];
    for (const cov of covList) {
      if (/cargo/i.test(cov.type || '')) {
        return { amount: parseMoney(cov.coverageLimit), expiration: normalizeDate(str(cov.expirationDate)) };
      }
    }
  }
  return empty;
}

function extractAutoLiabilityExpiration(certData) {
  if (!certData) return '';
  const certs = certData.Certificate;
  if (!certs) return '';
  const certList = Array.isArray(certs) ? certs : [certs];
  for (const cert of certList) {
    const covs = cert.Coverage;
    if (!covs) continue;
    const covList = Array.isArray(covs) ? covs : [covs];
    for (const cov of covList) {
      if (/liab|bipd|auto/i.test(cov.type || '')) return normalizeDate(str(cov.expirationDate));
    }
  }
  return '';
}

function parseSaferWatchXml(xmlText) {
  if (!xmlText || typeof xmlText !== 'string' || !xmlText.includes('CarrierService32')) return null;

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    isArray: (name) => ['Certificate', 'Coverage'].includes(name),
  });
  const parsed = parser.parse(xmlText);
  const root = parsed['CarrierService32.CarrierLookup'];
  if (!root) return null;

  const wrapper = root.ResponseDO || {};
  if (str(wrapper.status) !== 'APPROVED' || str(wrapper.action) !== 'OK') return null;

  const details    = root.CarrierDetails;
  if (!details) return null;

  const identity   = details.Identity       || {};
  const authority  = details.Authority      || {};
  const safety     = details.Safety         || {};
  const inspection = details.Inspection     || {};
  const operation  = details.Operation      || {};
  const equipment  = details.Equipment      || {};
  const insurance  = details.FMCSAInsurance || {};
  const certData   = details.CertData       || null;

  const cargo      = extractCargo(certData);
  const drvInspUS  = parseInt(str(inspection.inspectDrvUS || ''), 10);
  const vehInspUS  = parseInt(str(inspection.inspectVehUS || ''), 10);
  const drvSufficientBasic = !isNaN(drvInspUS) && drvInspUS >= 3;
  const drvSufficientFit   = !isNaN(drvInspUS) && drvInspUS >= 5;
  const vehSufficient      = !isNaN(vehInspUS) && vehInspUS >= 5;
  const hasInsp    = !isNaN(drvInspUS) && drvInspUS > 0;
  const csPct      = parseFloat(str(safety.controlSubPCT));
  const csAlert    = str(safety.controlSubAlert).trim().toLowerCase();

  let drugAlcoholViolation = null;
  let drugAlcoholSource    = null;
  if (csAlert === 'yes') {
    drugAlcoholViolation = true;
    drugAlcoholSource = `Auto-filled from SaferWatch — violation detected`;
  } else if (!isNaN(csPct) && csPct > 0 && hasInsp) {
    drugAlcoholViolation = true;
    drugAlcoholSource = `Auto-filled from FMCSA records via SaferWatch — violation found`;
  } else if (!isNaN(csPct) && csPct === 0 && hasInsp) {
    drugAlcoholViolation = false;
    drugAlcoholSource = `Auto-filled from FMCSA records via SaferWatch — 0 violations found`;
  } else if (!isNaN(drvInspUS) && drvInspUS === 0) {
    drugAlcoholViolation = null;
    drugAlcoholSource = `SaferWatch: no driver inspections on record — answer required`;
  }

  const swFields = {
    carrierName:             str(identity.legalName),
    authorityStatus:         swNormalizeAuthority(str(authority.commonAuthority), str(authority.contractAuthority), str(authority.commonAuthorityRevocation)),
    authorityGrantDate:      normalizeDate(str(authority.authGrantDate)),
    safetyRating:            swNormalizeRating(str(safety.rating)),
    unsafeDrivingBasic:      drvSufficientBasic ? str(safety.unsafeDrvPCT) : '',
    hosBasic:                drvSufficientBasic ? str(safety.hosPCT) : '',
    vehicleMaintenanceBasic: vehSufficient ? str(safety.vehMaintPCT) : '',
    autoLiability:           parseMoney(insurance.bipdOnFile),
    cargoInsurance:          cargo.amount,
    truckOosPct:             fmtOos(inspection.inspectVehOOSPctUS),
    driverOosPct:            fmtOos(inspection.inspectDrvOOSPctUS),
    inspections24mo:         str(inspection.inspectTotalUS),
    powerUnits:              str(equipment.totalPower),
    activeFederalOOS:        str(operation.outOfService).toLowerCase() === 'yes',
    autoLiabilityExpiration: extractAutoLiabilityExpiration(certData),
    cargoExpiration:         cargo.expiration,
    insuranceDataAsOf:       new Date().toISOString(),
  };

  const filledFields = Object.entries(swFields)
    .filter(([, v]) => v !== '' && v !== false && v != null)
    .map(([k]) => k);

  return {
    ok: true,
    ...swFields,
    filledFields,
    drugAlcoholViolation,
    drugAlcoholSource,
    bipdRequired:    parseMoney(insurance.bipdRequired),
    bipdInsurerName: (() => {
      const list = insurance?.PolicyList;
      if (!list) return null;
      const items = Array.isArray(list.PolicyItem) ? list.PolicyItem : (list.PolicyItem ? [list.PolicyItem] : []);
      for (const item of items) {
        if (str(item.insuranceType).toUpperCase() === 'BIPD') return str(item.companyName).trim() || null;
      }
      return items.length === 1 ? str(items[0].companyName).trim() || null : null;
    })(),
    inspectVehUS:    isNaN(vehInspUS) ? null : vehInspUS,
    inspectDrvUS:    isNaN(drvInspUS) ? null : drvInspUS,
    basicDataSufficiency: {
      unsafeDriving:         isNaN(drvInspUS) ? null : (drvSufficientBasic ? 'ok' : 'insufficient'),
      hos:                   isNaN(drvInspUS) ? null : (drvSufficientBasic ? 'ok' : 'insufficient'),
      vehicleMaintenance:    isNaN(vehInspUS) ? null : (vehSufficient ? 'ok' : 'insufficient'),
      driverFitness:         isNaN(drvInspUS) ? null : (drvSufficientFit ? 'ok' : 'insufficient'),
      crashIndicator:        null,
      vehicleDriverObserved: null,
      hazmat:                null,
    },
    extraBasics: {
      controlledSubstancesPct: str(safety.controlSubPCT),
      driverFitnessPct:        drvSufficientFit ? str(safety.drvFitPCT) : '',
    },
    rawBasics: {
      unsafeDrivingPct:      str(safety.unsafeDrvPCT),
      hosPct:                str(safety.hosPCT),
      vehicleMaintenancePct: str(safety.vehMaintPCT),
      driverFitnessPct:      str(safety.drvFitPCT),
    },
  };
}

// ── Fixture loading ─────────────────────────────────────────────────────────

function loadFixture(dot, name) {
  const p = join(FIXTURES, dot, name);
  if (!existsSync(p)) return null;
  const raw = readFileSync(p, 'utf8');
  if (name.endsWith('.html') || name.endsWith('.xml')) return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

// ── Build self-enforcement from DB fixtures ─────────────────────────────────

function buildSelfEnforcement(dot) {
  const reasons = [];
  const dotNum = parseInt(dot, 10);

  for (const o of (ENFORCEMENT.oos_orders ?? [])) {
    if (o.dot_number !== dotNum) continue;
    reasons.push({
      type:        'oos',
      description: `OOS order: ${o.oos_reason ?? ''}`,
      date:        o.oos_date ?? null,
      rescindDate: o.rescind_date ?? null,
      stillActive: !o.rescind_date,
      eventDate:   o.oos_date ?? null,
    });
  }
  for (const r of (ENFORCEMENT.safer_revocations ?? [])) {
    if (r.dot_number !== dotNum) continue;
    reasons.push({ type: 'revocation', description: r.order_type_desc, date: r.effective_date ?? null, rescindDate: null, stillActive: true, eventDate: r.effective_date ?? null });
  }
  for (const n of (ENFORCEMENT.safer_revocation_notices ?? [])) {
    if (n.dot_number !== dotNum) continue;
    const serveLabel = n.serve_date ? `served ${n.serve_date}` : '(serve date unknown)';
    reasons.push({ type: 'revocation_notice', description: `Revocation notice ${serveLabel} — no effective date on record`, date: null, rescindDate: null, stillActive: false, eventDate: null });
  }
  for (const m of (ENFORCEMENT.motus_suspensions ?? [])) {
    if (m.dot_number !== dotNum) continue;
    reasons.push({ type: 'suspension', description: m.order_type_desc, date: m.effective_date ?? null, rescindDate: null, stillActive: true, eventDate: m.effective_date ?? null });
  }
  for (const n of (ENFORCEMENT.motus_suspension_notices ?? [])) {
    if (n.dot_number !== dotNum) continue;
    const serveLabel = n.serve_date ? `served ${n.serve_date}` : '(serve date unknown)';
    reasons.push({ type: 'suspension_notice', description: `Suspension notice ${serveLabel} — no effective date on record`, date: null, rescindDate: null, stillActive: false, eventDate: null });
  }

  // Lapsed BIPD from insurance_cancellations
  const lapsed = INSUR_CANCELLATIONS.find(c => c.dot_number === dotNum && c.status === 'lapsed');
  if (lapsed) {
    reasons.push({ type: 'lapsed_bipd', description: 'Lapsed BIPD insurance, no replacement on file', date: lapsed.effective_date ?? null, rescindDate: null, stillActive: true, eventDate: lapsed.effective_date ?? null });
  }

  return reasons;
}

// ── Build insurance result from fixtures + DB ───────────────────────────────

function buildInsuranceResult(dot, history) {
  const dotNum = parseInt(dot, 10);
  const cancel = INSUR_CANCELLATIONS.find(c => c.dot_number === dotNum);

  if (!cancel) {
    return { bipdCancelPending: false, bipdCancelLapsed: false, history };
  }

  if (cancel.status === 'lapsed') {
    return {
      bipdCancelPending: false,
      bipdCancelLapsed: true,
      effectiveDate: cancel.effective_date,
      insuranceCompany: cancel.insurance_company ?? null,
      history,
    };
  }

  // pending
  const effDate = new Date(cancel.effective_date);
  const daysUntil = Math.ceil((effDate - Date.now()) / 86_400_000);
  return {
    bipdCancelPending: true,
    bipdCancelLapsed: false,
    effectiveDate: cancel.effective_date,
    transDate: cancel.trans_date ?? null,
    insuranceCompany: cancel.insurance_company ?? null,
    daysUntil,
    history,
  };
}

// ── Build chameleon mock response ───────────────────────────────────────────

function buildChameleonResponse(dot) {
  const selfEnforcement = buildSelfEnforcement(dot);
  const loadedAt = ENFORCEMENT.daily_load_status?.[0]?.last_verified_at ?? new Date().toISOString();
  return {
    notReviewed: false,
    matches: [],  // no linked-carrier mocking in golden (would need census DB)
    selfEnforcement,
    fmcsaRegisteredEmail: null,  // set by pipeline from census
    contactChange: null,
    enforcementTablesLoadedAt: loadedAt,
  };
}

// ── Fetch mock — serves fixture files based on URL patterns ─────────────────

function createFetchMock(dot, fixtureDir) {
  const fDir = fixtureDir || dot;
  // Fallback: load from variant dir, then base DOT dir
  const lf = (name) => loadFixture(fDir, name) ?? loadFixture(dot, name);
  const carrier        = lf('carrier.json');
  const authority      = lf('authority.json');
  const dockets        = lf('dockets.json');
  const saferHtml      = lf('safer.html');
  const insurActive    = lf('insurance_active.json');
  const insurHistory   = lf('insurance_history.json');
  const authHist       = lf('auth_history.json');

  return async function mockFetch(url) {
    const u = typeof url === 'string' ? url : url.toString();

    // QCMobile carrier
    if (u.includes(`/carriers/${dot}`) && !u.includes('/authority') && !u.includes('/docket')) {
      if (!carrier || carrier._error) return { ok: false, status: 404, json: async () => carrier, text: async () => JSON.stringify(carrier) };
      return { ok: true, status: 200, json: async () => carrier, text: async () => JSON.stringify(carrier) };
    }
    // QCMobile authority
    if (u.includes(`/carriers/${dot}/authority`)) {
      if (!authority || authority._error) return { ok: false, status: 404, json: async () => authority, text: async () => '' };
      return { ok: true, status: 200, json: async () => authority, text: async () => JSON.stringify(authority) };
    }
    // QCMobile docket-numbers
    if (u.includes(`/carriers/${dot}/docket-number`)) {
      if (!dockets || dockets._error) return { ok: false, status: 404, json: async () => null, text: async () => '' };
      return { ok: true, status: 200, json: async () => dockets, text: async () => JSON.stringify(dockets) };
    }
    // SAFER HTML
    if (u.includes('safer.fmcsa.dot.gov')) {
      if (!saferHtml || (typeof saferHtml === 'object' && saferHtml._error)) {
        return { ok: false, status: 503, text: async () => '', json: async () => ({}) };
      }
      return { ok: true, status: 200, text: async () => saferHtml, json: async () => ({}) };
    }
    // Socrata insurance active (c5y8-a4uz)
    if (u.includes('c5y8-a4uz')) {
      const data = insurActive && !insurActive._error ? insurActive : [];
      return { ok: !insurActive?._error, status: insurActive?._error ? 400 : 200, json: async () => data, text: async () => JSON.stringify(data) };
    }
    // Socrata insurance history (3uet-3z4i)
    if (u.includes('3uet-3z4i')) {
      const data = insurHistory && !insurHistory._error ? insurHistory : [];
      return { ok: !insurHistory?._error, status: insurHistory?._error ? 400 : 200, json: async () => data, text: async () => JSON.stringify(data) };
    }
    // Socrata auth history (yu5v-wbh6)
    if (u.includes('yu5v-wbh6')) {
      const data = authHist && !authHist._error ? authHist : [];
      return { ok: !authHist?._error, status: authHist?._error ? 400 : 200, json: async () => data, text: async () => JSON.stringify(data) };
    }

    // Fallback: 404 for anything else
    console.warn(`[GOLDEN] Unmocked URL: ${u.slice(0, 120)}`);
    return { ok: false, status: 404, json: async () => null, text: async () => '' };
  };
}

// ── Date freeze — golden tests must not depend on today's date ───────────────

const OriginalDate = globalThis.Date;

function freezeDate(isoString) {
  const frozenMs = OriginalDate.parse(isoString);

  function FrozenDate(...args) {
    if (args.length === 0) return new OriginalDate(frozenMs);
    return new OriginalDate(...args);
  }
  FrozenDate.prototype = OriginalDate.prototype;
  FrozenDate.now   = () => frozenMs;
  FrozenDate.parse  = OriginalDate.parse;
  FrozenDate.UTC    = OriginalDate.UTC;
  globalThis.Date = FrozenDate;
}

function unfreezeDate() {
  globalThis.Date = OriginalDate;
}

// ── Mock Supabase for auth cache DLS check ──────────────────────────────────
// Returns no cache row + fresh daily_load_status, so a cache miss for a DOT
// whose auth_history fixture is empty/errored is treated as "no records"
// instead of making a live Socrata call that would fail.
function buildAuthCacheSupaMock(capturedAt) {
  return {
    from(table) {
      const chain = {
        select()  { return chain; },
        eq()      { return chain; },
        maybeSingle() {
          if (table === 'fmcsa_authority_cache') return Promise.resolve({ data: null });
          if (table === 'daily_load_status')     return Promise.resolve({ data: { last_verified_at: capturedAt } });
          return Promise.resolve({ data: null });
        },
      };
      return chain;
    },
  };
}

// ── Run one carrier through the full pipeline ───────────────────────────────

async function runPipeline(dot, mode, fixtureDir, opts = {}) {
  const origFetch = globalThis.fetch;
  const mockFetch = createFetchMock(dot, fixtureDir);
  globalThis.fetch = mockFetch;

  // Freeze time to fixture capture date
  const meta = loadFixture(fixtureDir || dot, 'capture_meta.json') ?? loadFixture(dot, 'capture_meta.json');
  const capturedAt = meta?.capturedAt || '2026-11-24T12:00:00Z';
  freezeDate(capturedAt);

  // Auto-inject auth cache mock for DOTs whose auth_history fixture is empty/errored.
  // When the nightly AUTH-CACHE load succeeded, a cache miss means "no records" —
  // the mock supabase provides a fresh daily_load_status so the code short-circuits.
  if (!opts.authCacheOpts) {
    const ahFixture = loadFixture(fixtureDir || dot, 'auth_history.json') ?? loadFixture(dot, 'auth_history.json');
    const ahEmpty = !ahFixture || (Array.isArray(ahFixture) && ahFixture.length === 0) || ahFixture._error;
    if (ahEmpty) opts.authCacheOpts = { supabase: buildAuthCacheSupaMock(capturedAt) };
  }

  const origKey = process.env.FMCSA_WEBKEY;
  process.env.FMCSA_WEBKEY = 'golden-test-stub';

  try {
    // 1. FMCSA lookup
    let fmcsa = null;
    let fmcsaCannotVerify = false;
    try {
      fmcsa = await fmcsaDotLookup(dot, 'golden-test-stub');
    } catch (e) {
      if (e.httpStatus === 404) {
        return { error: `DOT ${dot} not found` };
      }
      fmcsaCannotVerify = true;
      fmcsa = { cannotVerify: true, error: e.message };
    }

    // 2. Socrata authority grant date fallback (same logic as lookup.js)
    const swNotConnected = mode === 'no-sw';
    if (!fmcsaCannotVerify && fmcsa && !fmcsa.authorityGrantDate && swNotConnected) {
      const socrata = await fetchSocrataGrantDate(dot, opts.authCacheOpts || {});
      if (socrata.date) {
        fmcsa.authorityGrantDate = socrata.date;
        if (!fmcsa.filledFields?.includes('authorityGrantDate')) {
          fmcsa.filledFields = [...(fmcsa.filledFields ?? []), 'authorityGrantDate'];
        }
        if (fmcsa.sourceErrors?.authorityGrantDate) delete fmcsa.sourceErrors.authorityGrantDate;
        // If date came from earliest event (no GRANTED row), set a display label
        if (socrata.earliestEventDate && !socrata.earliestEventReason?.toUpperCase()?.startsWith('GRANT')) {
          const evtDate = new Date(socrata.earliestEventDate + 'T00:00:00');
          const label = `At least since ${(evtDate.getMonth()+1).toString().padStart(2,'0')}/${evtDate.getDate().toString().padStart(2,'0')}/${evtDate.getFullYear()} (earliest FMCSA record: ${socrata.earliestEventReason})`;
          fmcsa._authorityGrantDateLabel = label;
        }
      } else if (socrata.error) {
        fmcsa.sourceErrors = fmcsa.sourceErrors ?? {};
        fmcsa.sourceErrors.authorityGrantDate = socrata.error;
      }
      if (socrata.reinstatementNote) fmcsa._authorityReinstatementNote = socrata.reinstatementNote;
    }

    // 3. Insurance lookup (fetch-based history + DB-based cancellation)
    const history = await fetchInsuranceHistory(dot);
    const insurance = buildInsuranceResult(dot, history);

    // 4. Chameleon mock (from enforcement DB fixtures, or override for scenario tests)
    const chameleon = opts.chameleonOverride || buildChameleonResponse(dot);

    // 5. SaferWatch response (SW mode only — parse saved XML)
    let sw = null;
    if (mode === 'sw') {
      const swXml = loadFixture(fixtureDir || dot, 'saferwatch.xml') ?? loadFixture(dot, 'saferwatch.xml');
      sw = parseSaferWatchXml(swXml);
    }

    // 5b. SMS BASIC estimates (from fixtures, same logic as lookup.js)
    let sms = null;
    const smsEstRow = SMS_ESTIMATES.get(dot);
    if (smsEstRow && SMS_META) {
      sms = buildSmsOverlay(smsEstRow, SMS_META.dataset_as_of);
    }

    // 6. Merge
    const { autoFilled, fieldSources, serverFields } = mergeResults({
      fmcsa: fmcsaCannotVerify ? null : fmcsa,
      sw,
      insurance,
      chameleon,
      swNotConnected,
      sms,
    });

    // 7. Inject national average OOS cache
    if (OOS_AVERAGES) {
      serverFields.nationalAvgOosCached = OOS_AVERAGES;
    }

    // 8. Simulate frontend applyServerMerged: browser receives autoFilled from
    //    /lookup and uses those values directly — no re-derivation from raw responses.
    //    Boolean fields stored as strings in autoFilled are converted back.
    const BOOL_FIELDS = new Set([
      'activeFederalOOS', 'hasBrokerAuthority', 'bipdCancelPending', 'bipdCancelLapsed',
      'pendingInsuranceCancellation', 'fmcsaChameleonNotReviewed',
      'fmcsaEmailNotReviewed', 'fmcsaChameleonTimedOut', 'drugAlcoholViolation',
    ]);
    const browserData = {};
    for (const [k, entry] of Object.entries(autoFilled)) {
      if (BOOL_FIELDS.has(k)) {
        browserData[k] = entry.value === 'true' ? true : entry.value === 'false' ? false : null;
      } else {
        browserData[k] = entry.value;
      }
    }
    // Display metadata from serverFields (same fields applyServerMerged spreads)
    for (const f of ['oosWinLabel','truckOosPctAlt','truckOosPctAltSrc','driverOosPctAlt','driverOosPctAltSrc',
                     'driverInspections24mo','_basicSufficiency',
                     'insuranceHistoryNotReviewed','insuranceHistoryIncomplete','sourceErrors','lookupSourceFailures',
                     'nationalAvgOosCached','swNotConnected','authorityReinstatementNote',
                     'authorityReinstatement','authorityDateMismatchNote','authorityGrantDateLabel',
                     'insuranceNoSocrataRows']) {
      if (serverFields[f] !== undefined) browserData[f] = serverFields[f];
    }
    if (serverFields.swDrugAlcohol?.source) {
      browserData.drugAlcoholSource = serverFields.swDrugAlcohol.source;
    }
    if (serverFields.smsDrugAlcohol?.source) {
      browserData.drugAlcoholSource = serverFields.smsDrugAlcohol.source;
    }
    // Fixed dispatcher inputs
    if (!browserData.dispatcherPhone && fmcsa?.phone) browserData.dispatcherPhone = fmcsa.phone;
    if (!browserData.dispatcherEmail && fmcsa?.email) browserData.dispatcherEmail = fmcsa.email;
    // Scenario tests can inject a contactEmail for email identity checks
    if (opts.contactEmail) browserData.contactEmail = opts.contactEmail;

    const savedLookup = { auto_filled: autoFilled, server_fields: serverFields, field_sources: fieldSources };
    const carrierData = applyToSubmission(savedLookup, browserData);

    // 9b. Simulate /run: stamp server's fieldSources into carrierData (same as vetting.js)
    carrierData._fieldSources = fieldSources;

    // 10. Run rules with precision-transportation settings (or per-variant override)
    const cfg = opts.settingsOverride ? { ...CFG, ...opts.settingsOverride } : CFG;
    const result = runVettingRules(carrierData, cfg);

    // Stash notes (same as /run)
    if (result.notes?.length) carrierData._notes = result.notes;

    // 11. PDF sanity check + text extraction for content assertions
    // Simulate /pdf: read fieldSources from carrierData._fieldSources (not passed directly)
    let pdfOk = false;
    let pdfText = '';
    try {
      const buf = await generateVettingPDF({
        carrierData,
        verdict:      result.verdict,
        tier:         result.tier,
        reasons:      result.reasons,
        warnings:     result.warnings ?? [],
        notes:        carrierData._notes ?? [],
        authorityDays: result.authorityDays,
        override:     null,
        generatedAt:  new Date(),
        recordId:     '00000000-0000-0000-0000-golden000001',
        settings:     cfg,
        brokerName:   'Golden Test Brokerage',
        fieldSources: carrierData._fieldSources ?? {},
        timesUsed:    0,
        reissued:     false,
      });
      pdfOk = Buffer.isBuffer(buf) && buf.length > 500 && buf.slice(0, 4).toString() === '%PDF';

      // Extract PDF text via pdftotext for content assertions
      if (pdfOk) {
        const tmpPath = join(__dirname, `_tmp_${dot}_${mode}.pdf`);
        try {
          writeFileSync(tmpPath, buf);
          pdfText = execSync(`pdftotext "${tmpPath}" -`, { encoding: 'utf8', timeout: 5000 });
        } catch { /* pdftotext not available — skip text assertions */ }
        try { unlinkSync(tmpPath); } catch {}
      }
    } catch (e) {
      console.error(`[GOLDEN] PDF failed for DOT ${dot} (${mode}): ${e.message}`);
    }

    // 12. Edit detection — golden inputs are fixed, so there should be zero edits
    const edits = detectEdits(autoFilled, browserData);

    return {
      verdict:    result.verdict,
      tier:       result.tier,
      reasons:    result.reasons,
      warnings:   result.warnings,
      notes:      result.notes,
      pdfOk,
      pdfText,
      edits,
      fieldSources,
      carrierName: carrierData.carrierName || fmcsa?.carrierName || '',
      // Expose internals for override PDF re-generation in golden tests
      _carrierData:  carrierData,
      _authorityDays: result.authorityDays,
    };
  } finally {
    unfreezeDate();
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.FMCSA_WEBKEY;
    else process.env.FMCSA_WEBKEY = origKey;
  }
}

// ── Test runner ─────────────────────────────────────────────────────────────

function assert(cond, msg) { if (!cond) throw new Error(msg); }

export default async function goldenTests() {
  const results = [];
  // Discover real DOTs (pure numeric dirs) and synthetic variants (e.g. 2405573_conditional)
  const allDirs = readdirSync(FIXTURES).filter(d => /^\d+(_\w+)?$/.test(d));
  const dots = allDirs.filter(d => /^\d+$/.test(d));
  const variants = allDirs.filter(d => /_\w+$/.test(d));

  // Load golden.json if it exists
  const goldenPath = join(__dirname, 'golden.json');
  const GOLDEN = existsSync(goldenPath)
    ? JSON.parse(readFileSync(goldenPath, 'utf8'))
    : null;

  for (const dot of dots) {
    for (const mode of ['no-sw', 'sw']) {
      const name = `DOT ${dot} [${mode}]`;
      try {
        const actual = await runPipeline(dot, mode);

        if (actual.error) {
          results.push({ name, pass: false, error: actual.error });
          continue;
        }

        // If golden.json exists, check assertions
        if (GOLDEN) {
          const spec = GOLDEN[dot];
          if (!spec) {
            results.push({ name: `DOT ${dot}: no golden spec`, pass: false, error: 'Missing from golden.json' });
            continue;
          }
          const expected = spec[mode];
          if (!expected) { results.push({ name, pass: true, skipped: true }); continue; }

          // Update name with carrier name
          const fullName = `DOT ${dot} (${spec.name || dot}) [${mode}]`;

          // Verdict check
          assert(actual.verdict === expected.verdict,
            `verdict: expected ${expected.verdict}, got ${actual.verdict}\n  reasons: ${JSON.stringify(actual.reasons)}\n  warnings: ${JSON.stringify(actual.warnings)}`);

          // Key reasons check
          if (expected.keyReasons) {
            for (const kr of expected.keyReasons) {
              const allText = [...actual.reasons, ...(actual.warnings || []), ...(actual.notes || [])].join(' | ');
              assert(allText.toLowerCase().includes(kr.toLowerCase()),
                `missing key reason "${kr}" in:\n  reasons: ${JSON.stringify(actual.reasons)}\n  warnings: ${JSON.stringify(actual.warnings)}\n  notes: ${JSON.stringify(actual.notes)}`);
            }
          }

          // PDF must render
          assert(actual.pdfOk, 'PDF generation failed');

          // No false edits — golden inputs are fixed from autoFilled, so detectEdits must be empty
          const editKeys = Object.keys(actual.edits || {});
          assert(editKeys.length === 0,
            `false dispatcher edit detected: ${editKeys.join(', ')} → ${JSON.stringify(actual.edits)}`);

          // Per-DOT fieldSources assertions (regression guards)
          if (expected.fieldSources) {
            for (const [field, expectedSrc] of Object.entries(expected.fieldSources)) {
              assert(actual.fieldSources[field] === expectedSrc,
                `fieldSources.${field}: expected '${expectedSrc}', got '${actual.fieldSources[field]}'`);
            }
          }

          // No camelCase field names on the cert (data sources footer regression guard)
          if (actual.pdfText) {
            const footerMatch = actual.pdfText.match(/Data sources\s*(?:—|--)([\s\S]*)/);
            if (footerMatch) {
              const camel = footerMatch[0].match(/\b[a-z]+[A-Z][a-zA-Z]*\b/g);
              assert(!camel, `Data sources footer contains camelCase: ${camel}`);
            }
          }

          // PDF text assertions (requires pdftotext on PATH)
          if (expected.pdfContains && actual.pdfText) {
            for (const needle of expected.pdfContains) {
              assert(actual.pdfText.includes(needle),
                `PDF text missing "${needle}"`);
            }
          }
          if (expected.pdfNotContains && actual.pdfText) {
            for (const needle of expected.pdfNotContains) {
              assert(!actual.pdfText.includes(needle),
                `PDF text must NOT contain "${needle}" but it does`);
            }
          }

          // Override PDF test: re-generate cert with override applied, check assertions
          if (expected.overrideTest && actual._carrierData) {
            const ovBuf = await generateVettingPDF({
              carrierData:  actual._carrierData,
              verdict:      'APPROVED WITH OVERRIDE',
              tier:         actual.tier,
              reasons:      actual.reasons,
              warnings:     actual.warnings ?? [],
              notes:        actual.notes ?? [],
              authorityDays: actual._authorityDays,
              override:     { managerName: 'Golden Test Manager', reason: 'Golden override test', overrideUserEmail: 'test@example.com', originalVerdict: actual.verdict },
              generatedAt:  new Date(),
              recordId:     '00000000-0000-0000-0000-golden000002',
              settings:     CFG,
              brokerName:   'Golden Test Brokerage',
              fieldSources: actual.fieldSources ?? {},
              timesUsed:    0,
              reissued:     false,
            });
            let ovText = '';
            if (Buffer.isBuffer(ovBuf) && ovBuf.length > 500) {
              const tmpPath = join(__dirname, `_tmp_${dot}_${mode}_ov.pdf`);
              try {
                writeFileSync(tmpPath, ovBuf);
                ovText = execSync(`pdftotext "${tmpPath}" -`, { encoding: 'utf8', timeout: 5000 });
              } catch { /* pdftotext not available */ }
              try { unlinkSync(tmpPath); } catch {}
            }
            if (ovText) {
              for (const needle of (expected.overrideTest.pdfContains || [])) {
                assert(ovText.includes(needle), `Override PDF text missing "${needle}"`);
              }
              for (const needle of (expected.overrideTest.pdfNotContains || [])) {
                assert(!ovText.includes(needle), `Override PDF text must NOT contain "${needle}" but it does`);
              }
            }
          }

          results.push({ name: fullName, pass: true });
        } else {
          // No golden.json — just run and report (discovery mode)
          results.push({ name, pass: true, verdict: actual.verdict, reasons: actual.reasons, warnings: actual.warnings, notes: actual.notes, pdfOk: actual.pdfOk });
        }
      } catch (e) {
        results.push({ name, pass: false, error: e.message });
      }
    }
  }

  // ── Synthetic variants (e.g. 2405573_conditional) ──────────────────────────
  for (const variantDir of variants) {
    const baseDot = variantDir.split('_')[0];
    for (const mode of ['no-sw', 'sw']) {
      const name = `DOT ${variantDir} [${mode}]`;
      try {
        // Load per-variant settings overrides if present
        const settingsOverride = loadFixture(variantDir, 'settings_override.json') || undefined;
        const actual = await runPipeline(baseDot, mode, variantDir, { settingsOverride });

        if (actual.error) {
          results.push({ name, pass: false, error: actual.error });
          continue;
        }

        if (GOLDEN) {
          const spec = GOLDEN[variantDir];
          if (!spec) {
            results.push({ name: `DOT ${variantDir}: no golden spec`, pass: false, error: 'Missing from golden.json' });
            continue;
          }
          const expected = spec[mode];
          if (!expected) { results.push({ name, pass: true, skipped: true }); continue; }

          const fullName = `DOT ${variantDir} (${spec.name || variantDir}) [${mode}]`;

          assert(actual.verdict === expected.verdict,
            `verdict: expected ${expected.verdict}, got ${actual.verdict}\n  reasons: ${JSON.stringify(actual.reasons)}\n  warnings: ${JSON.stringify(actual.warnings)}`);

          if (expected.keyReasons) {
            for (const kr of expected.keyReasons) {
              const allText = [...actual.reasons, ...(actual.warnings || []), ...(actual.notes || [])].join(' | ');
              assert(allText.toLowerCase().includes(kr.toLowerCase()),
                `missing key reason "${kr}" in:\n  reasons: ${JSON.stringify(actual.reasons)}\n  warnings: ${JSON.stringify(actual.warnings)}\n  notes: ${JSON.stringify(actual.notes)}`);
            }
          }

          assert(actual.pdfOk, 'PDF generation failed');

          if (expected.fieldSources) {
            for (const [field, expectedSrc] of Object.entries(expected.fieldSources)) {
              assert(actual.fieldSources[field] === expectedSrc,
                `fieldSources.${field}: expected '${expectedSrc}', got '${actual.fieldSources[field]}'`);
            }
          }

          if (expected.pdfContains && actual.pdfText) {
            for (const needle of expected.pdfContains) {
              assert(actual.pdfText.includes(needle), `PDF text missing "${needle}"`);
            }
          }
          if (expected.pdfNotContains && actual.pdfText) {
            for (const needle of expected.pdfNotContains) {
              assert(!actual.pdfText.includes(needle), `PDF text must NOT contain "${needle}" but it does`);
            }
          }

          results.push({ name: fullName, pass: true });
        } else {
          results.push({ name, pass: true, verdict: actual.verdict, reasons: actual.reasons, warnings: actual.warnings, notes: actual.notes, pdfOk: actual.pdfOk });
        }
      } catch (e) {
        results.push({ name, pass: false, error: e.message });
      }
    }
  }

  // ── Scenario tests ──────────────────────────────────────────────────────────

  // Fix 3: UGN census_fail — census unreachable but v5 chameleon cache has email.
  // Old code: hasCensusFallback required non-null email → false when email=null → HOLD.
  // New code: hasCensusFallback only checks censusCachedAt → true → email check runs → APPROVE.
  {
    const name = 'UGN census_fail (null cached email) [no-sw]';
    try {
      const chameleonOverride = {
        notReviewed: true,
        censusCachedAt: '2026-11-25T06:00:00Z',
        fmcsaRegisteredEmail: null,   // v5 cache, carrier has no email on file
        fmcsaRegisteredPhone: null,
        fmcsaRegisteredAddress: null,
        timedOut: true,
      };
      const actual = await runPipeline('2939905', 'no-sw', null, {
        chameleonOverride,
        contactEmail: 'dispatch@ugnlogistics.com',
      });
      assert(actual.verdict === 'APPROVE',
        `expected APPROVE, got ${actual.verdict}\n  reasons: ${JSON.stringify(actual.reasons)}\n  warnings: ${JSON.stringify(actual.warnings)}`);
      const allText = [...actual.reasons, ...(actual.warnings || []), ...(actual.notes || [])].join(' | ');
      assert(!allText.toLowerCase().includes('census unreachable'),
        `should NOT contain "census unreachable" but got:\n  ${allText}`);
      assert(!allText.toLowerCase().includes('census was unreachable'),
        `should NOT contain "census was unreachable" but got:\n  ${allText}`);
      results.push({ name, pass: true });
    } catch (e) {
      results.push({ name, pass: false, error: e.message });
    }
  }

  // Fix 3: UGN census_fail — email MATCH from cache.
  // Chameleon cache fallback provides the carrier's registered email; identity check
  // compares dispatcher-entered email against cache and returns MATCH.
  {
    const name = 'UGN census_fail (email MATCH from cache) [no-sw]';
    try {
      const chameleonOverride = {
        notReviewed: true,
        censusCachedAt: '2026-11-25T06:00:00Z',
        fmcsaRegisteredEmail: 'dispatch@ugnlogistics.com',
        fmcsaRegisteredPhone: '2677026001',
        fmcsaRegisteredAddress: '745 BRISTOL PIKE, MORRISVILLE, PA',
        timedOut: true,
      };
      const actual = await runPipeline('2939905', 'no-sw', null, {
        chameleonOverride,
        contactEmail: 'dispatch@ugnlogistics.com',
      });
      assert(actual.verdict === 'APPROVE',
        `expected APPROVE, got ${actual.verdict}\n  reasons: ${JSON.stringify(actual.reasons)}\n  warnings: ${JSON.stringify(actual.warnings)}`);
      const allText = [...actual.reasons, ...(actual.warnings || []), ...(actual.notes || [])].join(' | ');
      assert(!allText.toLowerCase().includes('census unreachable'),
        `should NOT contain "census unreachable" but got:\n  ${allText}`);
      assert(!allText.toLowerCase().includes('census was unreachable'),
        `should NOT contain "census was unreachable" but got:\n  ${allText}`);
      results.push({ name, pass: true });
    } catch (e) {
      results.push({ name, pass: false, error: e.message });
    }
  }

  // ── Monitoring golden mode ────────────────────────────────────────────────
  // Runs every golden carrier through the monitoring recheck path with the SAME
  // data as the lookup path (SMS BASICs, driver inspections, auth cache).
  // Asserts raw reasons match before filtering, then zero alertable after.

  // Build a monitoring-style FMCSA snapshot from the carrier.json fixture
  // (mirrors monitor.js fetchFMCSASnapshot logic, including driverInspections24mo).
  function buildFmcsaSnapFromFixture(dot) {
    const carrier = loadFixture(dot, 'carrier.json');
    if (!carrier) return null;
    const c = carrier?.content?.carrier || carrier?.content || carrier;
    if (!c) return null;

    function normRating(raw) {
      if (!raw) return 'None/Unrated';
      const r = raw.trim();
      if (/^S$/i.test(r) || (/satisfactory/i.test(r) && !/un/i.test(r))) return 'Satisfactory';
      if (/^U$/i.test(r) || /unsatisfactory/i.test(r)) return 'Unsatisfactory';
      if (/^C$/i.test(r) || /conditional/i.test(r)) return 'Conditional';
      return 'None/Unrated';
    }

    return {
      carrierName:          c.legalName || '',
      authorityStatus:      normalizeAuthorityStatus(c),
      contractOnlyAuthority: isContractOnly(c),
      safetyRating:         normRating(c.safetyRating),
      powerUnits:           c.totalPowerUnits != null ? String(c.totalPowerUnits) : '',
      inspections24mo:      c.vehicleInsp != null ? String(c.vehicleInsp) : '',
      driverInspections24mo: c.driverInsp != null ? String(c.driverInsp) : '',
      truckOosPct:          c.vehicleOosRate != null ? parseFloat(c.vehicleOosRate).toFixed(2) : '',
      driverOosPct:         c.driverOosRate != null ? parseFloat(c.driverOosRate).toFixed(2) : '',
      nationalAvgTruckOos:  c.vehicleOosRateNationalAverage != null ? String(c.vehicleOosRateNationalAverage) : '',
      nationalAvgDriverOos: c.driverOosRateNationalAverage != null ? String(c.driverOosRateNationalAverage) : '',
      activeFederalOOS:     !!c.outOfServiceDate,
      hasBrokerAuthority:   ['A', 'R'].includes((c.brokerAuthorityStatus || '').toUpperCase()),
      fmcsaPhone:           c.telephone || c.mcsPhone || c.phone || '',
      fmcsaLiabilityOnFile:    c.bipdInsuranceOnFile != null ? parseFloat(c.bipdInsuranceOnFile) * 1000 : null,
      fmcsaLiabilityRequired:  c.bipdRequiredAmount != null ? parseFloat(c.bipdRequiredAmount) * 1000 : null,
      fmcsaLiabilityIsRequired: (c.bipdInsuranceRequired || '').toUpperCase() || 'U',
    };
  }

  // Run one carrier through the monitoring recheck path with same data as lookup
  async function runMonitoringPipeline(dot) {
    const fmcsaSnap = buildFmcsaSnapFromFixture(dot);
    if (!fmcsaSnap) return null;

    const meta = loadFixture(dot, 'capture_meta.json');
    const capturedAt = meta?.capturedAt || '2026-11-24T12:00:00Z';

    // Build auth cache from auth_history fixture
    const ahFixture = loadFixture(dot, 'auth_history.json');
    const hasAuthHistory = ahFixture && Array.isArray(ahFixture) && ahFixture.length > 0 && !ahFixture._error;
    let earliestGrant = '';
    if (hasAuthHistory) {
      for (const row of ahFixture) {
        if ((row.reason || '').toUpperCase() === 'GRANTED' && row.status_change_date) {
          const d = row.status_change_date.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
          if (!earliestGrant || d < earliestGrant) earliestGrant = d;
        }
      }
      if (!earliestGrant) {
        for (const row of ahFixture) {
          if (row.status_change_date) {
            const d = row.status_change_date.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
            if (!earliestGrant || d < earliestGrant) earliestGrant = d;
          }
        }
      }
    }

    // SMS data from golden DB fixtures (same source as lookup pipeline)
    const smsEstRow = SMS_ESTIMATES.get(dot);
    const sms = (smsEstRow && SMS_META) ? buildSmsOverlay(smsEstRow, SMS_META.dataset_as_of) : null;

    // Build enforcement data from DB fixtures (same as chameleon.js getBadReasons)
    const dotNum = parseInt(dot, 10);
    const enfOosRows     = (ENFORCEMENT.oos_orders ?? []).filter(o => o.dot_number === dotNum);
    const enfRevRows     = (ENFORCEMENT.safer_revocations ?? []).filter(r => r.dot_number === dotNum);
    const enfNoticeRows  = (ENFORCEMENT.safer_revocation_notices ?? []).filter(n => n.dot_number === dotNum);
    const enfMotusRows   = (ENFORCEMENT.motus_suspensions ?? []).filter(m => m.dot_number === dotNum);
    const enfMotusNotice = (ENFORCEMENT.motus_suspension_notices ?? []).filter(n => n.dot_number === dotNum);
    const enfLapsed      = INSUR_CANCELLATIONS.find(c => c.dot_number === dotNum && c.status === 'lapsed') || null;

    // Mock supabase: auth cache + DLS + SMS + enforcement tables
    const mockSupabase = {
      from(table) {
        let eqFilters = {};
        const chain = {
          select()  { return chain; },
          eq(col, val) { eqFilters[col] = val; return chain; },
          limit()   { return chain; },
          upsert()  { return Promise.resolve({ data: null, error: null }); },
          maybeSingle() {
            if (table === 'fmcsa_authority_cache') {
              if (earliestGrant) {
                return Promise.resolve({ data: { dot_number: dotNum, earliest_grant_date: earliestGrant, cached_at: capturedAt } });
              }
              return Promise.resolve({ data: null });
            }
            if (table === 'daily_load_status') {
              return Promise.resolve({ data: { last_verified_at: capturedAt } });
            }
            if (table === 'sms_dataset_meta') {
              return Promise.resolve({ data: SMS_META });
            }
            if (table === 'sms_basic_estimates') {
              return Promise.resolve({ data: smsEstRow || null });
            }
            if (table === 'insurance_cancellations') {
              return Promise.resolve({ data: enfLapsed });
            }
            return Promise.resolve({ data: null });
          },
          then(resolve, reject) {
            // Enforcement tables return arrays via implicit await (no .maybeSingle)
            if (table === 'oos_orders')               return Promise.resolve({ data: enfOosRows }).then(resolve, reject);
            if (table === 'safer_revocations')        return Promise.resolve({ data: enfRevRows }).then(resolve, reject);
            if (table === 'safer_revocation_notices')  return Promise.resolve({ data: enfNoticeRows }).then(resolve, reject);
            if (table === 'motus_suspensions')         return Promise.resolve({ data: enfMotusRows }).then(resolve, reject);
            if (table === 'motus_suspension_notices')   return Promise.resolve({ data: enfMotusNotice }).then(resolve, reject);
            if (table === 'insurance_cancellations')   return Promise.resolve({ data: enfLapsed ? [enfLapsed] : [] }).then(resolve, reject);
            return Promise.resolve({ data: [] }).then(resolve, reject);
          },
        };
        return chain;
      },
    };

    // Mock fetch for SAFER HTML + Socrata auth history (monitoring fetches both)
    const origFetch = globalThis.fetch;
    const saferHtml = loadFixture(dot, 'safer.html');
    const authHist  = loadFixture(dot, 'auth_history.json');
    globalThis.fetch = async function monitorMockFetch(url) {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('safer.fmcsa.dot.gov')) {
        if (!saferHtml || (typeof saferHtml === 'object' && saferHtml._error)) {
          return { ok: false, status: 503, text: async () => '', json: async () => ({}) };
        }
        return { ok: true, status: 200, text: async () => saferHtml, json: async () => ({}) };
      }
      // Socrata auth history (yu5v-wbh6) — serve fixture instead of live call
      if (u.includes('yu5v-wbh6')) {
        const data = authHist && !authHist._error ? authHist : [];
        return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
      }
      return origFetch(url);
    };

    freezeDate(capturedAt);
    try {
      // Build pending cancellation info (same as monitor.js fetchPendingCancellation)
      const cancelRow = INSUR_CANCELLATIONS.find(c => c.dot_number === dotNum);
      const pending = cancelRow
        ? { pending: cancelRow.status !== 'lapsed', lapsed: cancelRow.status === 'lapsed', cancellationDate: cancelRow.effective_date || '' }
        : { pending: false, lapsed: false, cancellationDate: '' };
      const carrierData = await buildCarrierSnapshot(dot, fmcsaSnap, null, pending, mockSupabase, sms);
      const result = runVettingRules(carrierData, CFG);
      return {
        verdict: result.verdict,
        tier:    result.tier,
        reasons: result.reasons,
        warnings: result.warnings || [],
        notes:   result.notes || [],
        saferSnapshotDate: carrierData.saferSnapshotDate || null,
      };
    } finally {
      unfreezeDate();
      globalThis.fetch = origFetch;
    }
  }

  // Reasons the monitoring path legitimately cannot produce — only identity
  // checks require dispatcher input that isn't available during monitoring.
  // Everything else (self-enforcement, drug/alcohol via SMS, OOS rates) is now parity.
  // Drug/alcohol "not answered" is a gap ONLY for carriers not in the SMS dataset
  // (SMS fills the answer for covered carriers; uncovered ones have no data source).
  const MONITORING_KNOWN_GAPS = [
    /no phone number found/i,             // identity check (requires dispatcher input)
    /phone.*mismatch|contact.*mismatch/i, // identity check
    /free.*email|personal.*email/i,       // identity check
    /census unreachable/i,                // identity check (chameleon census)
    /drug.*alcohol.*not answered/i,       // human input, only gap for carriers not in SMS dataset
    /drug.*alcohol.*required field/i,     // human input, same as above
  ];

  function isKnownMonitoringGap(reason) {
    return MONITORING_KNOWN_GAPS.some(re => re.test(reason));
  }

  // Run every golden carrier through monitoring and compare raw reasons with lookup
  for (const dot of dots) {
    const name = `MONITOR DOT ${dot} [no-sw]`;
    try {
      // Run lookup pipeline (no-sw mode)
      const lookup = await runPipeline(dot, 'no-sw');
      if (lookup.error) { results.push({ name, pass: false, error: `lookup failed: ${lookup.error}` }); continue; }

      // Run monitoring pipeline
      const monitor = await runMonitoringPipeline(dot);
      if (!monitor) { results.push({ name, pass: false, error: 'Could not build FMCSA snapshot from fixture' }); continue; }

      const spec = GOLDEN?.[dot];
      const fullName = spec ? `MONITOR DOT ${dot} (${spec.name}) [no-sw]` : name;

      // 1. Raw reasons must match (excluding known monitoring gaps).
      //    Monitoring should NOT produce reasons that lookup doesn't, and
      //    any lookup reason missing from monitoring must be a known gap.
      const monitorOnly = monitor.reasons.filter(r => !lookup.reasons.includes(r));
      const lookupOnly  = lookup.reasons.filter(r => !monitor.reasons.includes(r));

      // Monitor-only reasons = bugs (monitoring producing false reasons)
      // Allow OOS rounding diffs: QCMobile "7.14%" vs SAFER "7.1%" for same carrier
      const monitorOnlyReal = monitorOnly.filter(r => {
        // Check if it's a rounding variant of a lookup reason
        const stripped = r.replace(/[\d.]+%/, '');
        return !lookup.reasons.some(lr => lr.replace(/[\d.]+%/, '') === stripped);
      });
      assert(monitorOnlyReal.length === 0,
        `monitoring produced reasons not in lookup:\n  monitor-only: ${JSON.stringify(monitorOnlyReal)}\n  monitor: ${JSON.stringify(monitor.reasons)}\n  lookup:  ${JSON.stringify(lookup.reasons)}`);

      // Lookup-only reasons must all be known monitoring gaps or OOS rounding variants
      const unexpectedGaps = lookupOnly.filter(r => {
        if (isKnownMonitoringGap(r)) return false;
        // Allow OOS rounding differences (QCMobile "7.14%" vs SAFER "7.1%")
        const stripped = r.replace(/[\d.]+%/, '');
        if (monitor.reasons.some(mr => mr.replace(/[\d.]+%/, '') === stripped)) return false;
        return true;
      });
      assert(unexpectedGaps.length === 0,
        `lookup reasons missing from monitoring (not a known gap):\n  unexpected: ${JSON.stringify(unexpectedGaps)}\n  monitor: ${JSON.stringify(monitor.reasons)}\n  lookup:  ${JSON.stringify(lookup.reasons)}`);

      // 2. Zero alertable reasons after filtering (carrier hasn't changed)
      const alertable = filterAlertableReasons(monitor.reasons, lookup.reasons);
      assert(alertable.length === 0,
        `monitoring would fire false alert:\n  alertable: ${JSON.stringify(alertable)}`);

      // 3. saferSnapshotDate must equal the real SAFER HTML date (not fetched_at)
      const saferHtmlForDate = loadFixture(dot, 'safer.html');
      if (saferHtmlForDate && typeof saferHtmlForDate === 'string') {
        const expectedDate = parseSaferSnapshotDate(saferHtmlForDate);
        if (expectedDate) {
          assert(monitor.saferSnapshotDate === expectedDate,
            `saferSnapshotDate: expected "${expectedDate}" from SAFER HTML, got "${monitor.saferSnapshotDate}"`);
        }
      }

      results.push({ name: fullName, pass: true });
    } catch (e) {
      results.push({ name, pass: false, error: e.message });
    }
  }

  // ── Lookup SAFER cache-hit tests ─────────────────────────────────────────
  const lookupCacheResults = await runLookupCacheTests();
  results.push(...lookupCacheResults);

  return results;
}

// ── Lookup SAFER cache-hit test ─────────────────────────────────────────────
// Proves: lookup with a fresh SAFER cache row → 0 live SAFER fetches,
// same FMCSA payload (cert fields unchanged).

export async function runLookupCacheTests() {
  const results = [];
  const DOT = '2640993'; // GULLY TRANSPORT — has SAFER data with OOS, crashes, etc.

  function assert(cond, msg) { if (!cond) throw new Error(msg); }
  function t(name, fn) { return fn().then(() => ({ name, pass: true }), e => ({ name, pass: false, error: e.message })); }

  // Parse SAFER HTML fixture into cache row shape
  const saferHtml = loadFixture(DOT, 'safer.html');
  const insp      = parseSaferInspections(saferHtml);
  const cacheRow  = {
    vehicle_insp:        insp.vehicleInsp,
    driver_insp:         insp.driverInsp,
    vehicle_oos_pct:     insp.vehicleOosPct != null ? String(insp.vehicleOosPct) : null,  // numeric(5,2) → string from PG
    driver_oos_pct:      insp.driverOosPct  != null ? String(insp.driverOosPct)  : null,
    vehicle_oos_insp:    insp.vehicleOosInsp,
    driver_oos_insp:     insp.driverOosInsp,
    safer_snapshot_date: parseSaferSnapshotDate(saferHtml),
    safer_extra: {
      phone:   parseSaferPhone(saferHtml)       || '',
      crashes: parseSaferCrashes(saferHtml)      || null,
      oos:     parseSaferOosAverages(saferHtml) || null,
      mileage: parseSaferMileage(saferHtml)     || null,
    },
    fetched_at: '2026-11-24T10:00:00Z', // well within 24h TTL
  };

  // ISO-format cache row: simulates Postgres returning safer_snapshot_date as YYYY-MM-DD
  // (the DB stores the date column as a date type, so MM/DD/YYYY from parseSaferSnapshotDate
  //  gets returned as ISO by Supabase/Postgres).
  const isoCacheRow = {
    ...cacheRow,
    safer_snapshot_date: '2026-11-24',  // ISO format, as Postgres returns it
  };

  results.push(await t('lookup-cache: ISO date in cache row → PDF shows MM/DD/YYYY not ISO', async () => {
    const origFetch = globalThis.fetch;
    const mockFetch = createFetchMock(DOT);
    globalThis.fetch = mockFetch;

    const mockSupa = {
      from(table) {
        return {
          select()       { return this; },
          eq()           { return this; },
          maybeSingle()  {
            if (table === 'safer_snapshot_cache') return Promise.resolve({ data: isoCacheRow });
            return Promise.resolve({ data: null });
          },
          upsert()       { return Promise.resolve({ data: null, error: null }); },
        };
      },
    };

    const meta = loadFixture(DOT, 'capture_meta.json');
    const capturedAt = meta?.capturedAt || '2026-11-24T12:00:00Z';
    freezeDate(capturedAt);

    const origKey = process.env.FMCSA_WEBKEY;
    process.env.FMCSA_WEBKEY = 'golden-test-stub';

    try {
      const fmcsa = await fmcsaDotLookup(DOT, 'golden-test-stub', { supabase: mockSupa });

      // The snapshot date must be formatted as MM/DD/YYYY even though the cache returned ISO
      assert(fmcsa.saferSnapshotDate === '11/24/2026',
        `saferSnapshotDate should be "11/24/2026", got "${fmcsa.saferSnapshotDate}"`);

      // Build a full pipeline PDF to verify the cert text
      const { autoFilled, fieldSources, serverFields } = mergeResults({
        fmcsa, sw: null, insurance: { bipdCancelPending: false, bipdCancelLapsed: false, history: null },
        chameleon: { notReviewed: false, matches: [], selfEnforcement: [], fmcsaRegisteredEmail: null },
        swNotConnected: true, sms: null,
      });
      const browserData = {};
      for (const [k, entry] of Object.entries(autoFilled)) browserData[k] = entry.value;
      for (const f of ['oosWinLabel','saferSnapshotDate','swNotConnected']) {
        if (serverFields[f] !== undefined) browserData[f] = serverFields[f];
      }
      const savedLookup = { auto_filled: autoFilled, server_fields: serverFields, field_sources: fieldSources };
      const carrierData = applyToSubmission(savedLookup, browserData);
      carrierData._fieldSources = fieldSources;
      const result = runVettingRules(carrierData, CFG);
      if (result.notes?.length) carrierData._notes = result.notes;

      const buf = await generateVettingPDF({
        carrierData, verdict: result.verdict, tier: result.tier,
        reasons: result.reasons, warnings: result.warnings ?? [], notes: carrierData._notes ?? [],
        authorityDays: result.authorityDays, override: null, generatedAt: new Date(),
        recordId: '00000000-0000-0000-0000-golden000002', settings: CFG,
        brokerName: 'Golden Test Brokerage', fieldSources: carrierData._fieldSources ?? {},
        timesUsed: 0, reissued: false,
      });
      assert(Buffer.isBuffer(buf) && buf.length > 500, 'PDF generation failed');

      // Extract PDF text
      let pdfText = '';
      try {
        const tmpPath = join(__dirname, '_tmp_iso_date_test.pdf');
        writeFileSync(tmpPath, buf);
        pdfText = execSync(`pdftotext "${tmpPath}" -`, { encoding: 'utf8', timeout: 5000 });
        try { unlinkSync(tmpPath); } catch {}
      } catch { /* pdftotext not available */ }

      if (pdfText) {
        assert(pdfText.includes('SAFER (as of 11/24/2026)'),
          `PDF must contain "SAFER (as of 11/24/2026)" but got: ${pdfText.match(/SAFER \(as of [^)]+\)/)?.[0] || 'not found'}`);
        assert(!pdfText.includes('SAFER (as of 2026-11-24)'),
          'PDF must NOT contain ISO-format date "SAFER (as of 2026-11-24)"');
      }
    } finally {
      globalThis.fetch = origFetch;
      process.env.FMCSA_WEBKEY = origKey;
      unfreezeDate();
    }
  }));

  results.push(await t('lookup-cache: fresh SAFER cache row → 0 live SAFER fetches, same payload', async () => {
    const origFetch = globalThis.fetch;
    let saferFetchCount = 0;
    const mockFetch = createFetchMock(DOT);

    // Wrap to count SAFER fetches
    globalThis.fetch = async function(url, ...args) {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('safer.fmcsa.dot.gov')) {
        saferFetchCount++;
        // Should NOT be reached — cache should serve it
        return mockFetch(url, ...args);
      }
      return mockFetch(url, ...args);
    };

    // Mock supabase that serves the SAFER cache row
    const mockSupa = {
      from(table) {
        let eqFilters = {};
        return {
          select()       { return this; },
          eq(col, val)   { eqFilters[col] = val; return this; },
          maybeSingle()  {
            if (table === 'safer_snapshot_cache') return Promise.resolve({ data: cacheRow });
            return Promise.resolve({ data: null });
          },
          upsert()       { return Promise.resolve({ data: null, error: null }); },
        };
      },
    };

    const meta = loadFixture(DOT, 'capture_meta.json');
    const capturedAt = meta?.capturedAt || '2026-11-24T12:00:00Z';
    freezeDate(capturedAt);

    const origKey = process.env.FMCSA_WEBKEY;
    process.env.FMCSA_WEBKEY = 'golden-test-stub';

    try {
      // Run 1: no cache (live SAFER fetch via mock)
      const baseline = await fmcsaDotLookup(DOT, 'golden-test-stub');

      // Run 2: with SAFER cache (should skip SAFER fetch)
      saferFetchCount = 0;
      const cached = await fmcsaDotLookup(DOT, 'golden-test-stub', { supabase: mockSupa });

      assert(saferFetchCount === 0, `expected 0 SAFER fetches with cache, got ${saferFetchCount}`);

      // Key cert fields must match
      assert(cached.truckOosPct  === baseline.truckOosPct,  `truckOosPct: ${cached.truckOosPct} !== ${baseline.truckOosPct}`);
      assert(cached.driverOosPct === baseline.driverOosPct, `driverOosPct: ${cached.driverOosPct} !== ${baseline.driverOosPct}`);
      assert(cached.inspections24mo  === baseline.inspections24mo,  `inspections24mo: ${cached.inspections24mo} !== ${baseline.inspections24mo}`);
      assert(cached.saferSnapshotDate === baseline.saferSnapshotDate, `saferSnapshotDate: ${cached.saferSnapshotDate} !== ${baseline.saferSnapshotDate}`);
      assert(cached.fmcsaPhone  === baseline.fmcsaPhone,   `fmcsaPhone: ${cached.fmcsaPhone} !== ${baseline.fmcsaPhone}`);
      assert(cached.nationalAvgTruckOos  === baseline.nationalAvgTruckOos,  `nationalAvgTruckOos: ${cached.nationalAvgTruckOos} !== ${baseline.nationalAvgTruckOos}`);
      assert(cached.nationalAvgDriverOos === baseline.nationalAvgDriverOos, `nationalAvgDriverOos: ${cached.nationalAvgDriverOos} !== ${baseline.nationalAvgDriverOos}`);
      assert(cached.mcs150Mileage     === baseline.mcs150Mileage,     `mcs150Mileage: ${cached.mcs150Mileage} !== ${baseline.mcs150Mileage}`);
      assert(cached.mcs150MileageYear === baseline.mcs150MileageYear, `mcs150MileageYear: ${cached.mcs150MileageYear} !== ${baseline.mcs150MileageYear}`);
    } finally {
      globalThis.fetch = origFetch;
      process.env.FMCSA_WEBKEY = origKey;
      unfreezeDate();
    }
  }));

  return results;
}
