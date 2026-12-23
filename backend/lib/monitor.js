// ── Carrier Monitoring Job ─────────────────────────────────────────────────────
// Re-checks FMCSA + SaferWatch for every active (in-transit) monitored load.
// Runs on a configurable interval (default 4 h). Alerts via email + DB on change.
// FMCSA unreachable → "Cannot Verify" alert (never a silent pass).
// FMCSA key is per-tenant (tenant_credentials). SaferWatch uses per-tenant or shared env keys.
// All pass/fail decisions use the same runVettingRules() as initial vetting —
// no separate OOS or authority logic here.

import nodemailer    from 'nodemailer';
import { XMLParser } from 'fast-xml-parser';
import { fetchSettings }   from './settings.js';
import { decrypt }         from './encryption.js';
import { runVettingRules } from './rules_engine.js';
import { fetchInsuranceHistory } from '../routes/insurance.js';
import { fetchSocrataGrantDate } from '../routes/fmcsa.js';
import { normalizeAuthorityStatus, isContractOnly } from './authority.js';
import { buildSmsOverlay, applySmsToSnapshot } from './sms.js';
import { fetchSaferCached } from './safer_cache.js';
import { SOCRATA_BASE, socrataFetch, socrataHeaders } from './socrata.js';

const FMCSA_BASE = 'https://mobile.fmcsa.dot.gov/qc/services';
const SW_BASE    = 'https://www.saferwatch.com/webservices/CarrierService32.php';

// ── Shared helpers (mirrors saferwatch.js) ────────────────────────────────────

/** Returns true if `deliveryDate` is a valid date within the next 8 hours. */
export function isDeliveryWithin8Hours(deliveryDate) {
  if (!deliveryDate) return false;
  const d = new Date(deliveryDate);
  if (isNaN(d.getTime())) return false;
  const now = Date.now();
  const diff = d.getTime() - now;
  return diff >= 0 && diff <= 8 * 60 * 60 * 1000;
}

function str(v) { return v != null ? String(v) : ''; }

/**
 * Normalize insurer name for comparison (not display).
 * Uppercases, strips punctuation, and canonicalizes common abbreviations
 * so "CANAL INSURANCE CO." == "Canal Insurance Company".
 */
export function normalizeInsurerName(name) {
  if (!name) return '';
  let n = name.replace(/\s*\((SW|FMCSA)\)\s*$/i, '').trim();
  n = n.toUpperCase().replace(/[.,'"()]/g, '').trim();
  // Canonical forms — order matters: longer phrases first
  n = n.replace(/\bRISK RETENTION GROUP\b/g, 'RRG');
  n = n.replace(/\bINCORPORATED\b/g, 'INC');
  n = n.replace(/\bCORPORATION\b/g, 'CORP');
  n = n.replace(/\bCOMPANY\b/g, 'CO');
  n = n.replace(/\bINSURANCE\b/g, 'INS');
  n = n.replace(/\s&\s/g, ' AND ');
  // Collapse whitespace
  return n.replace(/\s+/g, ' ').trim();
}

function parseMoney(raw) {
  if (raw == null || raw === '') return '';
  const n = parseFloat(String(raw).replace(/[$,\s]/g, ''));
  return isNaN(n) ? '' : String(n);
}

function normalizeDate(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdy) return `${mdy[3]}-${mdy[1].padStart(2, '0')}-${mdy[2].padStart(2, '0')}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return '';
}

function extractCargo(certData) {
  const empty = { amount: '', expiration: '' };
  if (!certData) return empty;
  const certs    = certData.Certificate;
  if (!certs) return empty;
  const certList = Array.isArray(certs) ? certs : [certs];
  for (const cert of certList) {
    const covs = cert.Coverage;
    if (!covs) continue;
    const covList = Array.isArray(covs) ? covs : [covs];
    for (const cov of covList) {
      if (/cargo/i.test(cov.type || '')) {
        return {
          amount:     parseMoney(cov.coverageLimit),
          expiration: normalizeDate(str(cov.expirationDate)),
        };
      }
    }
  }
  return empty;
}

function extractPendingCancellation(certData) {
  if (!certData) return { pending: false, cancellationDate: null };
  const certs    = certData.Certificate;
  if (!certs) return { pending: false, cancellationDate: null };
  const certList = Array.isArray(certs) ? certs : [certs];
  const today    = new Date();
  for (const cert of certList) {
    const covs = cert.Coverage;
    if (!covs) continue;
    const covList = Array.isArray(covs) ? covs : [covs];
    for (const cov of covList) {
      const raw = str(cov.cancellationDate);
      if (!raw) continue;
      const d = new Date(raw);
      if (!isNaN(d.getTime()) && d > today) {
        return { pending: true, cancellationDate: normalizeDate(raw) };
      }
    }
  }
  return { pending: false, cancellationDate: null };
}

function extractAutoLiabilityExpiration(certData) {
  if (!certData) return '';
  const certs    = certData.Certificate;
  if (!certs) return '';
  const certList = Array.isArray(certs) ? certs : [certs];
  for (const cert of certList) {
    const covs = cert.Coverage;
    if (!covs) continue;
    const covList = Array.isArray(covs) ? covs : [covs];
    for (const cov of covList) {
      if (/liab|bipd|auto/i.test(cov.type || '')) {
        return normalizeDate(str(cov.expirationDate));
      }
    }
  }
  return '';
}

// ── FMCSA helpers ─────────────────────────────────────────────────────────────

function fmcsaUrl(path, webKey) {
  return `${FMCSA_BASE}${path}?webKey=${encodeURIComponent(webKey)}&type=json`;
}

// normalizeAuthorityStatus and isContractOnly imported from ./authority.js

function normalizeFMCSARating(raw) {
  if (!raw) return 'None/Unrated';
  const r = raw.trim();
  if (/^S$/i.test(r) || (/satisfactory/i.test(r) && !/un/i.test(r))) return 'Satisfactory';
  if (/^U$/i.test(r) || /unsatisfactory/i.test(r)) return 'Unsatisfactory';
  if (/^C$/i.test(r) || /conditional/i.test(r)) return 'Conditional';
  return 'None/Unrated';
}

// Returns all fields needed by runVettingRules for a live FMCSA check.
async function fetchFMCSASnapshot(dot, webKey) {
  const res = await fetch(fmcsaUrl(`/carriers/${dot}`, webKey), {
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) throw new Error(`DOT ${dot} not found in FMCSA`);
  if (!res.ok) throw new Error(`FMCSA HTTP ${res.status}`);
  const json = await res.json();
  const c    = json?.content?.carrier || json?.content;
  if (!c) throw new Error('FMCSA returned no carrier record');

  return {
    carrierName:          c.legalName || '',
    authorityStatus:      normalizeAuthorityStatus(c),
    contractOnlyAuthority: isContractOnly(c),
    safetyRating:         normalizeFMCSARating(c.safetyRating),
    powerUnits:           c.totalPowerUnits != null ? String(c.totalPowerUnits) : '',
    inspections24mo:      c.vehicleInsp    != null ? String(c.vehicleInsp)      : '',
    driverInspections24mo: c.driverInsp   != null ? String(c.driverInsp)       : '',
    truckOosPct:          c.vehicleOosRate != null ? parseFloat(c.vehicleOosRate).toFixed(2) : '',
    driverOosPct:         c.driverOosRate  != null ? parseFloat(c.driverOosRate).toFixed(2)  : '',
    nationalAvgTruckOos:  c.vehicleOosRateNationalAverage != null ? String(c.vehicleOosRateNationalAverage) : '',
    nationalAvgDriverOos: c.driverOosRateNationalAverage  != null ? String(c.driverOosRateNationalAverage)  : '',
    activeFederalOOS:     !!c.outOfServiceDate,
    hasBrokerAuthority:   ['A', 'R'].includes((c.brokerAuthorityStatus || '').toUpperCase()),
    fmcsaPhone:           c.telephone || c.mcsPhone || c.phone || '',
    // FMCSA QCMobile insurance — amounts in $thousands → dollars
    fmcsaLiabilityOnFile:    c.bipdInsuranceOnFile  != null ? parseFloat(c.bipdInsuranceOnFile) * 1000  : null,
    fmcsaLiabilityRequired:  c.bipdRequiredAmount   != null ? parseFloat(c.bipdRequiredAmount)  * 1000  : null,
    fmcsaLiabilityIsRequired: (c.bipdInsuranceRequired || '').toUpperCase() || 'U',
    // Authority detail fields for monitoring alerts
    commonAuthorityStatus:   (c.commonAuthorityStatus   || '').toUpperCase(),
    contractAuthorityStatus: (c.contractAuthorityStatus || '').toUpperCase(),
    brokerAuthorityStatus:   (c.brokerAuthorityStatus   || '').toUpperCase(),
    allowedToOperate:        (c.allowedToOperate        || '').toUpperCase(),
  };
}

// ── SaferWatch helpers ────────────────────────────────────────────────────────

// Resolve per-tenant SW keys from DB, falling back to shared env keys.
async function resolveSwKeys(tid, supabase) {
  try {
    const { data } = await supabase
      .from('tenant_credentials')
      .select('sw_service_key, sw_customer_key')
      .eq('tenant_slug', tid)
      .single();
    if (data?.sw_service_key && data?.sw_customer_key) {
      return {
        serviceKey:  decrypt(data.sw_service_key),
        customerKey: decrypt(data.sw_customer_key),
      };
    }
  } catch (_) { /* fall through to shared env keys */ }
  return {
    serviceKey:  process.env.SAFERWATCH_SERVICE_KEY,
    customerKey: process.env.SAFERWATCH_CUSTOMER_KEY,
  };
}

// Returns full SW snapshot including BASIC scores, insurance amounts, and expiry dates.
// Returns null (not an error) when keys are not configured.
async function fetchSaferWatchSnapshot(dot, swKeys) {
  const { serviceKey, customerKey } = swKeys;
  if (!serviceKey || !customerKey) return null;

  const p = new URLSearchParams({
    Action:      'CarrierLookup',
    ServiceKey:  serviceKey,
    CustomerKey: customerKey,
    number:      dot,
  });
  const res = await fetch(`${SW_BASE}?${p}`, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`SaferWatch HTTP ${res.status}`);

  const xml    = await res.text();
  const parser = new XMLParser({
    ignoreAttributes:    false,
    attributeNamePrefix: '@_',
    isArray: (name) => ['Certificate', 'Coverage'].includes(name),
  });
  const parsed = parser.parse(xml);
  const root   = parsed['CarrierService32.CarrierLookup'];
  if (!root) throw new Error('Unexpected SaferWatch XML structure');

  const wrapper = root.ResponseDO || {};
  if (str(wrapper.status) !== 'APPROVED' || str(wrapper.action) !== 'OK') {
    throw new Error(`SaferWatch: ${str(wrapper.displayMsg) || str(wrapper.techMsg) || 'non-OK response'}`);
  }

  const details = root.CarrierDetails;
  if (!details) throw new Error('SaferWatch: no CarrierDetails');

  const safety     = details.Safety         || {};
  const inspection = details.Inspection     || {};
  const operation  = details.Operation      || {};
  const equipment  = details.Equipment      || {};
  const insurance  = details.FMCSAInsurance || {};
  const certData   = details.CertData       || null;

  const cargo    = extractCargo(certData);
  const pending  = extractPendingCancellation(certData);

  // Extract BIPD insurer name from SW's PolicyList (fallback when Socrata has no rows)
  const bipdInsurerName = (() => {
    const list = insurance?.PolicyList;
    if (!list) return null;
    const items = Array.isArray(list.PolicyItem) ? list.PolicyItem : (list.PolicyItem ? [list.PolicyItem] : []);
    for (const item of items) {
      if (str(item.insuranceType).toUpperCase() === 'BIPD') {
        return str(item.companyName).trim() || null;
      }
    }
    return items.length === 1 ? str(items[0].companyName).trim() || null : null;
  })();

  return {
    unsafeDrivingBasic:              str(safety.unsafeDrvPCT),
    hosBasic:                        str(safety.hosPCT),
    vehicleMaintenanceBasic:         str(safety.vehMaintPCT),
    driverFitnessBasic:              str(safety.drvFitPCT),
    autoLiability:                   parseMoney(insurance.bipdOnFile),
    cargoInsurance:                  cargo.amount,
    autoLiabilityExpiration:         extractAutoLiabilityExpiration(certData),
    cargoExpiration:                 cargo.expiration,
    truckOosPct:                     str(inspection.inspectVehOOSPctUS),
    driverOosPct:                    str(inspection.inspectDrvOOSPctUS),
    inspections24mo:                 str(inspection.inspectTotalUS),
    powerUnits:                      str(equipment.totalPower),
    activeFederalOOS:                str(operation.outOfService).toLowerCase() === 'yes',
    pendingInsuranceCancellation:    pending.pending,
    insuranceCancellationDate:       pending.cancellationDate,
    insuranceDataAsOf:               new Date().toISOString(),
    bipdInsurerName,
  };
}

async function fetchPendingCancellation(dot, supabase) {
  try {
    const { data: row } = await supabase
      .from('insurance_cancellations')
      .select('effective_date, status')
      .eq('dot_number', dot)
      .maybeSingle();
    if (!row) return { pending: false, lapsed: false, cancellationDate: '' };
    return {
      pending: row.status !== 'lapsed',
      lapsed:  row.status === 'lapsed',
      cancellationDate: row.effective_date || '',
    };
  } catch (e) {
    console.warn(`[MONITOR] insurance_cancellations lookup failed for DOT ${dot}: ${e.message}`);
    return { pending: false, lapsed: false, cancellationDate: '' };
  }
}

// ── Merge FMCSA + SW snapshots into a runVettingRules-compatible object ────────

export async function buildCarrierSnapshot(dot, fmcsa, sw, pending = {}, supabase = null, sms = null, saferOpts = {}) {
  // Fetch authority grant date from cache (same source as initial vetting).
  // Uses fetchSocrataGrantDate which checks fmcsa_authority_cache → DLS → live Socrata.
  let grantDate = '';
  try {
    const socrata = await fetchSocrataGrantDate(dot, { supabase: supabase || undefined });
    if (socrata.date) grantDate = socrata.date;
  } catch (e) {
    console.warn(`[MONITOR] Authority grant date fetch failed for DOT ${dot}: ${e.message}`);
  }

  const snap = {
    // From FMCSA (authoritative for authority/rating/OOS/inspections)
    carrierName:               fmcsa.carrierName,
    authorityStatus:           fmcsa.authorityStatus,
    authorityGrantDate:        grantDate,
    safetyRating:              fmcsa.safetyRating,
    powerUnits:                fmcsa.powerUnits,
    inspections24mo:           fmcsa.inspections24mo,
    driverInspections24mo:     fmcsa.driverInspections24mo ?? '',
    truckOosPct:               fmcsa.truckOosPct,
    driverOosPct:              fmcsa.driverOosPct,
    nationalAvgTruckOos:       fmcsa.nationalAvgTruckOos,
    nationalAvgDriverOos:      fmcsa.nationalAvgDriverOos,
    activeFederalOOS:          fmcsa.activeFederalOOS,
    hasBrokerAuthority:        fmcsa.hasBrokerAuthority ?? null,
    contractOnlyAuthority:     fmcsa.contractOnlyAuthority ?? false,
    fmcsaPhone:                fmcsa.fmcsaPhone ?? '',
    // Drug/alcohol is checked at booking only — never set to false in monitoring
    drugAlcoholViolation:      null,
    // Contact fields not monitorable (dispatcher enters these at booking)
    contactPhone:              '',
    contactEmail:              '',
    // Not monitorable without SW — blank unless SW provides them
    autoLiability:             '',
    cargoInsurance:            '',
    autoLiabilityExpiration:   '',
    cargoExpiration:           '',
    unsafeDrivingBasic:        '',
    crashIndicatorBasic:       '',
    hosBasic:                  '',
    vehicleMaintenanceBasic:   '',
    vehicleDriverObservedBasic: '',
    driverFitnessBasic:        '',
    hazmatBasic:               '',
    // FMCSA live insurance — used by rules engine for cross-source check
    fmcsaLiabilityOnFile:      fmcsa.fmcsaLiabilityOnFile    ?? null,
    fmcsaLiabilityRequired:    fmcsa.fmcsaLiabilityRequired  ?? null,
    fmcsaLiabilityIsRequired:  fmcsa.fmcsaLiabilityIsRequired ?? 'U',
    // Not relevant during monitoring
    carrierAssureGrade:        '',
    pendingInsuranceCancellation: !!(pending.pending || pending.lapsed),
    bipdCancelPending:           pending.pending ?? false,
    bipdCancelLapsed:            pending.lapsed  ?? false,
    bipdCancelEffectiveDate:     pending.cancellationDate ?? '',
    insuranceCancellationDate:   pending.cancellationDate ?? '',
    fmcsaCannotVerify:         false,
    // Flag so rules engine skips null drugAlcoholViolation HOLD
    _monitoringContext:        true,
  };

  if (sw) {
    // SW is more granular for OOS/inspection counts — prefer when present
    if (sw.truckOosPct)    snap.truckOosPct    = sw.truckOosPct;
    if (sw.driverOosPct)   snap.driverOosPct   = sw.driverOosPct;
    if (sw.inspections24mo) snap.inspections24mo = sw.inspections24mo;
    if (sw.powerUnits)     snap.powerUnits     = sw.powerUnits;
    // SW operation.outOfService is more reliable than FMCSA outOfServiceDate
    if (sw.activeFederalOOS) snap.activeFederalOOS = sw.activeFederalOOS;
    // BASIC scores (only available from SW)
    if (sw.unsafeDrivingBasic)      snap.unsafeDrivingBasic      = sw.unsafeDrivingBasic;
    if (sw.hosBasic)                snap.hosBasic                = sw.hosBasic;
    if (sw.vehicleMaintenanceBasic) snap.vehicleMaintenanceBasic = sw.vehicleMaintenanceBasic;
    if (sw.driverFitnessBasic)      snap.driverFitnessBasic      = sw.driverFitnessBasic;
    // Insurance amounts, expiry dates, and pending cancellation (only available from SW)
    if (sw.autoLiability)                snap.autoLiability                = sw.autoLiability;
    if (sw.cargoInsurance)               snap.cargoInsurance               = sw.cargoInsurance;
    if (sw.autoLiabilityExpiration)      snap.autoLiabilityExpiration      = sw.autoLiabilityExpiration;
    if (sw.cargoExpiration)              snap.cargoExpiration              = sw.cargoExpiration;
    if (sw.pendingInsuranceCancellation) snap.pendingInsuranceCancellation = sw.pendingInsuranceCancellation;
    if (sw.insuranceCancellationDate)    snap.insuranceCancellationDate    = sw.insuranceCancellationDate;
    if (sw.insuranceDataAsOf)            snap.insuranceDataAsOf            = sw.insuranceDataAsOf;
  }

  // SMS BASIC overlay — shared function used by both lookup_merge and monitoring.
  // Fills estimated percentiles so monitoring has the same BASIC data as initial vetting.
  // _monitoringContext stays true: it suppresses the phone-identity check and the
  // drug/alcohol "not answered" HOLD. When SMS fills drugAlcoholViolation to non-null,
  // the rules engine naturally skips the null-HOLD — no need to clear the flag.
  if (sms?.smsIsEstimated && !sw) {
    applySmsToSnapshot(snap, sms);
  }

  // Self-enforcement DB queries (same tables as chameleon.js getBadReasons).
  // Catches OOS orders, revocations, suspensions that happen mid-load.
  if (supabase) {
    try {
      const dotNum = parseInt(dot, 10) || dot;
      const [
        { data: oosRows },
        { data: revRows },
        { data: noticeRows },
        { data: motusRows },
        { data: motusNoticeRows },
        { data: lapsedRow },
      ] = await Promise.all([
        supabase.from('oos_orders')              .select('oos_reason,oos_date,rescind_date')  .eq('dot_number', dotNum).limit(5),
        supabase.from('safer_revocations')       .select('order_type_desc,effective_date')    .eq('dot_number', dotNum).limit(5),
        supabase.from('safer_revocation_notices').select('order_type_desc,serve_date')        .eq('dot_number', dotNum).limit(5),
        supabase.from('motus_suspensions')       .select('order_type_desc,effective_date')    .eq('dot_number', dotNum).limit(5),
        supabase.from('motus_suspension_notices').select('order_type_desc,serve_date')        .eq('dot_number', dotNum).limit(5),
        supabase.from('insurance_cancellations') .select('effective_date').eq('dot_number', dotNum).eq('status', 'lapsed').maybeSingle(),
      ]);

      const selfEnforcement = [];
      for (const o of (oosRows ?? [])) {
        const rescindDate = o.rescind_date ?? null;
        selfEnforcement.push({
          type: 'oos', description: `OOS order: ${o.oos_reason ?? ''}`,
          date: o.oos_date ?? null, rescindDate, stillActive: !rescindDate, eventDate: o.oos_date ?? null,
        });
        // Active OOS order overrides the FMCSA outOfServiceDate field
        if (!rescindDate) snap.activeFederalOOS = true;
      }
      for (const r of (revRows ?? [])) {
        const d = r.effective_date ?? null;
        selfEnforcement.push({ type: 'revocation', description: r.order_type_desc, date: d, rescindDate: null, stillActive: true, eventDate: d });
      }
      for (const n of (noticeRows ?? [])) {
        const serveLabel = n.serve_date ? `served ${n.serve_date}` : '(serve date unknown)';
        selfEnforcement.push({ type: 'revocation_notice', description: `Revocation notice ${serveLabel} — no effective date on record`, date: null, rescindDate: null, stillActive: false, eventDate: null });
      }
      for (const m of (motusRows ?? [])) {
        const d = m.effective_date ?? null;
        selfEnforcement.push({ type: 'suspension', description: m.order_type_desc, date: d, rescindDate: null, stillActive: true, eventDate: d });
      }
      for (const n of (motusNoticeRows ?? [])) {
        const serveLabel = n.serve_date ? `served ${n.serve_date}` : '(serve date unknown)';
        selfEnforcement.push({ type: 'suspension_notice', description: `Suspension notice ${serveLabel} — no effective date on record`, date: null, rescindDate: null, stillActive: false, eventDate: null });
      }
      if (lapsedRow) {
        selfEnforcement.push({ type: 'lapsed_bipd', description: 'Lapsed BIPD insurance, no replacement on file', date: lapsedRow.effective_date ?? null, rescindDate: null, stillActive: true, eventDate: lapsedRow.effective_date ?? null });
      }

      if (selfEnforcement.length) snap.selfEnforcement = selfEnforcement;
    } catch (e) {
      console.warn(`[MONITOR] Self-enforcement fetch failed for DOT ${dot}: ${e.message}`);
    }
  }

  // SAFER HTML OOS rates — same source as lookup to avoid rounding differences.
  // QCMobile returns raw floats (7.142857...) while SAFER shows pre-rounded "7.1%".
  // Lookup prefers SAFER; monitoring must too for parity.
  // Uses shared safer_cache: per-run Map (dedup across loads) + DB (24h TTL).
  if (!sw) {
    try {
      const saferInsp = await fetchSaferCached(dot, {
        supabase,
        runCache: saferOpts.runCache,
        stats:    saferOpts.stats,
        now:      saferOpts.now,
      });
      if (saferInsp) {
        if (saferInsp.vehicleOosPct != null) snap.truckOosPct  = parseFloat(saferInsp.vehicleOosPct).toFixed(2);
        if (saferInsp.driverOosPct  != null) snap.driverOosPct = parseFloat(saferInsp.driverOosPct).toFixed(2);
        if (saferInsp.vehicleInsp   != null) snap.inspections24mo = String(saferInsp.vehicleInsp);
        if (saferInsp.snapshotDate)          snap.saferSnapshotDate = saferInsp.snapshotDate;
      }
    } catch (e) {
      console.warn(`[MONITOR] SAFER cache fetch failed for DOT ${dot}: ${e.message}`);
    }
  }

  return snap;
}

// ── Override suppression ──────────────────────────────────────────────────────
// Maps a reason string to a stable category key. Used to detect whether a
// monitoring reason was already present (and overridden) during initial vetting.

export function categorizeReason(text) {
  if (/Auto liability insurance expired/i.test(text))        return 'auto_insurance_expired';
  if (/Auto liability insurance expires/i.test(text))        return 'auto_insurance_expiry';
  if (/Cargo insurance expired/i.test(text))                 return 'cargo_insurance_expired';
  if (/Cargo insurance expires/i.test(text))                 return 'cargo_insurance_expiry';
  if (/authority age.*could not be verified/i.test(text))      return 'data_gap';
  if (/authority age/i.test(text))                           return 'authority_age';
  if (/Operating authority/i.test(text))                     return 'authority_status';
  if (/FMCSA safety rating/i.test(text))                     return 'safety_rating';
  if (/Vehicle OOS rate.*absolute floor/i.test(text))        return 'oos_truck_floor';
  if (/Vehicle OOS rate.*hard limit/i.test(text))            return 'oos_truck_hard';
  if (/Truck OOS.*national average/i.test(text))             return 'oos_truck_yellow';
  if (/Driver OOS rate.*hard limit/i.test(text))             return 'oos_driver_hard';
  if (/Driver OOS.*national average/i.test(text))            return 'oos_driver_yellow';
  if (/active federal Out-of-Service/i.test(text))           return 'active_oos';
  if (/Ghost-carrier/i.test(text))                           return 'ghost_carrier';
  if (/Only \d+ vehicle inspection/i.test(text))             return 'low_volume';
  if (/Inspection count not provided/i.test(text))           return 'no_inspection_count';
  if (/no BASIC percentile scores/i.test(text))              return 'no_basic_data';
  if (/Unsafe Driving BASIC/i.test(text))                    return 'basic_unsafe_driving';
  if (/Crash Indicator BASIC/i.test(text))                   return 'basic_crash_indicator';
  if (/Hours of Service BASIC/i.test(text))                  return 'basic_hos';
  if (/Vehicle Maintenance BASIC/i.test(text))               return 'basic_vehicle_maintenance';
  if (/Vehicle Driver-Observed BASIC/i.test(text))           return 'basic_vehicle_driver_observed';
  if (/Driver Fitness BASIC/i.test(text))                    return 'basic_driver_fitness';
  if (/Hazardous Materials BASIC/i.test(text))               return 'basic_hazmat';
  if (/drug.*alcohol|alcohol.*drug/i.test(text))             return 'drug_alcohol_violation';
  if (/broker authority/i.test(text))                        return 'broker_authority';
  if (/contact.*mismatch|phone.*mismatch/i.test(text))       return 'contact_mismatch';
  if (/free.*email|personal.*email/i.test(text))             return 'free_email';
  if (/Carrier Assure grade/i.test(text))                    return 'carrier_assure_grade';
  if (/Pending insurance cancellation/i.test(text))          return 'pending_cancellation';
  if (/FMCSA.*unreachable/i.test(text))                      return 'fmcsa_cannot_verify';
  // Data-gap reasons — missing data, not a real carrier change
  if (/could not be verified/i.test(text))                    return 'data_gap';
  if (/not reviewed/i.test(text))                             return 'data_gap';
  if (/FMCSA did not respond/i.test(text))                    return 'data_gap';
  if (/no phone number found/i.test(text))                    return 'data_gap';
  if (/0 vehicle inspections/i.test(text))                    return 'data_gap';
  // Fallback: use raw text prefix — guarantees unknown reasons always alert
  return `unknown:${text.slice(0, 40)}`;
}

// When a lower-severity reason was overridden, a higher-severity escalation
// of the same issue should still trigger an alert.
// Key = overridden category, Value = escalated categories that must still alert.
const ESCALATIONS = {
  'auto_insurance_expiry':  ['auto_insurance_expired'],
  'cargo_insurance_expiry': ['cargo_insurance_expired'],
  'oos_truck_yellow':       ['oos_truck_floor', 'oos_truck_hard'],
  'oos_driver_yellow':      ['oos_driver_hard'],
  'authority_age':          ['authority_status'],  // age HOLD → authority revoked RED
};

// Data-gap reasons represent missing data, not real carrier status changes.
// They must NEVER fire a "Carrier Status Change" alert.
// no_basic_data and low_volume are NOT here — monitoring now has SMS BASICs
// and driverInspections24mo, so those reasons only fire when the lookup path
// would also produce them.
const DATA_GAP_CATEGORIES = new Set([
  'data_gap',            // "could not be verified", "not reviewed", "FMCSA did not respond", etc.
  'no_inspection_count', // "Inspection count not provided" — not available from QCMobile
]);

/**
 * Given the current vetting reasons and the reasons that were overridden at
 * booking time, return only the reasons that need a new alert:
 *  - Data-gap reasons → always suppress (not real changes)
 *  - New category not present at override time → alert
 *  - Same category as overridden reason → suppress
 *  - Escalation of an overridden reason (HOLD → RED) → alert
 */
export function filterAlertableReasons(currentReasons, overriddenReasons) {
  // Always strip data-gap reasons — they are never alertable
  const realReasons = currentReasons.filter(r => !DATA_GAP_CATEGORIES.has(categorizeReason(r)));
  if (!overriddenReasons?.length) return realReasons;

  const overriddenCats = new Set(overriddenReasons.map(categorizeReason));

  // Build set of categories that are escalations of any overridden category
  const escalatedFromOverride = new Set();
  for (const overCat of overriddenCats) {
    for (const escalated of (ESCALATIONS[overCat] || [])) {
      escalatedFromOverride.add(escalated);
    }
  }

  return realReasons.filter(reason => {
    const cat = categorizeReason(reason);
    if (escalatedFromOverride.has(cat)) return true;  // severity increased → alert
    if (overriddenCats.has(cat))        return false; // same issue, already overridden → suppress
    return true;                                       // new issue → alert
  });
}

/**
 * Given reasons that passed the booking-baseline filter, suppress any whose
 * category was already alerted on a previous monitoring run for this load.
 * Re-alert only if the category is an ESCALATION of a previously-alerted one.
 */
export function filterDeduplicatedReasons(reasons, alertedCategories) {
  if (!alertedCategories?.length) return reasons;
  const alertedSet = new Set(alertedCategories);

  // Build set of categories that are escalations of any previously-alerted category
  const escalatedFromAlerted = new Set();
  for (const prevCat of alertedSet) {
    for (const esc of (ESCALATIONS[prevCat] || [])) {
      escalatedFromAlerted.add(esc);
    }
  }

  return reasons.filter(reason => {
    const cat = categorizeReason(reason);
    if (escalatedFromAlerted.has(cat)) return true;  // escalation → re-alert
    if (alertedSet.has(cat))           return false; // same category → suppress
    return true;                                      // new category → alert
  });
}

// Reword insurance-expiry reasons for monitoring context (carrier is already on a load).
function monitorReason(text) {
  return text.replace(/— confirm renewal before booking/gi,
    '— confirm renewal, carrier is on an active load');
}

// ── Email ─────────────────────────────────────────────────────────────────────

/**
 * Resolve the to-address list. Uses alertRecipients from settings if non-empty,
 * otherwise falls back to the tenant account email.
 */
function resolveRecipients(settings, tenantEmail) {
  const raw = (settings?.alertRecipients ?? '').trim();
  if (raw) {
    const list = raw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    if (list.length) return list.join(', ');
  }
  return tenantEmail || null;
}

async function sendAlertEmail(load, issues, alertType, settings, tenantEmail) {
  const to = resolveRecipients(settings, tenantEmail);
  if (!process.env.SMTP_HOST || !to) return;

  const transport = nodemailer.createTransport({
    host:   process.env.SMTP_HOST,
    port:   parseInt(process.env.SMTP_PORT || '587'),
    secure: false,
    auth:   { user: process.env.SMTP_USERNAME, pass: process.env.SMTP_PASSWORD },
  });

  const isCannotVerify = alertType === 'cannot_verify';
  const subject = isCannotVerify
    ? `CANNOT VERIFY — ${load.carrier_name || load.dot_number} (Load ${load.load_ref})`
    : `CARRIER ALERT — ${load.carrier_name || load.dot_number} (Load ${load.load_ref}) — Status Changed`;

  const now       = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  const issueList = issues.map(i => `<li>${i}</li>`).join('');

  const html = `
    <p><strong>${isCannotVerify ? 'Cannot Verify Carrier Status' : 'Carrier Status Change Detected'}</strong></p>
    <p><strong>Carrier:</strong> ${load.carrier_name || 'Unknown'} — DOT ${load.dot_number}</p>
    <p><strong>Load Ref:</strong> ${load.load_ref}</p>
    <p><strong>Detected at:</strong> ${now} ET</p>
    <ul>${issueList}</ul>
    <p>${isCannotVerify
      ? 'Do not assume the carrier is still in good standing. Verify manually before the load delivers.'
      : 'Review this carrier immediately and decide whether to continue the load.'}</p>
  `;

  const from = process.env.FROM_EMAIL
    ? `"${process.env.FROM_NAME || 'Carrier Vetting'}" <${process.env.FROM_EMAIL}>`
    : process.env.SMTP_USERNAME;

  await transport.sendMail({ from, to, subject, html });
  transport.close();
}

// ── SMS BASIC estimates helper ────────────────────────────────────────────────
// Fetches SMS overlay for a DOT — same data the lookup path uses.
async function fetchSmsOverlay(dot, supabase) {
  try {
    const [{ data: meta }, { data: est }] = await Promise.all([
      supabase.from('sms_dataset_meta').select('dataset_as_of').eq('id', 'current').maybeSingle(),
      supabase.from('sms_basic_estimates').select('*').eq('dot_number', dot).maybeSingle(),
    ]);
    if (est && meta?.dataset_as_of) return buildSmsOverlay(est, meta.dataset_as_of);
  } catch (e) {
    console.warn(`[MONITOR] SMS fetch failed for DOT ${dot}: ${e.message}`);
  }
  return null;
}

// ── Core check (monitored loads) ──────────────────────────────────────────────

async function checkSingleLoad(load, settings, tenantEmail, supabase, webKey, swKeys, saferOpts = {}) {
  let issues    = [];
  let alertType = null;
  let newStatus = 'ok';
  let fmcsaFailCount = load.fmcsa_fail_count ?? 0;

  // Fetch original vetting reasons — suppress re-alerting on issues already
  // present at booking time. This covers both overrides (HOLD → booked anyway)
  // and normal APPROVEs whose reasons stayed the same.
  // Note: vetting_logs.verdict is the ORIGINAL verdict (never updated to
  // "APPROVED WITH OVERRIDE" — that lives in vetting_overrides), so we load
  // reasons regardless of verdict.
  let bookingReasons = [];
  if (load.vetting_log_id) {
    try {
      const { data: origLog } = await supabase
        .from('vetting_logs')
        .select('reasons')
        .eq('id', load.vetting_log_id)
        .single();
      bookingReasons = origLog?.reasons || [];
    } catch (_) { /* non-fatal — missing log just means no suppression */ }
  }

  try {
    // FMCSA: primary check — failure triggers cannot_verify, not a silent pass
    const fmcsaSnap = await fetchFMCSASnapshot(load.dot_number, webKey);

    // SaferWatch: secondary — adds BASIC scores, insurance amounts, expiry dates
    let swSnap = null;
    try {
      swSnap = await fetchSaferWatchSnapshot(load.dot_number, swKeys);
    } catch (swErr) {
      console.warn(`[MONITOR] SaferWatch unavailable for DOT ${load.dot_number}: ${swErr.message}`);
    }

    const [pending, sms] = await Promise.all([
      fetchPendingCancellation(load.dot_number, supabase),
      swSnap ? Promise.resolve(null) : fetchSmsOverlay(load.dot_number, supabase),
    ]);
    const carrierData = await buildCarrierSnapshot(load.dot_number, fmcsaSnap, swSnap, pending, supabase, sms, saferOpts);
    const result      = runVettingRules(carrierData, settings);

    if (result.tier !== 'GREEN') {
      const alertable = filterAlertableReasons(result.reasons, bookingReasons)
        .map(monitorReason);
      // Dedup: suppress categories already alerted on this load (re-alert only on escalation)
      const deduped = filterDeduplicatedReasons(alertable, load.alerted_categories);
      if (deduped.length > 0) {
        alertType = 'status_change';
        newStatus = 'alert';
        issues    = deduped;
      }
    }
    // FMCSA succeeded — reset consecutive failure counter
    fmcsaFailCount = 0;
  } catch (fmcsaErr) {
    fmcsaFailCount++;
    newStatus = 'cannot_verify';
    const lastOk = load.last_checked_at
      ? new Date(load.last_checked_at).toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' ET'
      : 'never verified';
    issues = [
      `FMCSA is currently unreachable — carrier status cannot be confirmed. Last successful check: ${lastOk}. Do not assume the carrier is still in good standing.`,
    ];
    // Alert after 2 consecutive failures (8 hours).
    // Exception: if delivery is within 8 hours, alert on the FIRST failure — no time to wait.
    const deliveryUrgent = isDeliveryWithin8Hours(load.delivery_date);
    const threshold = deliveryUrgent ? 1 : 2;
    if (fmcsaFailCount >= threshold) {
      alertType = 'cannot_verify';
    } else {
      console.log(`[MONITOR] FMCSA failed for load ${load.load_ref} (attempt ${fmcsaFailCount}/${threshold}) — no alert yet`);
    }
  }

  const update = {
    last_checked_at:   new Date().toISOString(),
    last_status:       newStatus,
    last_issues:       issues.length ? issues : null,
    fmcsa_fail_count:  fmcsaFailCount,
  };
  if (alertType) {
    update.last_alert_at = new Date().toISOString();
    // Merge newly-alerted categories into the persisted set
    const prevCats = Array.isArray(load.alerted_categories) ? load.alerted_categories : [];
    const newCats  = issues.map(categorizeReason);
    update.alerted_categories = [...new Set([...prevCats, ...newCats])];
  }

  await supabase.from('monitored_loads').update(update).eq('id', load.id);

  if (alertType) {
    await supabase.from('monitoring_alerts').insert({
      tenant_id:         load.tenant_id,
      monitored_load_id: load.id,
      load_ref:          load.load_ref,
      carrier_name:      load.carrier_name,
      dot_number:        load.dot_number,
      alert_type:        alertType,
      issues,
    });

    try {
      await sendAlertEmail(load, issues, alertType, settings, tenantEmail);
      console.log(`[MONITOR] Alert email sent — load ${load.load_ref} (${alertType})`);
    } catch (emailErr) {
      console.error('[MONITOR] Email send failed:', emailErr.message);
    }

    console.log(`[MONITOR] ALERT [${load.tenant_id}] — ${load.load_ref}: ${issues[0]}`);
  } else {
    console.log(`[MONITOR] OK [${load.tenant_id}] — load ${load.load_ref} (DOT ${load.dot_number})`);
  }
}

// ── Main job ──────────────────────────────────────────────────────────────────

/**
 * Check all active monitored loads (or only loads for a specific tenant).
 * Each tenant's FMCSA web key is fetched from their credentials record.
 */
export async function runMonitoringCheck(supabase, tenantId = null) {
  let query = supabase.from('monitored_loads').select('*').is('delivered_at', null);
  if (tenantId) query = query.eq('tenant_id', tenantId);
  const { data: loads, error } = await query;

  if (error) { console.error('[MONITOR] DB error:', error.message); return; }
  if (!loads?.length) { console.log('[MONITOR] No active loads.'); return; }

  console.log(`[MONITOR] Checking ${loads.length} active load(s)…`);

  // Per-run SAFER cache: deduplicates across all loads/tenants within this run.
  const saferRunCache = new Map();
  const saferStats = { cacheHits: 0, liveFetches: 0 };
  const saferOpts  = { runCache: saferRunCache, stats: saferStats };

  // Group loads by tenant to fetch credentials + settings once per tenant
  const byTenant = {};
  for (const load of loads) {
    (byTenant[load.tenant_id] ??= []).push(load);
  }

  for (const [tid, tenantLoads] of Object.entries(byTenant)) {
    let settings, tenantEmail, webKey, swKeys;
    try {
      [settings] = await Promise.all([fetchSettings(tid)]);

      const envSwTenants = (process.env.SW_ENV_TENANTS || '')
        .split(',').map(s => s.trim()).filter(Boolean);

      const [tenantRow, credRow] = await Promise.all([
        supabase.from('tenants').select('email').eq('slug', tid).single(),
        supabase.from('tenant_credentials')
          .select('sw_service_key, sw_customer_key')
          .eq('tenant_slug', tid).maybeSingle(),
      ]);

      tenantEmail = tenantRow.data?.email ?? null;
      webKey      = process.env.FMCSA_WEBKEY || null;
      const isEnvTenant = envSwTenants.includes(tid);
      swKeys = {
        serviceKey:  credRow.data?.sw_service_key  ? decrypt(credRow.data.sw_service_key)
                     : (isEnvTenant ? process.env.SAFERWATCH_SERVICE_KEY  : null),
        customerKey: credRow.data?.sw_customer_key ? decrypt(credRow.data.sw_customer_key)
                     : (isEnvTenant ? process.env.SAFERWATCH_CUSTOMER_KEY : null),
      };
    } catch (e) {
      console.warn(`[MONITOR] Could not fetch data for tenant ${tid}: ${e.message}`);
      continue;
    }

    if (!webKey) {
      console.warn(`[MONITOR] FMCSA_WEBKEY not set in environment — skipping ${tenantLoads.length} load(s)`);
      continue;
    }

    for (const load of tenantLoads) {
      await checkSingleLoad(load, settings, tenantEmail, supabase, webKey, swKeys, saferOpts);
    }
  }

  // End-of-run SAFER stats
  const uniqueDots = saferRunCache.size;
  console.log(`[MONITOR] SAFER stats: ${uniqueDots} unique DOT(s), ${saferStats.cacheHits} cache hit(s), ${saferStats.liveFetches} live fetch(es)`);
}

// ── Watched-carrier inspection polling ───────────────────────────────────────
// Polls FMCSA inspection records for every active watched carrier.
// Detects net-new inspections with OOS violations, then runs the full rules engine
// to decide whether to auto-block. Alerts when runVettingRules returns RED or YELLOW.

async function fetchFMCSAInspections(dot, webKey) {
  const url = `${FMCSA_BASE}/carriers/${dot}/inspections?webKey=${encodeURIComponent(webKey)}&type=json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`FMCSA inspections HTTP ${res.status} for DOT ${dot}`);
  const json  = await res.json();
  const items = json?.content;
  if (Array.isArray(items)) return items;
  if (Array.isArray(items?.inspection)) return items.inspection;
  return [];
}

async function sendBlockAlertEmail(carrier, newOosInspections, issues, settings, tenantEmail) {
  const to = resolveRecipients(settings, tenantEmail);
  if (!process.env.SMTP_HOST || !to) {
    console.warn('[MONITOR:WATCH] SMTP not configured or no recipient — block alert not emailed');
    return;
  }

  const transport = nodemailer.createTransport({
    host:   process.env.SMTP_HOST,
    port:   parseInt(process.env.SMTP_PORT || '587'),
    secure: false,
    auth:   { user: process.env.SMTP_USERNAME, pass: process.env.SMTP_PASSWORD },
  });

  const now          = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  const carrierLabel = `${carrier.carrier_name || 'Unknown'} — DOT ${carrier.dot_number}`;
  const subject      = `CARRIER AUTO-BLOCKED — ${carrierLabel} — New OOS Inspection`;

  const vOos = i => {
    const v = i.vehicleOosViolations ?? i.oosVehicle ?? i.vehicleOos;
    if (v == null) console.warn(`[MONITOR:WATCH] unknown OOS field shape (vehicle): ${JSON.stringify(Object.keys(i))}`);
    return v;
  };
  const dOos = i => {
    const v = i.driverOosViolations ?? i.oosDrives ?? i.driverOos;
    if (v == null) console.warn(`[MONITOR:WATCH] unknown OOS field shape (driver): ${JSON.stringify(Object.keys(i))}`);
    return v;
  };

  const inspRows = newOosInspections.map(i => `
    <tr>
      <td style="padding:4px 8px;border:1px solid #e5e7eb">${i.inspDate || '—'}</td>
      <td style="padding:4px 8px;border:1px solid #e5e7eb">${i.reportState || '—'}</td>
      <td style="padding:4px 8px;border:1px solid #e5e7eb">Level ${i.level || '—'}</td>
      <td style="padding:4px 8px;border:1px solid #e5e7eb">
        ${vOos(i)} vehicle / ${dOos(i)} driver OOS
      </td>
      <td style="padding:4px 8px;border:1px solid #e5e7eb">${i.reportNumber || '—'}</td>
    </tr>`).join('');

  const issueList = issues.map(i => `<li style="margin-bottom:4px">${i}</li>`).join('');

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:640px">
      <div style="background:#dc2626;color:#fff;padding:12px 18px;border-radius:8px 8px 0 0;
                  font-weight:700;font-size:16px">
        CARRIER AUTO-BLOCKED — New OOS Roadside Inspection
      </div>
      <div style="border:1px solid #e5e7eb;border-top:none;padding:18px;border-radius:0 0 8px 8px">
        <p><strong>Carrier:</strong> ${carrierLabel}</p>
        ${carrier.mc_number ? `<p><strong>MC:</strong> ${carrier.mc_number}</p>` : ''}
        <p><strong>Blocked at:</strong> ${now} ET</p>
        <p><strong>Reason:</strong></p>
        <ul style="margin:0 0 16px 0">${issueList}</ul>
        <p><strong>New OOS Inspections (${newOosInspections.length}):</strong></p>
        <table style="border-collapse:collapse;width:100%;font-size:12px">
          <thead>
            <tr style="background:#f3f4f6">
              <th style="padding:4px 8px;border:1px solid #e5e7eb;text-align:left">Date</th>
              <th style="padding:4px 8px;border:1px solid #e5e7eb;text-align:left">State</th>
              <th style="padding:4px 8px;border:1px solid #e5e7eb;text-align:left">Level</th>
              <th style="padding:4px 8px;border:1px solid #e5e7eb;text-align:left">OOS Violations</th>
              <th style="padding:4px 8px;border:1px solid #e5e7eb;text-align:left">Report #</th>
            </tr>
          </thead>
          <tbody>${inspRows}</tbody>
        </table>
        <p style="margin-top:16px;color:#dc2626;font-weight:700">
          This carrier has been automatically hard-blocked in the vetting system.
          Do not book until the block is reviewed and manually lifted in the Settings.
        </p>
      </div>
    </div>`;

  const from = process.env.FROM_EMAIL
    ? `"${process.env.FROM_NAME || 'Carrier Vetting'}" <${process.env.FROM_EMAIL}>`
    : process.env.SMTP_USERNAME;

  await transport.sendMail({ from, to, subject, html });
  transport.close();
}

async function checkWatchedCarrier(carrier, settings, tenantEmail, supabase, webKey, swKeys, saferOpts = {}) {
  console.log(`[MONITOR:WATCH] Checking DOT ${carrier.dot_number} (${carrier.carrier_name || '?'}) [${carrier.tenant_id}]`);

  let inspections;
  try {
    inspections = await fetchFMCSAInspections(carrier.dot_number, webKey);
  } catch (err) {
    // Do NOT update last_checked_at — carrier stays due for re-check next run
    console.warn(`[MONITOR:WATCH] DOT ${carrier.dot_number} inspections fetch failed: ${err.message} — skipping, will retry next run`);
    return;
  }

  const reportNum      = i => String(i.reportNumber || i.reportNum || i.rptNumber || '');
  const allNums        = inspections.map(reportNum).filter(Boolean);
  const known          = new Set(carrier.last_report_numbers || []);
  const newInspections = inspections.filter(i => !known.has(reportNum(i)) && reportNum(i) !== '');

  const baseUpdate = {
    last_checked_at:       new Date().toISOString(),
    last_report_numbers:   allNums,
    last_inspection_count: inspections.length,
  };

  if (newInspections.length === 0) {
    await supabase.from('watched_carriers').update(baseUpdate).eq('id', carrier.id);
    console.log(`[MONITOR:WATCH] DOT ${carrier.dot_number} — no new inspections`);
    return;
  }

  console.log(`[MONITOR:WATCH] DOT ${carrier.dot_number} — ${newInspections.length} new inspection(s)`);

  const vOos = i => {
    const v = i.vehicleOosViolations ?? i.oosVehicle ?? i.vehicleOos;
    if (v == null) console.warn(`[MONITOR:WATCH] unknown OOS field shape (vehicle) for DOT ${carrier.dot_number}: ${JSON.stringify(Object.keys(i))}`);
    return v;
  };
  const dOos = i => {
    const v = i.driverOosViolations ?? i.oosDrives ?? i.driverOos;
    if (v == null) console.warn(`[MONITOR:WATCH] unknown OOS field shape (driver) for DOT ${carrier.dot_number}: ${JSON.stringify(Object.keys(i))}`);
    return v;
  };
  // null OOS = unknown field shape → treat as not reviewed (not clean) → include in OOS list
  const newOosInspections = newInspections.filter(i => {
    const v = vOos(i), d = dOos(i);
    return v == null || d == null || v > 0 || d > 0;
  });

  if (newOosInspections.length === 0) {
    await supabase.from('watched_carriers').update(baseUpdate).eq('id', carrier.id);
    console.log(`[MONITOR:WATCH] DOT ${carrier.dot_number} — ${newInspections.length} new clean inspection(s) — no action`);
    return;
  }

  // New OOS inspections found — fetch current snapshot and run the full rules engine
  let fmcsaSnap;
  try {
    fmcsaSnap = await fetchFMCSASnapshot(carrier.dot_number, webKey);
  } catch (err) {
    // CRITICAL: do NOT update report numbers or last_checked_at.
    // These OOS inspections must be re-evaluated next run, never "consumed".
    console.warn(`[MONITOR:WATCH] DOT ${carrier.dot_number} snapshot fetch failed AFTER ${newOosInspections.length} OOS inspection(s) detected: ${err.message} — will retry next run`);
    return;
  }

  let swSnap = null;
  try {
    swSnap = await fetchSaferWatchSnapshot(carrier.dot_number, swKeys);
  } catch (swErr) {
    console.warn(`[MONITOR:WATCH] SaferWatch unavailable for DOT ${carrier.dot_number}: ${swErr.message}`);
  }

  const [pending, sms] = await Promise.all([
    fetchPendingCancellation(carrier.dot_number, supabase),
    swSnap ? Promise.resolve(null) : fetchSmsOverlay(carrier.dot_number, supabase),
  ]);
  const carrierData = await buildCarrierSnapshot(carrier.dot_number, fmcsaSnap, swSnap, pending, supabase, sms, saferOpts);
  const result      = runVettingRules(carrierData, settings);

  baseUpdate.last_truck_oos_pct    = carrierData.truckOosPct  ? parseFloat(carrierData.truckOosPct)  : null;
  baseUpdate.last_driver_oos_pct   = carrierData.driverOosPct ? parseFloat(carrierData.driverOosPct) : null;
  baseUpdate.last_inspection_count = parseInt(carrierData.inspections24mo, 10) || inspections.length;

  if (result.tier === 'GREEN') {
    // New OOS inspections exist but didn't push the carrier over any threshold — log, no block
    await supabase.from('watched_carriers').update(baseUpdate).eq('id', carrier.id);
    console.log(`[MONITOR:WATCH] DOT ${carrier.dot_number} — new OOS inspections but still GREEN — no action`);
    return;
  }

  // RED or YELLOW — block the carrier and alert
  // Dedup: suppress vetting-reason categories already alerted on this watch.
  // New-inspection detail lines always pass through (unique per report).
  const dedupedReasons = filterDeduplicatedReasons(result.reasons, carrier.alerted_categories);
  const inspectionLines = newOosInspections.map(i =>
    `New OOS inspection: ${i.inspDate || '?'}, ${i.reportState || '?'}, ` +
    `Level ${i.level || '?'} — ${vOos(i)} vehicle OOS, ${dOos(i)} driver OOS ` +
    `(Report #${reportNum(i) || '?'})`
  );
  const issues = [...dedupedReasons, ...inspectionLines];

  if (issues.length === 0) {
    // All reason categories already alerted, no new inspections — skip
    await supabase.from('watched_carriers').update(baseUpdate).eq('id', carrier.id);
    console.log(`[MONITOR:WATCH] DOT ${carrier.dot_number} — all categories already alerted — no action`);
    return;
  }

  // Determine primary threshold type for the block record
  const hardBlockTruck  = parseFloat(settings.oosHardBlockTruck)  || 35;
  const hardBlockDriver = parseFloat(settings.oosHardBlockDriver) || 7;
  const tOos = parseFloat(carrierData.truckOosPct);
  const dOosVal = parseFloat(carrierData.driverOosPct);

  let thresholdType  = 'new_oos_inspection';
  let thresholdValue = null;
  let actualValue    = null;
  if (!isNaN(tOos) && tOos > hardBlockTruck) {
    thresholdType  = 'truck_oos';
    thresholdValue = hardBlockTruck;
    actualValue    = tOos;
  } else if (!isNaN(dOosVal) && dOosVal > hardBlockDriver) {
    thresholdType  = 'driver_oos';
    thresholdValue = hardBlockDriver;
    actualValue    = dOosVal;
  }

  const { error: blockErr } = await supabase.from('carrier_blocks').insert({
    tenant_id:         carrier.tenant_id,
    dot_number:        carrier.dot_number,
    carrier_name:      carrier.carrier_name,
    mc_number:         carrier.mc_number,
    blocked_by:        'system',
    block_reason:      issues.join('; '),
    threshold_type:    thresholdType,
    threshold_value:   thresholdValue,
    actual_value:      actualValue,
    violation_details: { newInspections, newOosInspections, carrierData, vettingResult: result },
  });
  if (blockErr) console.error('[MONITOR:WATCH] Block insert failed:', blockErr.message);

  // Merge newly-alerted categories into the persisted set
  const prevCats = Array.isArray(carrier.alerted_categories) ? carrier.alerted_categories : [];
  const newCats  = dedupedReasons.map(categorizeReason);
  baseUpdate.alerted_categories = [...new Set([...prevCats, ...newCats])];

  await supabase.from('watched_carriers').update(baseUpdate).eq('id', carrier.id);

  try {
    await sendBlockAlertEmail(carrier, newOosInspections, issues, settings, tenantEmail);
    console.log(`[MONITOR:WATCH] Block alert emailed — DOT ${carrier.dot_number} [${carrier.tenant_id}]`);
  } catch (emailErr) {
    console.error('[MONITOR:WATCH] Email send failed:', emailErr.message);
  }

  console.log(`[MONITOR:WATCH] BLOCKED [${carrier.tenant_id}] — DOT ${carrier.dot_number}: ${issues[0]}`);
}

/**
 * Check all active watched carriers (or only carriers for a specific tenant).
 * Per-tenant FMCSA key fetched from tenant_credentials.
 */
export async function runWatchedCarriersCheck(supabase, tenantId = null) {
  let query = supabase.from('watched_carriers').select('*').eq('is_active', true);
  if (tenantId) query = query.eq('tenant_id', tenantId);
  const { data: carriers, error } = await query;

  if (error) { console.error('[MONITOR:WATCH] DB error:', error.message); return; }
  if (!carriers?.length) { console.log('[MONITOR:WATCH] No watched carriers.'); return; }

  console.log(`[MONITOR:WATCH] Checking ${carriers.length} watched carrier(s)…`);

  const saferRunCache = new Map();
  const saferStats = { cacheHits: 0, liveFetches: 0 };
  const saferOpts  = { runCache: saferRunCache, stats: saferStats };

  const byTenant = {};
  for (const c of carriers) {
    (byTenant[c.tenant_id] ??= []).push(c);
  }

  for (const [tid, tenantCarriers] of Object.entries(byTenant)) {
    let settings, tenantEmail, webKey, swKeys;
    try {
      [settings] = await Promise.all([fetchSettings(tid)]);

      const envSwTenants = (process.env.SW_ENV_TENANTS || '')
        .split(',').map(s => s.trim()).filter(Boolean);

      const [tenantRow, credRow] = await Promise.all([
        supabase.from('tenants').select('email').eq('slug', tid).single(),
        supabase.from('tenant_credentials')
          .select('sw_service_key, sw_customer_key')
          .eq('tenant_slug', tid).maybeSingle(),
      ]);

      tenantEmail = tenantRow.data?.email ?? null;
      webKey      = process.env.FMCSA_WEBKEY || null;
      const isEnvTenant = envSwTenants.includes(tid);
      swKeys = {
        serviceKey:  credRow.data?.sw_service_key  ? decrypt(credRow.data.sw_service_key)
                     : (isEnvTenant ? process.env.SAFERWATCH_SERVICE_KEY  : null),
        customerKey: credRow.data?.sw_customer_key ? decrypt(credRow.data.sw_customer_key)
                     : (isEnvTenant ? process.env.SAFERWATCH_CUSTOMER_KEY : null),
      };
    } catch (e) {
      console.warn(`[MONITOR:WATCH] Could not fetch data for tenant ${tid}: ${e.message}`);
      continue;
    }

    if (!webKey) {
      console.warn(`[MONITOR:WATCH] FMCSA_WEBKEY not set in environment — skipping ${tenantCarriers.length} carrier(s)`);
      continue;
    }

    for (const carrier of tenantCarriers) {
      try {
        await checkWatchedCarrier(carrier, settings, tenantEmail, supabase, webKey, swKeys, saferOpts);
      } catch (err) {
        console.error(`[MONITOR:WATCH] Unhandled error for DOT ${carrier.dot_number}: ${err.message}`);
      }
    }
  }

  console.log(`[MONITOR:WATCH] SAFER stats: ${saferRunCache.size} unique DOT(s), ${saferStats.cacheHits} cache hit(s), ${saferStats.liveFetches} live fetch(es)`);
}

// ── Post-refresh insurance & authority monitoring ─────────────────────────────
// After nightly enforcement data loads, check every carrier on an active load or
// watch list for: cancellation filed, liability drop, insurer change, authority
// change.  First check per carrier is baseline-only (no alerts).
// Dedup: skip if an unacknowledged alert exists for the same DOT + alert type +
// issue fingerprint.

export async function runPostRefreshChecks(supabase, { signal } = {}) {
  console.log('[POST-REFRESH] Starting insurance & authority checks…');
  const webKey = process.env.FMCSA_WEBKEY || null;
  if (!webKey) { console.warn('[POST-REFRESH] No FMCSA_WEBKEY — skipping'); return; }

  // Collect all unique DOTs from active loads + watched carriers
  const [loadsRes, watchRes] = await Promise.all([
    supabase.from('monitored_loads').select('id, tenant_id, dot_number, carrier_name, load_ref, last_insurer, last_authority_status, last_fmcsa_liability, baseline_saved_at').is('delivered_at', null),
    supabase.from('watched_carriers').select('id, tenant_id, dot_number, carrier_name, last_insurer, last_authority_status, last_fmcsa_liability, baseline_saved_at').eq('is_active', true),
  ]);

  const loads    = loadsRes.data  ?? [];
  const watches  = watchRes.data  ?? [];
  if (!loads.length && !watches.length) { console.log('[POST-REFRESH] No active loads or watched carriers.'); return; }

  // All items keyed by DOT for batching FMCSA calls
  const items = [...loads.map(l => ({ ...l, _table: 'monitored_loads' })),
                 ...watches.map(w => ({ ...w, _table: 'watched_carriers', load_ref: `watch:${w.dot_number}` }))];

  // Unique DOTs
  const uniqueDots = [...new Set(items.map(i => i.dot_number))];
  console.log(`[POST-REFRESH] ${uniqueDots.length} unique DOT(s) across ${loads.length} loads + ${watches.length} watched carriers`);

  // Batch FMCSA QCMobile calls: 10 in parallel, 1s delay between batches
  const snapshots = {};
  const snapErrors = {};
  for (let i = 0; i < uniqueDots.length; i += 10) {
    const batch = uniqueDots.slice(i, i + 10);
    const results = await Promise.allSettled(
      batch.map(dot => fetchFMCSASnapshot(dot, webKey).then(snap => ({ dot, snap })))
    );
    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (r.status === 'fulfilled') snapshots[r.value.dot] = r.value.snap;
      else snapErrors[batch[j]] = r.reason?.message || 'unknown error';
    }
    if (i + 10 < uniqueDots.length) await new Promise(r => setTimeout(r, 1000));
  }

  // Fetch current insurer from Socrata insurance history (same source as the certificate).
  // Batched 5 at a time with 500ms delay to stay within Socrata rate limits.
  const insurerMap = {};           // dot → insurer name string
  const insurerErrors = {};        // dot → error reason
  const noSocrataRowsSet = new Set();  // DOTs where Socrata has zero rows
  for (let i = 0; i < uniqueDots.length; i += 5) {
    const batch = uniqueDots.slice(i, i + 5);
    const results = await Promise.allSettled(
      batch.map(dot => fetchInsuranceHistory(dot, { mode: 'cron' }).then(h => ({ dot, h })))
    );
    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (r.status === 'fulfilled') {
        const { dot, h } = r.value;
        if (h.historyNotReviewed) {
          insurerErrors[dot] = h.reason || 'history not reviewed';
        } else {
          insurerMap[dot] = h.currentInsurer || 'NONE ON FILE';
          if (h.noSocrataRows) noSocrataRowsSet.add(dot);
        }
      } else {
        insurerErrors[batch[j]] = r.reason?.message || 'unknown error';
      }
    }
    if (i + 5 < uniqueDots.length) await new Promise(r => setTimeout(r, 500));
  }

  // Resolve settings + email per tenant (cached)
  const tenantCache = {};
  async function getTenantInfo(tid) {
    if (tenantCache[tid]) return tenantCache[tid];
    const [settings, tenantRow] = await Promise.all([
      fetchSettings(tid),
      supabase.from('tenants').select('email').eq('slug', tid).single(),
    ]);
    tenantCache[tid] = { settings, tenantEmail: tenantRow.data?.email ?? null };
    return tenantCache[tid];
  }

  let alertCount = 0;
  const now = new Date().toISOString();
  const swInsurerCache = new Map();  // dot → SW BIPD insurer name (cached to avoid duplicate calls)

  for (const item of items) {
    const dot = item.dot_number;
    const snap = snapshots[dot];
    let   curInsurerName = insurerMap[dot] ?? null;  // null = lookup failed or not attempted

    // If FMCSA snapshot failed, log and skip — never overwrite stored values on error
    if (!snap) {
      const reason = snapErrors[dot] || 'no snapshot returned';
      console.log(`[POST-REFRESH] DOT ${dot}: skipped (FMCSA: ${reason})`);
      continue;
    }

    // Handle DOTs where Socrata has no rows at all but QCMobile shows liability on file.
    // For SW tenants: fall back to SaferWatch's BIPD insurer name. Baseline and track it.
    // For non-SW tenants: log cleanly and skip insurer tracking (track liability amount only).
    const qcLiability = snap.fmcsaLiabilityOnFile ?? null;
    if (noSocrataRowsSet.has(dot) && curInsurerName === 'NONE ON FILE') {
      // Try SW fallback — fetch on demand, cached per DOT
      if (!swInsurerCache.has(dot)) {
        try {
          const swKeys = await resolveSwKeys(item.tenant_id, supabase);
          if (swKeys.serviceKey && swKeys.customerKey) {
            const swSnap = await fetchSaferWatchSnapshot(dot, swKeys);
            swInsurerCache.set(dot, swSnap?.bipdInsurerName || null);
          } else {
            swInsurerCache.set(dot, null); // no SW keys
          }
        } catch (e) {
          console.log(`[POST-REFRESH] DOT ${dot}: SW fallback failed (${e.message})`);
          swInsurerCache.set(dot, null);
        }
      }
      const swInsurer = swInsurerCache.get(dot);
      if (swInsurer) {
        curInsurerName = swInsurer;
        console.log(`[POST-REFRESH] DOT ${dot}: Socrata has no rows, using SW insurer: ${curInsurerName} (source: SW)`);
      } else if (qcLiability != null && qcLiability > 0) {
        console.log(`[POST-REFRESH] DOT ${dot}: insurer name unavailable, tracking liability amount only ($${Number(qcLiability).toLocaleString()} on file per FMCSA)`);
        curInsurerName = null; // skip insurer tracking, liability still tracked below
      } else {
        // Socrata has no rows AND QCMobile shows $0 or null — genuine no-coverage
        curInsurerName = 'NONE ON FILE';
      }
    }

    // If insurer lookup failed, skip insurer tracking for this DOT but still check authority/liability
    const insurerSkipped = curInsurerName === null;
    if (insurerSkipped && insurerErrors[dot]) {
      console.log(`[POST-REFRESH] DOT ${dot}: insurer lookup failed (${insurerErrors[dot]}) — insurer comparison skipped`);
    }

    const isBaseline = item.baseline_saved_at == null;
    const issues = [];

    // Build current state from FMCSA QCMobile
    const curAuthority = `${snap.commonAuthorityStatus || '?'}/${snap.contractAuthorityStatus || '?'}/${snap.allowedToOperate || '?'}/${snap.brokerAuthorityStatus || '?'}`;
    const curLiability = snap.fmcsaLiabilityOnFile ?? null;

    if (!isBaseline) {
      // Liability dropped
      if (item.last_fmcsa_liability != null && curLiability != null &&
          curLiability < item.last_fmcsa_liability) {
        issues.push(`FMCSA liability dropped from $${Number(item.last_fmcsa_liability).toLocaleString()} to $${Number(curLiability).toLocaleString()}`);
      }
      if (item.last_fmcsa_liability != null && item.last_fmcsa_liability > 0 && (curLiability === 0 || curLiability == null)) {
        issues.push('FMCSA liability dropped to $0 — carrier may have lost coverage');
      }

      // Insurer changed — only when we successfully got the current insurer
      if (!insurerSkipped && item.last_insurer &&
          normalizeInsurerName(item.last_insurer) !== normalizeInsurerName(curInsurerName)) {
        issues.push(`Insurer changed from "${item.last_insurer}" to "${curInsurerName}"`);
      }

      // Authority changed (common, contract, allowed-to-operate, broker)
      if (item.last_authority_status && item.last_authority_status !== curAuthority) {
        issues.push(`Authority status changed from ${item.last_authority_status} to ${curAuthority}`);
        // Specific alerts for high-risk authority changes
        const prevParts = (item.last_authority_status || '').split('/');
        const curParts  = curAuthority.split('/');
        const [prevCommon, prevContract, , prevBroker] = prevParts;
        const [curCommon,  curContract,  , curBroker]  = curParts;
        // Common authority lost: only alert if contract-only is not allowed,
        // OR if ALL operating authority is gone (no contract either).
        if (prevCommon === 'A' && curCommon !== 'A') {
          const { settings: tenantSettings } = await getTenantInfo(item.tenant_id);
          const contractStillActive = ['A', 'R'].includes(curContract);
          if (tenantSettings.contractOnlyAction === 'allow' && contractStillActive) {
            // Contract authority still active and tenant allows contract-only — no alert
          } else {
            issues.push('Carrier lost active common authority — review required');
          }
        }
        // Alert if ALL operating authority lost (neither common nor contract active)
        if (['A', 'R'].includes(prevCommon) || ['A', 'R'].includes(prevContract)) {
          if (!['A', 'R'].includes(curCommon) && !['A', 'R'].includes(curContract)) {
            issues.push('Carrier lost ALL operating authority — cannot operate legally');
          }
        }
        if (!['A', 'R'].includes(prevBroker) && ['A', 'R'].includes(curBroker)) {
          issues.push('Carrier gained broker authority (double-brokering risk) — carriers with broker authority not accepted');
        }
      }
    }

    // Update snapshot — only overwrite fields we successfully fetched
    const updateData = {
      last_authority_status: curAuthority,
      last_fmcsa_liability:  curLiability,
    };
    // Only update last_insurer when we got a successful insurer lookup
    if (!insurerSkipped) updateData.last_insurer = curInsurerName;
    // Set baseline timestamp on first successful run
    if (isBaseline) updateData.baseline_saved_at = now;

    await supabase.from(item._table).update(updateData).eq('id', item.id);

    // Log one line per DOT with field summary
    const fmtLiab = (v) => v != null ? `$${Number(v).toLocaleString()}` : 'null';
    const insurerPart = insurerSkipped ? 'insurer: skipped' : `insurer: ${item.last_insurer ?? 'null'} → ${curInsurerName}`;
    const liabPart    = `liability: ${fmtLiab(item.last_fmcsa_liability)} → ${fmtLiab(curLiability)}`;
    const authPart    = `authority: ${item.last_authority_status ?? 'null'} → ${curAuthority}`;

    if (isBaseline) {
      console.log(`[POST-REFRESH] DOT ${dot}: ${insurerPart}, ${liabPart}, ${authPart} — baseline`);
      continue;
    }

    if (issues.length === 0) {
      console.log(`[POST-REFRESH] DOT ${dot}: ${insurerPart}, ${liabPart}, ${authPart} — no change`);
      continue;
    }

    // Dedup: check for existing unacknowledged alert with same DOT + type
    const alertType = issues.some(i => /authority/i.test(i)) ? 'authority_change' : 'insurance_change';
    const { data: existing } = await supabase.from('monitoring_alerts')
      .select('id, issues')
      .eq('dot_number', dot)
      .eq('alert_type', alertType)
      .eq('is_acknowledged', false)
      .limit(1);

    if (existing?.length > 0) {
      const existingIssues = JSON.stringify(existing[0].issues || []);
      if (existingIssues === JSON.stringify(issues)) {
        console.log(`[POST-REFRESH] DOT ${dot}: ${insurerPart}, ${liabPart}, ${authPart} — duplicate alert skipped`);
        continue;
      }
    }

    // Create alert
    const alertRow = {
      tenant_id:    item.tenant_id,
      dot_number:   dot,
      carrier_name: item.carrier_name,
      load_ref:     item.load_ref,
      alert_type:   alertType,
      issues,
    };
    if (item._table === 'monitored_loads') alertRow.monitored_load_id = item.id;

    await supabase.from('monitoring_alerts').insert(alertRow);

    // Send email
    try {
      const { settings, tenantEmail } = await getTenantInfo(item.tenant_id);
      await sendAlertEmail(
        { carrier_name: item.carrier_name, dot_number: dot, load_ref: item.load_ref },
        issues,
        alertRow.alert_type,
        settings,
        tenantEmail
      );
    } catch (emailErr) {
      console.error(`[POST-REFRESH] Email failed for DOT ${dot}: ${emailErr.message}`);
    }

    alertCount++;
    console.log(`[POST-REFRESH] DOT ${dot}: ${insurerPart}, ${liabPart}, ${authPart} — ALERT: ${issues.join('; ')}`);
  }

  console.log(`[POST-REFRESH] Complete — ${alertCount} alert(s) created`);
}

// ── Insurance cancellation refresh (daily) ────────────────────────────────────
// Queries FMCSA data.transportation.gov c5y8-a4uz for active BMC-35 BIPD filings.
// Applies superseding check: if carrier also has BMC-91/91X with effective_date
// >= the BMC-35 effective_date, the cancellation is covered by new policy → skipped.
// Stores one row per DOT (soonest effective_date) in insurance_cancellations table.
// Deny-all RLS; service role writes bypass RLS.

const INSUR_ACTIVE_DS = 'c5y8-a4uz';
const OOS_DS          = 'p2mt-9ige';   // OOS orders
const REVOKE_DS       = 'sa6p-acbp';   // SAFER-era revocation history
const MOTUS_DS        = 'wb4f-neki';   // Motus-era revoke/suspend history

function toYmd(date = new Date()) {
  return date.getFullYear().toString() +
    (date.getMonth() + 1).toString().padStart(2, '0') +
    date.getDate().toString().padStart(2, '0');
}

function ymdToIso(ymd) {
  if (!ymd || String(ymd).length < 8) return null;
  const s = String(ymd);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

// (count check is inlined inside refreshInsuranceCancellations — no separate helper needed)

async function fetchAllSocrata(dataset, whereClause, tag, { signal } = {}) {
  const limit   = 5000;
  const results = [];
  let   offset  = 0;
  let   pageNum = 0;
  while (true) {
    if (signal?.aborted) throw new Error('aborted');
    const url = `${SOCRATA_BASE}/${dataset}.json?$where=${encodeURIComponent(whereClause)}&$limit=${limit}&$offset=${offset}`;
    const res = await socrataFetch(url, { mode: 'cron', timeoutMs: 30_000, tag: `[${tag}]`, label: `page offset=${offset}` });
    const page = await res.json();
    pageNum++;
    results.push(...page);
    console.log(`[${tag}] Page ${pageNum}: ${page.length} rows fetched (running total: ${results.length})`);
    if (page.length < limit) break;
    offset += limit;
  }
  return results;
}

// Races a load function against a hard time limit.  On timeout, aborts the load
// via AbortSignal so a timed-out load can't keep writing to the database.
// Returns { ok: true, elapsedMs } on success, { ok: false, error, elapsedMs } on failure.
// The fn receives an AbortSignal as its first argument.
export async function withLoadTimeout(tag, fn, timeoutMs = 10 * 60 * 1000) {
  const ac = new AbortController();
  const t0 = Date.now();
  const timer = new Promise((_, reject) =>
    setTimeout(() => { ac.abort(); reject(new Error('timeout')); }, timeoutMs)
  );
  try {
    await Promise.race([fn(ac.signal), timer]);
    const elapsedMs = Date.now() - t0;
    console.log(`[${tag}] Finished in ${(elapsedMs / 1000).toFixed(1)}s`);
    return { ok: true, elapsedMs };
  } catch (e) {
    ac.abort();   // ensure signal fires even on non-timeout errors
    const elapsedMs = Date.now() - t0;
    const msg = ac.signal.aborted && e.message === 'timeout'
      ? `timed out after ${(timeoutMs / 60000).toFixed(1)}min`
      : e.message;
    console.error(`[${tag}] Load failed (${(elapsedMs / 1000).toFixed(1)}s): ${msg}`);
    return { ok: false, error: msg, elapsedMs };
  }
}

// Deletes stale rows in batches via the delete_stale_batch() Postgres function so each
// DELETE is a small, index-backed statement that fits within Supabase's statement timeout.
// Returns true if sweep completed without error.
async function batchedSweep(supabase, tag, table, cutoff) {
  let total = 0;
  while (true) {
    const { data, error } = await supabase.rpc('delete_stale_batch', {
      p_table: table, p_cutoff: cutoff, p_batch_size: 500,
    });
    if (error) {
      console.error(`[${tag}] Sweep error: ${error.message}`);
      return false;
    }
    total += data ?? 0;
    if ((data ?? 0) < 500) break;
  }
  if (total > 0) console.log(`[${tag}] Sweep removed ${total} stale rows`);
  return true;
}

export async function refreshInsuranceCancellations(supabase, { signal } = {}) {
  console.log('[INSUR] Starting BIPD cancellation refresh…');
  const todayYmd     = toYmd();
  // Fetch ALL BMC-35 rows (past + future) so we can flag lapsed carriers too.
  const bmc35Where   = `ins_form_code='BMC-35' AND ins_type_code='1'`;
  const jobStartedAt = new Date().toISOString();

  try {
    // Count expected rows BEFORE fetching so we can detect any truncation.
    const countUrl = `${SOCRATA_BASE}/${INSUR_ACTIVE_DS}.json?$select=count(*)&$where=${encodeURIComponent(bmc35Where)}`;
    const countRes = await socrataFetch(countUrl, { mode: 'cron', timeoutMs: 30_000, tag: '[INSUR]', label: 'BMC-35 count' });
    const countData     = await countRes.json();
    const expectedBmc35 = parseInt(countData[0]?.count ?? '0', 10);
    console.log(`[INSUR] Expected BMC-35 total: ${expectedBmc35}`);
    if (expectedBmc35 === 0) throw new Error('count query returned 0 rows — $where filter may be broken');

    // Fetch all active BIPD records (BMC-35 and BMC-91/91X) in parallel
    const [bmc35, activePolicies] = await Promise.all([
      fetchAllSocrata(INSUR_ACTIVE_DS, bmc35Where, 'INSUR-BMC35', { signal }),
      fetchAllSocrata(INSUR_ACTIVE_DS,
        `ins_form_code IN('BMC-91','BMC-91X') AND ins_type_code='1'`, 'INSUR-ACTIVE', { signal }),
    ]);

    // Count check: if we got fewer rows than the count query reported, the fetch was
    // truncated (network error, API hiccup, undocumented limit). Clear the table so
    // every carrier shows "Not reviewed (no data)" until the next successful run.
    // Never silently serve stale or partial data as a definitive answer.
    if (bmc35.length < expectedBmc35) {
      console.error(
        `[INSUR] INCOMPLETE: fetched ${bmc35.length} of ${expectedBmc35} BMC-35 rows — ` +
        `clearing table; carriers will show "Not reviewed" until next successful run`
      );
      await supabase.from('insurance_cancellations').delete().gte('last_verified_at', '1970-01-01T00:00:00Z');
      return;
    }

    console.log(`[INSUR] BMC-35: ${bmc35.length} (confirmed ${expectedBmc35}), active policies: ${activePolicies.length}`);
    const pendingCount = bmc35.filter(r => String(r.effective_date ?? '').slice(0, 8) >= todayYmd).length;
    console.log(`[INSUR]   → ${pendingCount} pending (future), ${bmc35.length - pendingCount} past-effective`);

    // Build superseding lookup: docket_number → max effective_date of BMC-91/91X
    const activeMaxByDocket = new Map();
    for (const pol of activePolicies) {
      const docket = pol.docket_number;
      if (!docket) continue;
      const effYmd = String(pol.effective_date ?? '0').slice(0, 8);
      const prev   = activeMaxByDocket.get(docket) ?? '0';
      if (effYmd > prev) activeMaxByDocket.set(docket, effYmd);
    }

    // Filter superseded records; group by DOT keeping soonest effective_date
    const byDot = new Map();  // dot_number → row object
    let supersededCount = 0;

    for (const rec of bmc35) {
      const dot    = rec.usdot_number ? String(rec.usdot_number).trim() : null;
      const docket = rec.docket_number;
      const effYmd = String(rec.effective_date ?? '').slice(0, 8);
      if (!dot || !effYmd) continue;

      // Superseding check: does this carrier have a BMC-91/91X with
      // effective_date >= this BMC-35's effective_date?
      const latestActive = activeMaxByDocket.get(docket) ?? '0';
      if (latestActive >= effYmd) {
        supersededCount++;
        console.log(`[INSUR] DOT ${dot} BMC-35 ${effYmd} superseded by BMC-91X ${latestActive}`);
        continue;
      }

      // Classify: pending = cancellation not yet effective; lapsed = already effective, no replacement.
      const status = effYmd >= todayYmd ? 'pending' : 'lapsed';

      // Keep soonest effective_date per DOT (soonest = most urgent).
      // Pending rows take priority over lapsed rows for the same DOT:
      // if they coexist it means a replacement was filed then cancelled again,
      // so the pending cancellation is the actionable item.
      const existing = byDot.get(dot);
      const replaces = !existing ||
        (status === 'pending' && existing.status === 'lapsed') ||
        (status === existing.status && effYmd < existing._effYmd);
      if (replaces) {
        byDot.set(dot, {
          _effYmd:           effYmd,  // internal sort key, removed before upsert
          dot_number:        dot,
          docket_number:     docket,
          effective_date:    ymdToIso(effYmd),
          trans_date:        ymdToIso(String(rec.trans_date ?? '').slice(0, 8)),
          insurance_company: rec.insurance_company_name ?? null,
          max_cov_amount:    rec.max_cov_amount != null ? parseFloat(rec.max_cov_amount) : null,
          policy_no:         rec.policy_no ?? null,
          status,
          last_verified_at:  new Date().toISOString(),
        });
      }
    }

    const lapsedDots  = [...byDot.values()].filter(r => r.status === 'lapsed').length;
    const pendingDots = byDot.size - lapsedDots;
    console.log(`[INSUR] ${byDot.size} unique DOTs to store: ${pendingDots} pending, ${lapsedDots} lapsed (${supersededCount} superseded)`);

    // Upsert survivors (strip internal _effYmd key)
    if (byDot.size > 0) {
      const rows = [...byDot.values()].map(({ _effYmd, ...r }) => r);
      for (let i = 0; i < rows.length; i += 200) {
        if (signal?.aborted) throw new Error('aborted');
        const { error } = await supabase
          .from('insurance_cancellations')
          .upsert(rows.slice(i, i + 200), { onConflict: 'dot_number' });
        if (error) throw new Error(`Upsert error at offset ${i}: ${error.message}`);
      }
    }

    // Mark-and-sweep: delete rows that weren't touched this run.
    // Those are carriers whose BMC-35 was superseded by a new policy — they're now clean.
    await batchedSweep(supabase, 'INSUR', 'insurance_cancellations', jobStartedAt);

    const loadedAt = new Date().toISOString();
    const { error: dlsErr } = await supabase.from('daily_load_status').upsert(
      [{ table_name: 'insurance_cancellations', last_verified_at: loadedAt }],
      { onConflict: 'table_name' }
    );
    if (dlsErr) console.error('[INSUR] daily_load_status upsert failed:', dlsErr.message);

    console.log('[INSUR] Refresh complete');
  } catch (e) {
    console.error('[INSUR] Refresh failed:', e.message);
    throw e;
  }
}

// ── OOS / revocation / suspension daily mirrors ───────────────────────────────
// Loads enforcement datasets into Supabase so chameleon.js can query them without
// issuing per-vetting Socrata calls. Same mark-and-sweep pattern as insurance_cancellations.

function fourYearsAgoIso() {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 4);
  return d.toISOString().slice(0, 10);
}

export async function refreshOosOrders(supabase, { signal } = {}) {
  console.log('[OOS] Starting OOS orders refresh…');
  const jobStartedAt = new Date().toISOString();
  // Load all active (unrescinded) orders plus any order in the last 4 years (covers the
  // longest reasonable chameleonLookbackDays setting + one year buffer).
  const cutoff  = fourYearsAgoIso();
  const where   = `rescind_date IS NULL OR oos_date >= '${cutoff}'`;

  try {
    const countUrl = `${SOCRATA_BASE}/${OOS_DS}.json?$select=count(*)&$where=${encodeURIComponent(where)}`;
    const countRes = await socrataFetch(countUrl, { mode: 'cron', timeoutMs: 30_000, tag: '[OOS]', label: 'count' });
    const countData = await countRes.json();
    const expected  = parseInt(countData[0]?.count ?? '0', 10);
    console.log(`[OOS] Expected rows: ${expected}`);
    if (expected === 0) throw new Error('count query returned 0 rows — $where filter may be broken');

    const rows = await fetchAllSocrata(OOS_DS, where, 'OOS', { signal });

    if (rows.length < expected) {
      throw new Error(`INCOMPLETE: fetched ${rows.length} of ${expected} — aborting, table unchanged`);
    }

    // Deduplicate on conflict key before upserting — Socrata sometimes returns
    // the same (dot_number, oos_date, oos_reason) in one batch, which causes
    // "ON CONFLICT DO UPDATE command cannot affect row a second time".
    const seen = new Map();
    for (const r of rows) {
      if (!r.dot_number || !r.oos_date) continue;
      const key = `${String(r.dot_number).trim()}|${r.oos_date.slice(0, 10)}|${r.oos_reason ?? ''}`;
      seen.set(key, {
        dot_number:       String(r.dot_number).trim(),
        oos_reason:       r.oos_reason ?? '',
        oos_date:         r.oos_date.slice(0, 10),
        rescind_date:     r.rescind_date?.slice(0, 10) ?? null,
        last_verified_at: jobStartedAt,
      });
    }
    const dbRows = [...seen.values()];
    console.log(`[OOS] ${rows.length} raw → ${dbRows.length} after dedup`);

    for (let i = 0; i < dbRows.length; i += 200) {
      if (signal?.aborted) throw new Error('aborted');
      const { error } = await supabase
        .from('oos_orders')
        .upsert(dbRows.slice(i, i + 200), { onConflict: 'dot_number,oos_date,oos_reason' });
      if (error) throw new Error(`Upsert error at offset ${i}: ${error.message}`);
    }

    await batchedSweep(supabase, 'OOS', 'oos_orders', jobStartedAt);

    const loadedAt = new Date().toISOString();
    const { error: dlsErr } = await supabase.from('daily_load_status').upsert(
      [{ table_name: 'oos_orders', last_verified_at: loadedAt }],
      { onConflict: 'table_name' }
    );
    if (dlsErr) console.error('[OOS] daily_load_status upsert failed:', dlsErr.message);

    console.log(`[OOS] Refresh complete — ${dbRows.length} rows`);
  } catch (e) {
    console.error('[OOS] Refresh failed:', e.message);
    throw e;
  }
}

export async function refreshSaferRevocations(supabase, { signal } = {}) {
  console.log('[REVOKE] Starting SAFER revocations refresh…');
  const jobStartedAt = new Date().toISOString();
  // Involuntary only + last 4 years — filters out the ~1.3M historical voluntary rows
  // that caused OOM on the free Render instance.
  // ALL columns in sa6p-acbp are plain text; order2_effective_date is stored as MM/DD/YYYY.
  // date_extract_y() silently returns 0 on text columns.  ISO >= comparisons also fail
  // because '12/...' < '20...' as strings.  Match the year as the last 4 chars instead.
  // Include IS NULL rows (order issued, effective date not yet set).
  const currentYear = new Date().getFullYear();
  const cutoffYear  = currentYear - 4;
  const yearFilters = [];
  for (let y = cutoffYear; y <= currentYear; y++) yearFilters.push(`order2_effective_date LIKE '%/${y}'`);
  const where = `upper(order2_type_desc) LIKE '%INVOLUNTARY%' AND (order2_effective_date IS NULL OR ${yearFilters.join(' OR ')})`;

  // Skip the full 434K-row load when Socrata reports the dataset hasn't changed.
  // Skip only fires when BOTH target tables have a daily_load_status entry — this
  // guarantees safer_revocation_notices is populated on its first run before any skip
  // can happen.  Set FORCE_REVOKE_RELOAD=true in the cron env to bypass for one run.
  // On skip: daily_load_status is updated so the chameleon freshness check stays current.
  // A metadata fetch failure is non-fatal — proceed and load anyway.
  try {
    const metaRes = await socrataFetch(
      `https://data.transportation.gov/api/views/${REVOKE_DS}.json`,
      { mode: 'cron', timeoutMs: 10_000, tag: '[REVOKE]', label: 'metadata', fatal: false },
    );
    if (metaRes) {
      const { rowsUpdatedAt } = await metaRes.json();
      const datasetUpdatedAt  = new Date(rowsUpdatedAt * 1000);

      const [{ data: sRevoke }, { data: sNotices }] = await Promise.all([
        supabase.from('daily_load_status').select('last_verified_at').eq('table_name', 'safer_revocations').maybeSingle(),
        supabase.from('daily_load_status').select('last_verified_at').eq('table_name', 'safer_revocation_notices').maybeSingle(),
      ]);

      const bothLoaded    = sRevoke && sNotices;
      const dataUnchanged = bothLoaded && new Date(sRevoke.last_verified_at) > datasetUpdatedAt;
      const forced        = !!process.env.FORCE_REVOKE_RELOAD;

      if (dataUnchanged && !forced) {
        const now = new Date().toISOString();
        await supabase.from('daily_load_status').upsert([
          { table_name: 'safer_revocations',        last_verified_at: now },
          { table_name: 'safer_revocation_notices', last_verified_at: now },
        ], { onConflict: 'table_name' });
        console.log(`[REVOKE] Dataset unchanged since ${datasetUpdatedAt.toISOString()} — skipping; freshness updated`);
        return;
      }
      if (forced)      console.log('[REVOKE] FORCE_REVOKE_RELOAD set — bypassing skip');
      if (!bothLoaded) console.log('[REVOKE] daily_load_status incomplete — skipping skip check');
      console.log(`[REVOKE] Dataset rowsUpdatedAt ${datasetUpdatedAt.toISOString()} — proceeding with load`);
    }
  } catch (e) {
    console.warn(`[REVOKE] Freshness check failed (${e.message}) — proceeding anyway`);
  }

  try {
    const countUrl = `${SOCRATA_BASE}/${REVOKE_DS}.json?$select=count(*)&$where=${encodeURIComponent(where)}`;
    const countRes = await socrataFetch(countUrl, { mode: 'cron', timeoutMs: 30_000, tag: '[REVOKE]', label: 'count' });
    const countData = await countRes.json();
    const expected  = parseInt(countData[0]?.count ?? '0', 10);
    console.log(`[REVOKE] Expected rows: ${expected}`);
    if (expected === 0) throw new Error('count query returned 0 rows — $where filter may be broken');

    // Stream page-by-page: upsert each page immediately instead of holding all rows in memory.
    // seenKeys is intentionally scoped per-page; cross-page duplicates are handled by
    // ON CONFLICT DO UPDATE so last_verified_at stays current and the sweep won't delete them.
    const limit       = 5000;
    let   offset      = 0;
    let   fetched     = 0;
    let   upsertError = false;

    while (true) {
      if (signal?.aborted) throw new Error('aborted');
      const url = `${SOCRATA_BASE}/${REVOKE_DS}.json?$where=${encodeURIComponent(where)}&$limit=${limit}&$offset=${offset}`;
      const res = await socrataFetch(url, { mode: 'cron', timeoutMs: 30_000, tag: '[REVOKE]', label: `page offset=${offset}` });
      const page = await res.json();
      if (page.length === 0) break;
      fetched += page.length;

      // Fresh Sets each page — freed by GC before the next page loads.
      // Rows with order2_effective_date → confirmed revocations → safer_revocations.
      // Rows without order2_effective_date → notice served, no effective date on record
      //   → safer_revocation_notices (informational only, never HOLD-worthy).
      const pageKeys   = new Set();
      const noticeKeys = new Set();
      const dbPage     = [];
      const dbNotices  = [];
      for (const r of page) {
        const dot = r.dot_number ? String(r.dot_number).trim() : null;
        if (!dot) continue;

        if (r.order2_effective_date) {
          const key = `${dot}|${r.order2_effective_date.slice(0, 10)}|${r.order2_type_desc ?? ''}`;
          if (pageKeys.has(key)) continue;
          pageKeys.add(key);
          dbPage.push({
            dot_number:       dot,
            order_type_desc:  r.order2_type_desc ?? '',
            effective_date:   r.order2_effective_date.slice(0, 10),
            last_verified_at: jobStartedAt,
          });
        } else {
          const docket = r.docket_number ?? '';
          const lic    = r.type_license  ?? '';
          const key    = `${dot}|${docket}|${lic}`;
          if (noticeKeys.has(key)) continue;
          noticeKeys.add(key);
          dbNotices.push({
            dot_number:       dot,
            docket_number:    docket,
            type_license:     lic,
            order_type_desc:  r.order2_type_desc ?? '',
            serve_date:       r.order1_serve_date ?? null,
            last_verified_at: jobStartedAt,
          });
        }
      }

      const pageNum = Math.floor(offset / limit) + 1;
      console.log(`[REVOKE] Page ${pageNum}: ${page.length} rows → ${dbPage.length} revocations, ${dbNotices.length} notices (running total: ${fetched})`);
      if (pageNum % 10 === 0) {
        const m = process.memoryUsage();
        console.log(`[REVOKE] Memory at page ${pageNum} — RSS: ${Math.round(m.rss / 1048576)} MB, heap: ${Math.round(m.heapUsed / 1048576)}/${Math.round(m.heapTotal / 1048576)} MB`);
      }

      for (let b = 0; b < dbPage.length; b += 500) {
        if (signal?.aborted) throw new Error('aborted');
        const batch = dbPage.slice(b, b + 500);
        let { error } = await supabase
          .from('safer_revocations')
          .upsert(batch, { onConflict: 'dot_number,effective_date,order_type_desc' });
        if (error) {
          console.warn(`[REVOKE] Upsert error at offset ${offset}+${b} (${error.message}), retrying batch…`);
          const retry = await supabase
            .from('safer_revocations')
            .upsert(batch, { onConflict: 'dot_number,effective_date,order_type_desc' });
          if (retry.error) {
            console.error(`[REVOKE] Retry failed at offset ${offset}+${b}: ${retry.error.message}`);
            upsertError = true;
            break;
          }
          console.log(`[REVOKE] Retry succeeded at offset ${offset}+${b}`);
        }
      }
      if (upsertError) break;
      for (let b = 0; b < dbNotices.length; b += 500) {
        if (signal?.aborted) throw new Error('aborted');
        const batch = dbNotices.slice(b, b + 500);
        let { error } = await supabase
          .from('safer_revocation_notices')
          .upsert(batch, { onConflict: 'dot_number,docket_number,type_license' });
        if (error) {
          console.warn(`[REVOKE] Notice upsert error at offset ${offset}+${b} (${error.message}), retrying batch…`);
          const retry = await supabase
            .from('safer_revocation_notices')
            .upsert(batch, { onConflict: 'dot_number,docket_number,type_license' });
          if (retry.error) {
            console.error(`[REVOKE] Notice retry failed at offset ${offset}+${b}: ${retry.error.message}`);
            upsertError = true;
            break;
          }
          console.log(`[REVOKE] Notice retry succeeded at offset ${offset}+${b}`);
        }
      }
      if (upsertError) break;

      if (page.length < limit) break;
      offset += limit;
    }

    if (upsertError) {
      throw new Error('Upsert failed after retry — skipping sweep, last_verified_at NOT updated');
    }

    if (fetched < expected) {
      throw new Error(`INCOMPLETE: fetched ${fetched} of ${expected} — aborting, table unchanged`);
    }

    await batchedSweep(supabase, 'REVOKE',         'safer_revocations',         jobStartedAt);
    await batchedSweep(supabase, 'REVOKE-NOTICES', 'safer_revocation_notices',  jobStartedAt);

    const loadedAt = new Date().toISOString();
    const { error: dlsErr } = await supabase.from('daily_load_status').upsert([
      { table_name: 'safer_revocations',        last_verified_at: loadedAt },
      { table_name: 'safer_revocation_notices', last_verified_at: loadedAt },
    ], { onConflict: 'table_name' });
    if (dlsErr) console.error('[REVOKE] daily_load_status upsert failed:', dlsErr.message);

    console.log(`[REVOKE] Refresh complete — ${fetched} rows`);
  } catch (e) {
    console.error('[REVOKE] Refresh failed:', e.message);
    throw e;
  }
}

export async function refreshMotusSuspensions(supabase, { signal } = {}) {
  console.log('[MOTUS] Starting Motus suspensions refresh…');
  const jobStartedAt = new Date().toISOString();
  const where        = `upper(order1_type_desc) LIKE '%INVOLUNTARY%'`;

  try {
    const countUrl = `${SOCRATA_BASE}/${MOTUS_DS}.json?$select=count(*)&$where=${encodeURIComponent(where)}`;
    const countRes = await socrataFetch(countUrl, { mode: 'cron', timeoutMs: 30_000, tag: '[MOTUS]', label: 'count' });
    const countData = await countRes.json();
    const expected  = parseInt(countData[0]?.count ?? '0', 10);
    console.log(`[MOTUS] Expected rows: ${expected}`);
    if (expected === 0) throw new Error('count query returned 0 rows — $where filter may be broken');

    const rows = await fetchAllSocrata(MOTUS_DS, where, 'MOTUS', { signal });

    if (rows.length < expected) {
      throw new Error(`INCOMPLETE: fetched ${rows.length} of ${expected} — aborting, table unchanged`);
    }

    // Split on effective date: confirmed suspensions vs. notices (served, no effective date).
    const seen        = new Map();
    const seenNotices = new Map();
    for (const r of rows) {
      const dot = r.usdot_number ? String(r.usdot_number).trim() : null;
      if (!dot) continue;

      if (r.order1_effective_date) {
        const key = `${dot}|${r.order1_effective_date.slice(0, 10)}|${r.order1_type_desc ?? ''}`;
        seen.set(key, {
          dot_number:       dot,
          order_type_desc:  r.order1_type_desc ?? '',
          effective_date:   r.order1_effective_date.slice(0, 10),
          last_verified_at: jobStartedAt,
        });
      } else {
        const docket = r.docket_number ?? '';
        const opType = r.op_auth_type  ?? '';
        const key    = `${dot}|${docket}|${opType}`;
        seenNotices.set(key, {
          dot_number:       dot,
          docket_number:    docket,
          op_auth_type:     opType,
          order_type_desc:  r.order1_type_desc ?? '',
          serve_date:       r.order1_serve_date ?? null,
          last_verified_at: jobStartedAt,
        });
      }
    }
    const dbRows    = [...seen.values()];
    const dbNotices = [...seenNotices.values()];
    console.log(`[MOTUS] ${rows.length} raw → ${dbRows.length} suspensions, ${dbNotices.length} notices`);

    for (let i = 0; i < dbRows.length; i += 200) {
      if (signal?.aborted) throw new Error('aborted');
      const { error } = await supabase
        .from('motus_suspensions')
        .upsert(dbRows.slice(i, i + 200), { onConflict: 'dot_number,effective_date,order_type_desc' });
      if (error) throw new Error(`Upsert error at offset ${i}: ${error.message}`);
    }
    for (let i = 0; i < dbNotices.length; i += 200) {
      if (signal?.aborted) throw new Error('aborted');
      const { error } = await supabase
        .from('motus_suspension_notices')
        .upsert(dbNotices.slice(i, i + 200), { onConflict: 'dot_number,docket_number,op_auth_type' });
      if (error) throw new Error(`Notice upsert error at offset ${i}: ${error.message}`);
    }

    await batchedSweep(supabase, 'MOTUS',         'motus_suspensions',         jobStartedAt);
    await batchedSweep(supabase, 'MOTUS-NOTICES', 'motus_suspension_notices',  jobStartedAt);

    const loadedAt = new Date().toISOString();
    const { error: dlsErr } = await supabase.from('daily_load_status').upsert(
      [{ table_name: 'motus_suspensions', last_verified_at: loadedAt }],
      { onConflict: 'table_name' }
    );
    if (dlsErr) console.error('[MOTUS] daily_load_status upsert failed:', dlsErr.message);

    console.log(`[MOTUS] Refresh complete — ${dbRows.length} suspensions, ${dbNotices.length} notices`);
  } catch (e) {
    console.error('[MOTUS] Refresh failed:', e.message);
    throw e;
  }
}

export function startMonitoringJob(supabase) {
  const intervalHours = parseFloat(process.env.MONITOR_INTERVAL_HOURS || '4');
  const intervalMs    = intervalHours * 60 * 60 * 1000;

  console.log(`[MONITOR] Carrier monitoring started — interval: ${intervalHours}h (per-tenant FMCSA keys)`);
  // Daily enforcement-table loads (INSUR/OOS/REVOKE/MOTUS) are handled by the
  // separate Render cron job (backend/scripts/daily-loads.js) so an OOM during a
  // load can never kill this web process.

  // First run 60s after startup to let connections settle.
  setTimeout(() => {
    runMonitoringCheck(supabase);
    runWatchedCarriersCheck(supabase);
  }, 60_000);
  setInterval(() => {
    runMonitoringCheck(supabase);
    runWatchedCarriersCheck(supabase);
  }, intervalMs);
}

// ── Authority History Cache Refresh ─────────────────────────────────────────
// Loads the entire FMCSA AuthHist dataset (yu5v-wbh6, ~323K rows) nightly.
// Per-DOT: computes earliest GRANTED date + most recent reinstatement within
// 90 days preceded by an involuntary suspension.  Result stored in
// fmcsa_authority_cache (one row per DOT with carrier authority).
//
// Live Socrata lookup stays as fallback if the cache row is missing or stale.

const AUTH_HIST_DS = 'yu5v-wbh6';
const CARRIER_AUTH_TYPES_LOWER = new Set([
  'motor carrier of property (except household goods)',
  'enterprise motor carrier of property (except household goods)',
  'motor carrier of household goods',
  'motor carrier of passengers',
  'enterprise motor carrier of passengers',
]);

function parseYmd(s) {
  if (!s || s.length < 8) return null;
  const clean = String(s).replace(/-/g, '');
  const d = new Date(`${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Process all AuthHist rows for a single DOT (pre-sorted ASC by date).
 * Returns { earliest_grant_date, reinstatement } matching fetchSocrataGrantDate shape.
 */
function processAuthHistRows(carrierRows) {
  // Earliest GRANTED
  const grantedRows = carrierRows.filter(r => (r.reason ?? '').toUpperCase() === 'GRANTED');
  let earliestGrantDate = null;
  if (grantedRows.length > 0) {
    const d = parseYmd(grantedRows[0].status_change_date);
    if (d) earliestGrantDate = d.toISOString().slice(0, 10);
  }

  // If no GRANTED row, use the earliest event of ANY reason as a lower bound.
  let earliestEventDate = null;
  let earliestEventReason = null;
  if (!earliestGrantDate && carrierRows.length > 0) {
    const d = parseYmd(carrierRows[0].status_change_date);
    if (d) {
      earliestEventDate = d.toISOString().slice(0, 10);
      earliestEventReason = carrierRows[0].reason ?? 'Unknown';
    }
  }

  // Most recent reinstatement within 90 days preceded by involuntary suspension
  let reinstatement = null;
  const now = new Date();
  const cutoff = new Date(now.getTime() - 90 * 86_400_000);
  for (const row of carrierRows) {
    if ((row.reason ?? '').toUpperCase() !== 'REINSTATED') continue;
    const rDate = parseYmd(row.status_change_date);
    if (!rDate || rDate < cutoff) continue;

    const reinstatedDate = rDate.toISOString().slice(0, 10);
    let suspendedDate = null;
    let suspensionReason = null;
    let involuntary = false;
    for (const prior of [...carrierRows].reverse()) {
      const pDate = parseYmd(prior.status_change_date);
      if (!pDate || pDate > rDate) continue;
      const pReason = (prior.reason ?? '').toLowerCase();
      const pStatus = (prior.op_auth_status ?? '').toLowerCase();
      if (pStatus === 'inactive' && pReason !== 'granted' && pReason !== 'reinstated') {
        suspendedDate = pDate.toISOString().slice(0, 10);
        suspensionReason = prior.reason ?? 'Unknown';
        involuntary = pReason.includes('involuntary');
        break;
      }
    }
    const suspensionDays = suspendedDate
      ? Math.round((rDate.getTime() - new Date(suspendedDate).getTime()) / 86_400_000)
      : null;
    reinstatement = { reinstatedDate, suspendedDate, suspensionReason, suspensionDays, involuntary };
    break;
  }

  return { earliest_grant_date: earliestGrantDate, earliest_event_date: earliestEventDate, earliest_event_reason: earliestEventReason, reinstatement };
}

export async function refreshAuthorityCache(supabase, { signal } = {}) {
  console.log('[AUTH-CACHE] Starting authority history cache refresh…');
  const jobStartedAt = new Date().toISOString();

  try {
    // Count check
    const countUrl = `${SOCRATA_BASE}/${AUTH_HIST_DS}.json?$select=count(*)`;
    const countRes = await socrataFetch(countUrl, { mode: 'cron', timeoutMs: 30_000, tag: '[AUTH-CACHE]', label: 'count' });
    const countData = await countRes.json();
    const expected  = parseInt(countData[0]?.count ?? '0', 10);
    console.log(`[AUTH-CACHE] Expected rows: ${expected}`);
    if (expected < 200_000) throw new Error(`Suspiciously low count (${expected}) — aborting`);

    // Fetch all rows sorted by usdot_number, status_change_date
    const allRows = await fetchAllSocrata(AUTH_HIST_DS,
      '1=1',  // no filter — we need all rows
      'AUTH-CACHE', { signal });

    if (allRows.length < expected * 0.95) {
      throw new Error(`INCOMPLETE: fetched ${allRows.length} of ${expected} — aborting`);
    }
    console.log(`[AUTH-CACHE] Fetched ${allRows.length} rows`);

    // Group by DOT, filter to carrier auth types, sort by date within each DOT
    const byDot = new Map();
    for (const row of allRows) {
      const dot = String(row.usdot_number ?? '').trim();
      if (!dot) continue;
      const authType = (row.op_auth_type ?? '').toLowerCase();
      if (!CARRIER_AUTH_TYPES_LOWER.has(authType)) continue;
      if (!byDot.has(dot)) byDot.set(dot, []);
      byDot.get(dot).push(row);
    }
    // Sort each DOT's rows ASC by date (Socrata order not guaranteed across DOTs)
    for (const rows of byDot.values()) {
      rows.sort((a, b) => (a.status_change_date ?? '').localeCompare(b.status_change_date ?? ''));
    }
    console.log(`[AUTH-CACHE] ${byDot.size} DOTs with carrier authority`);

    // Read existing cache for diff
    const existingMap = new Map();
    let from = 0;
    const PAGE = 1000;
    while (true) {
      if (signal?.aborted) throw new Error('aborted');
      const { data, error } = await supabase
        .from('fmcsa_authority_cache')
        .select('dot_number,earliest_grant_date,earliest_event_date,earliest_event_reason,reinstatement')
        .range(from, from + PAGE - 1);
      if (error) { console.warn(`[AUTH-CACHE] Error reading existing at offset ${from}: ${error.message}`); break; }
      for (const r of (data || [])) existingMap.set(r.dot_number, r);
      if (!data || data.length < PAGE) break;
      from += PAGE;
    }
    console.log(`[AUTH-CACHE] Read ${existingMap.size} existing rows for diff`);

    // Process + diff + upsert in batches
    let totalChanged = 0;
    let totalUnchanged = 0;
    const BATCH = 200;
    let batch = [];

    for (const [dot, rows] of byDot) {
      const result = processAuthHistRows(rows);
      const existing = existingMap.get(dot);

      // Diff: compare grant date + earliest event + reinstatement JSON
      if (existing &&
          existing.earliest_grant_date === result.earliest_grant_date &&
          existing.earliest_event_date === result.earliest_event_date &&
          existing.earliest_event_reason === result.earliest_event_reason &&
          JSON.stringify(existing.reinstatement ?? null) === JSON.stringify(result.reinstatement)) {
        totalUnchanged++;
        continue;
      }

      batch.push({
        dot_number:            dot,
        earliest_grant_date:   result.earliest_grant_date,
        earliest_event_date:   result.earliest_event_date,
        earliest_event_reason: result.earliest_event_reason,
        reinstatement:         result.reinstatement,
        loaded_at:             jobStartedAt,
      });
      totalChanged++;

      if (batch.length >= BATCH) {
        if (signal?.aborted) throw new Error('aborted');
        const { error } = await supabase
          .from('fmcsa_authority_cache')
          .upsert(batch, { onConflict: 'dot_number' });
        if (error) throw new Error(`Upsert error: ${error.message}`);
        batch = [];
      }
    }
    // Flush remaining
    if (batch.length > 0) {
      const { error } = await supabase
        .from('fmcsa_authority_cache')
        .upsert(batch, { onConflict: 'dot_number' });
      if (error) throw new Error(`Upsert error (final batch): ${error.message}`);
    }

    console.log(`[AUTH-CACHE] ${totalChanged} changed, ${totalUnchanged} unchanged of ${byDot.size} DOTs`);

    // Sweep DOTs no longer in dataset (carrier became broker-only, removed, etc.)
    // Only sweep if we loaded substantially all data
    if (existingMap.size > 0) {
      let swept = 0;
      const staleDots = [];
      for (const dot of existingMap.keys()) {
        if (!byDot.has(dot)) staleDots.push(dot);
      }
      for (let i = 0; i < staleDots.length; i += 200) {
        const chunk = staleDots.slice(i, i + 200);
        const { error } = await supabase
          .from('fmcsa_authority_cache')
          .delete()
          .in('dot_number', chunk);
        if (error) { console.warn(`[AUTH-CACHE] Sweep error: ${error.message}`); break; }
        swept += chunk.length;
      }
      if (swept > 0) console.log(`[AUTH-CACHE] Swept ${swept} stale DOTs`);
    }

    // Update daily_load_status
    const { error: dlsErr } = await supabase.from('daily_load_status').upsert(
      [{ table_name: 'fmcsa_authority_cache', last_verified_at: new Date().toISOString() }],
      { onConflict: 'table_name' }
    );
    if (dlsErr) console.error('[AUTH-CACHE] daily_load_status upsert failed:', dlsErr.message);

    console.log(`[AUTH-CACHE] Refresh complete — ${byDot.size} DOTs`);
  } catch (e) {
    console.error('[AUTH-CACHE] Refresh failed:', e.message);
    throw e;
  }
}

// ── Census cache refresh ─────────────────────────────────────────────────────
// Refreshes chameleon_cache with v5 census data (including email) for every DOT
// on an active load, watched carrier, or vetted in the last 90 days.
// This ensures the email identity check can fall back to cached census data
// when the live Socrata call fails at vetting time.
const CC_DS = 'az4n-8mr2';

export async function refreshCensusCache(supabase, { signal, _idleTimeoutMs = 60_000 } = {}) {
  console.log('[CENSUS-CACHE] Starting census cache refresh…');
  const cutoff90 = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();

  const [loadsRes, watchRes, logsRes] = await Promise.all([
    supabase.from('monitored_loads').select('dot_number').is('delivered_at', null),
    supabase.from('watched_carriers').select('dot_number').eq('is_active', true),
    supabase.from('vetting_logs').select('dot_number').gte('created_at', cutoff90),
  ]);

  const dotSet = new Set();
  for (const r of (loadsRes.data ?? []))  if (r.dot_number) dotSet.add(String(r.dot_number));
  for (const r of (watchRes.data ?? []))  if (r.dot_number) dotSet.add(String(r.dot_number));
  for (const r of (logsRes.data ?? []))   if (r.dot_number) dotSet.add(String(r.dot_number));
  const dots = [...dotSet];
  console.log(`[CENSUS-CACHE] ${dots.length} unique DOTs to refresh`);
  if (!dots.length) return;

  // ── Strategy: single-request CSV stream of the full dataset ─────────────────
  // az4n-8mr2 (4.5M rows) throttles $where and $order queries as expensive.
  // A single request with $select + $limit (no $order, no $offset) streams the
  // full table in natural storage order — cheap, unthrottled (~90s for 335 MB).
  // We parse lines as they arrive, keep only DOTs in our target set.
  // Matches are upserted in 500-row batches as they're found.
  // If the stream drops, retry targets only DOTs not yet matched/upserted.
  // Then fall back to per-DOT for any remaining unmatched DOTs.

  const CC_SELECT = 'dot_number,phone,email_address,phy_street,phy_city,phy_state';
  const CC_LIMIT  = '5000000';  // well above 4.5M rows
  const IDLE_TIMEOUT = _idleTimeoutMs;  // abort if no data arrives for this long
  const t0 = Date.now();

  let scanned = 0, matched = 0, errors = 0, peakRss = 0, updated = 0;
  const matchedDots = new Set();  // DOTs already upserted (survives retries)
  let pendingRows = [];  // buffer for batch upserts during streaming

  function processCsvLine(line) {
    if (!line.trim() || line.startsWith('"dot_number"')) return;
    scanned++;
    const cols = line.split(',').map(c => c.replace(/^"|"$/g, ''));
    const dot = cols[0]?.trim();
    if (!dot || !dotSet.has(dot) || matchedDots.has(dot)) return;
    matched++;
    matchedDots.add(dot);
    pendingRows.push({
      dot_number: dot,
      pulled_at: new Date().toISOString(),
      result: {
        cacheVersion:           5,
        censusOnly:             true,
        fmcsaRegisteredEmail:   cols[2] || null,
        fmcsaRegisteredPhone:   cols[1] || null,
        fmcsaRegisteredAddress: (cols[3] && cols[4] && cols[5])
          ? `${cols[3]}, ${cols[4]}, ${cols[5]}` : null,
      },
    });
  }

  async function flushPendingRows() {
    while (pendingRows.length >= 500) {
      if (signal?.aborted) throw new Error('aborted');
      const batch = pendingRows.splice(0, 500);
      let { error } = await supabase
        .from('chameleon_cache')
        .upsert(batch, { onConflict: 'dot_number' });
      if (error) {
        console.warn(`[CENSUS-CACHE] Upsert error (${error.message}), retrying batch…`);
        const retry = await supabase
          .from('chameleon_cache')
          .upsert(batch, { onConflict: 'dot_number' });
        if (retry.error) {
          console.error(`[CENSUS-CACHE] Retry failed: ${retry.error.message}`);
          errors += batch.length;
          continue;
        }
      }
      updated += batch.length;
    }
  }

  async function flushAllRows() {
    while (pendingRows.length > 0) {
      if (signal?.aborted) throw new Error('aborted');
      const batch = pendingRows.splice(0, 500);
      let { error } = await supabase
        .from('chameleon_cache')
        .upsert(batch, { onConflict: 'dot_number' });
      if (error) {
        console.warn(`[CENSUS-CACHE] Upsert error (${error.message}), retrying batch…`);
        const retry = await supabase
          .from('chameleon_cache')
          .upsert(batch, { onConflict: 'dot_number' });
        if (retry.error) {
          console.error(`[CENSUS-CACHE] Retry failed: ${retry.error.message}`);
          errors += batch.length;
          continue;
        }
      }
      updated += batch.length;
    }
  }

  async function streamCensusCsv() {
    if (signal?.aborted) throw new Error('aborted');
    const url = `${SOCRATA_BASE}/${CC_DS}.csv?${new URLSearchParams({
      '$select': CC_SELECT,
      '$limit':  CC_LIMIT,
    })}`;
    // Use plain fetch with 60s connection timeout; idle timeout is per-read below
    const res = await fetch(url, {
      headers: socrataHeaders(),
      signal: AbortSignal.timeout(IDLE_TIMEOUT),  // connection timeout only
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Stream the body chunk-by-chunk to keep memory low
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let partial = '';
    let lastLogScanned = 0;
    while (true) {
      if (signal?.aborted) throw new Error('aborted');
      // Idle timeout: abort if no chunk arrives within IDLE_TIMEOUT
      const idleRace = Promise.race([
        reader.read(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('idle timeout: no data for 60s')), IDLE_TIMEOUT)
        ),
      ]);
      const { done, value } = await idleRace;
      if (done) break;
      partial += decoder.decode(value, { stream: true });
      const lines = partial.split('\n');
      partial = lines.pop();  // keep incomplete last line
      for (const line of lines) processCsvLine(line);
      // Flush upserts in 500-row batches as matches arrive
      if (pendingRows.length >= 500) await flushPendingRows();
      const rss = process.memoryUsage().rss;
      if (rss > peakRss) peakRss = rss;
      if (scanned > 0 && scanned - lastLogScanned >= 500000) {
        const elapsed = (Date.now() - t0) / 1000;
        const rowsPerSec = Math.round(scanned / elapsed);
        console.log(`[CENSUS-CACHE] ${scanned} rows scanned, ${matched} matched, ${rowsPerSec} rows/s, RSS ${Math.round(rss / 1048576)} MB`);
        lastLogScanned = scanned;
      }
    }
    // Process any trailing partial line
    if (partial.trim()) processCsvLine(partial);
    // Flush remaining rows
    await flushAllRows();
  }

  let streamOk = true;
  try {
    await streamCensusCsv();
  } catch (e) {
    console.warn(`[CENSUS-CACHE] Stream attempt 1 failed after ${scanned} rows: ${e.message}`);
    // Flush any rows matched so far before retrying
    await flushAllRows();
    console.log(`[CENSUS-CACHE] Saved ${updated} rows from attempt 1, retrying for ${dotSet.size - matchedDots.size} unmatched DOTs…`);
    // Reset scan counters but keep matchedDots (already upserted)
    scanned = 0;
    try {
      await streamCensusCsv();
    } catch (e2) {
      console.warn(`[CENSUS-CACHE] Stream attempt 2 failed after ${scanned} rows: ${e2.message}`);
      await flushAllRows();
      streamOk = false;
    }
  }

  const streamElapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[CENSUS-CACHE] Stream: ${scanned} scanned, ${matched} matched, ${updated} upserted in ${streamElapsed}s`);

  // Fallback: per-DOT queries ONLY when stream failed partway through.
  // When the stream completed fully, unmatched DOTs simply have no census row.
  const missingDots = dots.filter(d => !matchedDots.has(d));

  if (!streamOk && missingDots.length > 0) {
    console.log(`[CENSUS-CACHE] Fallback: ${missingDots.length} DOTs not in stream, querying per-DOT`);
    for (let i = 0; i < missingDots.length; i++) {
      if (signal?.aborted) throw new Error('aborted');
      const dot = missingDots[i];
      const url = `${SOCRATA_BASE}/${CC_DS}.json?${new URLSearchParams({
        '$where':  `dot_number=${dot}`,
        '$select': 'dot_number,phone,email_address,phy_street,phy_city,phy_state',
        '$limit':  '1',
      })}`;
      try {
        const res = await socrataFetch(url, {
          mode: 'cron', timeoutMs: 15_000, tag: '[CENSUS-CACHE]', label: `DOT ${dot}`,
          fatal: false,
        });
        if (!res) { errors++; continue; }
        const rows = await res.json();
        if (!Array.isArray(rows) || !rows.length) continue;  // no census row
        const self = rows[0];
        pendingRows.push({
          dot_number: dot,
          pulled_at: new Date().toISOString(),
          result: {
            cacheVersion:           5,
            censusOnly:             true,
            fmcsaRegisteredEmail:   self.email_address || null,
            fmcsaRegisteredPhone:   self.phone || null,
            fmcsaRegisteredAddress: (self.phy_street && self.phy_city && self.phy_state)
              ? `${self.phy_street}, ${self.phy_city}, ${self.phy_state}` : null,
          },
        });
        matchedDots.add(dot);
      } catch (e) {
        errors++;
      }
      if (i + 1 < missingDots.length) await new Promise(r => setTimeout(r, 200));
    }
  }

  // Flush any remaining rows (from fallback)
  await flushAllRows();

  const noRow = dots.length - matchedDots.size;
  const totalElapsed = ((Date.now() - t0) / 1000).toFixed(1);
  const finalRss = process.memoryUsage().rss;
  if (finalRss > peakRss) peakRss = finalRss;
  console.log(`[CENSUS-CACHE] Done — ${matched} matched, ${updated} upserted, ${!streamOk ? missingDots.length : 0} fallback, ${errors} errors, ${noRow} no census row`);
  console.log(`[CENSUS-CACHE] Runtime: ${totalElapsed}s, peak RSS: ${Math.round(peakRss / 1048576)} MB`);
  if (errors > 0) throw new Error(`${errors} errors during census cache refresh`);
}

// ── Census contacts refresh ─────────────────────────────────────────────────
// Streams full FMCSA Company Census (az4n-8mr2, ~4.5M rows) into census_contacts
// table with pre-normalized columns for indexed chameleon linkage searches.
// Diff-only: reads existing rows in batches and only upserts changed/new rows.

function normText(s)   { return (s ?? '').trim().toUpperCase().replace(/\s+/g, ' '); }
function normPhone(s)  { return (s ?? '').replace(/\D/g, ''); }

function parseCsvLine(line) {
  const fields = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '"') {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '"') {
          if (j + 1 < line.length && line[j + 1] === '"') { j += 2; continue; }
          break;
        }
        j++;
      }
      fields.push(line.slice(i + 1, j).replace(/""/g, '"'));
      i = j + 1;
      if (i < line.length && line[i] === ',') i++;
    } else {
      let j = line.indexOf(',', i);
      if (j === -1) j = line.length;
      fields.push(line.slice(i, j));
      i = j + 1;
    }
  }
  return fields;
}

const CC_CONTACTS_SELECT = 'dot_number,legal_name,status_code,safety_rating,mcs150_date,phone,email_address,phy_street,phy_city,phy_state,company_officer_1,company_officer_2';

export async function refreshCensusContacts(supabase, { signal, _idleTimeoutMs = 60_000 } = {}) {
  console.log('[CENSUS-CONTACTS] Starting census contacts refresh…');
  const t0 = Date.now();
  const jobLoadedAt = new Date().toISOString();

  let scanned = 0, totalNew = 0, totalChanged = 0, totalUnchanged = 0, errors = 0, peakRss = 0;
  const BATCH = 1000;
  let pendingRows = [];          // normalized rows awaiting diff+upsert

  function buildRow(cols) {
    // cols: dot_number,legal_name,status_code,safety_rating,mcs150_date,phone,
    //       email_address,phy_street,phy_city,phy_state,company_officer_1,company_officer_2
    const dot = parseInt(cols[0]?.trim(), 10);
    if (!dot || isNaN(dot)) return null;
    return {
      dot_number:         dot,
      legal_name:         cols[1] || null,
      status_code:        cols[2] || null,
      safety_rating:      cols[3] || null,
      mcs150_date:        cols[4] || null,
      phone:              cols[5] || null,
      email_address:      cols[6] || null,
      phy_street:         cols[7] || null,
      phy_city:           cols[8] || null,
      phy_state:          cols[9] || null,
      company_officer_1:  cols[10] || null,
      company_officer_2:  cols[11] || null,
      phone_norm:         normPhone(cols[5])  || null,
      email_norm:         normText(cols[6])   || null,
      street_norm:        normText(cols[7])   || null,
      city_norm:          normText(cols[8])   || null,
      officer_1_norm:     normText(cols[10])  || null,
      officer_2_norm:     normText(cols[11])  || null,
      loaded_at:          jobLoadedAt,
    };
  }

  // Diff keys: compare these fields to decide if a row changed
  const DIFF_KEYS = [
    'legal_name','status_code','safety_rating','mcs150_date',
    'phone_norm','email_norm','street_norm','city_norm',
    'officer_1_norm','officer_2_norm',
  ];

  async function diffAndUpsert(batch) {
    if (!batch.length) return;
    const dots = batch.map(r => r.dot_number);
    const { data: existing, error: readErr } = await supabase
      .from('census_contacts')
      .select('dot_number,' + DIFF_KEYS.join(','))
      .in('dot_number', dots);
    if (readErr) {
      console.warn(`[CENSUS-CONTACTS] Diff read error (${readErr.message}), upserting full batch`);
      const { error } = await supabase.from('census_contacts').upsert(batch, { onConflict: 'dot_number' });
      if (error) { console.error(`[CENSUS-CONTACTS] Upsert error: ${error.message}`); errors += batch.length; }
      else totalChanged += batch.length;
      return;
    }
    const existMap = new Map((existing || []).map(r => [r.dot_number, r]));
    const toWrite = [];
    for (const row of batch) {
      const ex = existMap.get(row.dot_number);
      if (!ex) { toWrite.push(row); totalNew++; continue; }
      let changed = false;
      for (const k of DIFF_KEYS) {
        if ((ex[k] ?? null) !== (row[k] ?? null)) { changed = true; break; }
      }
      if (changed) { toWrite.push(row); totalChanged++; }
      else { totalUnchanged++; }
    }
    if (toWrite.length > 0) {
      const { error } = await supabase.from('census_contacts').upsert(toWrite, { onConflict: 'dot_number' });
      if (error) {
        console.error(`[CENSUS-CONTACTS] Upsert error: ${error.message}`);
        errors += toWrite.length;
        totalChanged -= toWrite.filter(r => existMap.has(r.dot_number)).length;
        totalNew -= toWrite.filter(r => !existMap.has(r.dot_number)).length;
      }
    }
  }

  async function flushBatch() {
    while (pendingRows.length >= BATCH) {
      if (signal?.aborted) throw new Error('aborted');
      const batch = pendingRows.splice(0, BATCH);
      await diffAndUpsert(batch);
    }
  }

  async function flushAll() {
    while (pendingRows.length > 0) {
      if (signal?.aborted) throw new Error('aborted');
      const batch = pendingRows.splice(0, BATCH);
      await diffAndUpsert(batch);
    }
  }

  async function streamCensus() {
    if (signal?.aborted) throw new Error('aborted');
    const url = `${SOCRATA_BASE}/${CC_DS}.csv?${new URLSearchParams({
      '$select': CC_CONTACTS_SELECT,
      '$limit':  '5000000',
    })}`;
    const res = await fetch(url, {
      headers: socrataHeaders(),
      signal: AbortSignal.timeout(_idleTimeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let partial = '';
    let lastLogScanned = 0;

    while (true) {
      if (signal?.aborted) throw new Error('aborted');
      const idleRace = Promise.race([
        reader.read(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('idle timeout: no data for 60s')), _idleTimeoutMs)
        ),
      ]);
      const { done, value } = await idleRace;
      if (done) break;
      partial += decoder.decode(value, { stream: true });
      const lines = partial.split('\n');
      partial = lines.pop();
      for (const line of lines) {
        if (!line.trim() || line.startsWith('"dot_number"') || line.startsWith('dot_number')) continue;
        scanned++;
        const cols = parseCsvLine(line);
        const row = buildRow(cols);
        if (row) pendingRows.push(row);
      }
      if (pendingRows.length >= BATCH) await flushBatch();
      const rss = process.memoryUsage().rss;
      if (rss > peakRss) peakRss = rss;
      if (scanned > 0 && scanned - lastLogScanned >= 500000) {
        const elapsed = (Date.now() - t0) / 1000;
        const rowsPerSec = Math.round(scanned / elapsed);
        console.log(`[CENSUS-CONTACTS] ${scanned} scanned, ${totalNew + totalChanged} changed, ${totalUnchanged} unchanged, ${rowsPerSec} rows/s, RSS ${Math.round(rss / 1048576)} MB`);
        lastLogScanned = scanned;
      }
    }
    if (partial.trim() && !partial.startsWith('"dot_number"')) {
      const cols = parseCsvLine(partial);
      const row = buildRow(cols);
      if (row) pendingRows.push(row);
      scanned++;
    }
    await flushAll();
  }

  try {
    await streamCensus();
  } catch (e) {
    console.warn(`[CENSUS-CONTACTS] Stream failed after ${scanned} rows: ${e.message}`);
    await flushAll();
    throw e;
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  const finalRss = process.memoryUsage().rss;
  if (finalRss > peakRss) peakRss = finalRss;
  console.log(`[CENSUS-CONTACTS] Done — ${scanned} scanned, ${totalNew} new, ${totalChanged} changed, ${totalUnchanged} unchanged, ${errors} errors`);
  console.log(`[CENSUS-CONTACTS] Runtime: ${elapsed}s, peak RSS: ${Math.round(peakRss / 1048576)} MB`);
  if (errors > 0) throw new Error(`${errors} errors during census contacts refresh`);

  // Update daily_load_status
  const { error: dlsErr } = await supabase.from('daily_load_status').upsert(
    [{ table_name: 'census_contacts', last_verified_at: new Date().toISOString() }],
    { onConflict: 'table_name' }
  );
  if (dlsErr) console.error('[CENSUS-CONTACTS] daily_load_status upsert failed:', dlsErr.message);
}
