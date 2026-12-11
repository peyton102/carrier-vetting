// ── FMCSA QCMobile API proxy ─────────────────────────────────────────────────
// GET /api/fmcsa/dot/:dot  — look up by DOT number
// GET /api/fmcsa/mc/:mc   — look up by MC number
//
// Uses the shared FMCSA_WEBKEY from .env — one key for the whole platform.

import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { SOCRATA_BASE, socrataHeaders } from '../lib/socrata.js';

const router           = express.Router();
const BASE             = 'https://mobile.fmcsa.dot.gov/qc/services';
const SAFER_BASE       = 'https://safer.fmcsa.dot.gov';
const FMCSA_TIMEOUT_MS = 15_000;

function ms(start) { return `${Date.now() - start}ms`; }

function isNetworkError(e) {
  return (
    e?.name === 'TimeoutError' ||
    e?.name === 'AbortError'   ||
    e?.code === 'ECONNREFUSED' ||
    e?.code === 'ENOTFOUND'    ||
    e?.code === 'ECONNRESET'
  );
}

async function fetchFmcsa(url) {
  return fetch(url, { signal: AbortSignal.timeout(FMCSA_TIMEOUT_MS) });
}

function getWebKey() {
  return process.env.FMCSA_WEBKEY || null;
}

function fmcsaUrl(path, webKey) {
  return `${BASE}${path}?webKey=${encodeURIComponent(webKey)}`;
}

// allowedToOperate: Y=carrier may operate, N=not permitted
// *AuthorityStatus codes: A=Active, I=Inactive/Revoked, R=Revocation Pending
function normalizeAuthorityStatus(c) {
  if ((c.allowedToOperate || '').toUpperCase() === 'N') return 'Not Authorized';
  const common   = (c.commonAuthorityStatus   || '').toUpperCase();
  const contract = (c.contractAuthorityStatus || '').toUpperCase();
  if (common === 'R' || contract === 'R') return 'Revocation Pending';
  if (common   === 'A') return 'Active-Common';
  if (contract === 'A') return 'Active-Contract';
  if (common   === 'S' || contract === 'S') return 'Suspended';
  return 'Inactive';
}

function normalizeSafetyRating(raw) {
  if (!raw) return 'None/Unrated';
  const r     = raw.trim();
  const upper = r.toUpperCase();
  if (upper === 'S' || (/satisfactory/i.test(r) && !/un/i.test(r))) return 'Satisfactory';
  if (upper === 'U' || /unsatisfactory/i.test(r))                    return 'Unsatisfactory';
  if (upper === 'C' || /conditional/i.test(r))                       return 'Conditional';
  return 'None/Unrated';
}

function extractMcNumber(docketJson) {
  const items = docketJson?.content?.item;
  if (Array.isArray(items)) {
    const mc = items.find(i => (i.prefix || '').toUpperCase() === 'MC');
    if (mc) {
      if (mc.docketNumber) return mc.docketNumber.replace(/^MC/i, '');
      if (mc.docketNumberId != null) return String(mc.docketNumberId);
    }
  }
  const direct = docketJson?.content?.docketNumber;
  if (direct) return String(direct).replace(/^MC/i, '');
  const arr = docketJson?.content;
  if (Array.isArray(arr)) {
    const mc = arr.find(i => (i.prefix || '').toUpperCase() === 'MC');
    if (mc) {
      if (mc.docketNumber != null) return String(mc.docketNumber).replace(/^MC/i, '');
      if (mc.docketNumberId != null) return String(mc.docketNumberId);
    }
  }
  return '';
}

function extractGrantDate(authorityJson) {
  // QCMobile /authority endpoint returns two shapes:
  //   1. content.item[]  — older format, items have grantDate/statusDate/insertDate
  //   2. content[]       — newer format, items have .carrierAuthority (no date fields)
  // Handle both shapes gracefully.
  let items = authorityJson?.content?.item;
  if (!Array.isArray(items)) {
    const arr = authorityJson?.content;
    if (Array.isArray(arr)) {
      // content[] shape: unwrap .carrierAuthority if present
      items = arr.map(i => i.carrierAuthority ?? i);
    }
  }
  if (!Array.isArray(items) || items.length === 0) return '';
  const dates = items
    .map(i => i.grantDate || i.statusDate || i.insertDate)
    .filter(Boolean)
    .map(d => new Date(d))
    .filter(d => !isNaN(d.getTime()))
    .sort((a, b) => a - b);
  if (!dates.length) return '';
  return dates[0].toISOString().slice(0, 10);
}

function buildPayload(c, dot, docketJson, authorityGrantDate, saferData = {}, sourceErrors = {}) {
  const truckInsp = c.vehicleInsp    ?? null;
  const truckOos  = c.vehicleOosInsp ?? null;
  const {
    phone:        saferPhone        = '',
    crashes:      saferCrashes      = null,
    oos:          saferOos          = null,
    inspections:  saferInsp         = null,
    snapshotDate: saferSnapshotDate = null,
    mileage:      saferMileage      = null,
  } = saferData;

  // National OOS averages: SAFER HTML only — QCMobile values are stale and must not be used.
  // If SAFER HTML parsing fails, leave blank; rules engine and PDF will show "Not reviewed (no data)".
  const natTruckOos  = saferOos?.truckNatAvg  != null ? saferOos.truckNatAvg  : '';
  const natDriverOos = saferOos?.driverNatAvg != null ? saferOos.driverNatAvg : '';

  // Carrier OOS rates: SAFER HTML snapshot (same date shown on cert); fall back to QCMobile.
  const truckOosPctStr  = saferInsp?.vehicleOosPct != null
    ? parseFloat(saferInsp.vehicleOosPct).toFixed(2)
    : c.vehicleOosRate != null ? parseFloat(c.vehicleOosRate).toFixed(2) : '';
  const driverOosPctStr = saferInsp?.driverOosPct  != null
    ? parseFloat(saferInsp.driverOosPct).toFixed(2)
    : c.driverOosRate  != null ? parseFloat(c.driverOosRate).toFixed(2)  : '';

  // Vehicle inspection count: SAFER HTML vehicle count; fall back to QCMobile.
  // null means "data unavailable" — must NOT become "0" (would trigger ghost-carrier REJECT).
  const vehicleInspCount = saferInsp?.vehicleInsp ?? truckInsp;

  // FMCSA QCMobile insurance fields — amounts are in $thousands (e.g. "750" = $750,000)
  const bipdOnFile   = c.bipdInsuranceOnFile  != null ? parseFloat(c.bipdInsuranceOnFile) * 1000  : null;
  const bipdRequired = c.bipdRequiredAmount   != null ? parseFloat(c.bipdRequiredAmount)  * 1000  : null;
  const bipdIsReq    = (c.bipdInsuranceRequired || '').toUpperCase();  // 'Y', 'N', or 'u'
  const cargoOnFile  = c.cargoInsuranceOnFile != null ? parseFloat(c.cargoInsuranceOnFile) * 1000 : null;
  const cargoIsReq   = (c.cargoInsuranceRequired || '').toUpperCase();

  const fmcsaFields = {
    carrierName:          c.legalName   || '',
    dotNumber:            String(c.dotNumber || dot),
    mcNumber:             extractMcNumber(docketJson),
    authorityStatus:      normalizeAuthorityStatus(c),
    authorityGrantDate,
    safetyRating:         normalizeSafetyRating(c.safetyRating),
    powerUnits:           c.totalPowerUnits  != null ? String(c.totalPowerUnits)  : '',
    totalDrivers:         c.totalDrivers     != null ? String(c.totalDrivers)     : '',
    // SAFER HTML is the authoritative mileage source — QCMobile rarely has these fields.
    mcs150Mileage:        saferMileage?.mileage     != null ? String(saferMileage.mileage)     : (c.mcs150Mileage     != null ? String(c.mcs150Mileage)     : ''),
    mcs150MileageYear:    saferMileage?.mileageYear != null ? String(saferMileage.mileageYear) : (c.mcs150MileageYear != null ? String(c.mcs150MileageYear) : ''),
    inspections24mo:      vehicleInspCount != null ? String(vehicleInspCount) : '',
    truckOosPct:          truckOosPctStr,
    driverOosPct:         driverOosPctStr,
    nationalAvgTruckOos:  natTruckOos,
    nationalAvgDriverOos: natDriverOos,
    nationalAvgOosAsOf:   saferOos?.asOf || '',
    fmcsaPhone:           saferPhone,   // parsed from SAFER HTML — QCMobile JSON has no phone field
    hasBrokerAuthority:   (c.brokerAuthorityStatus || '').toUpperCase() === 'A',
    saferSnapshotDate:    saferSnapshotDate || '',
    // FMCSA QCMobile insurance — live from carrier record
    fmcsaLiabilityOnFile:    bipdOnFile,         // dollars (null if unknown)
    fmcsaLiabilityRequired:  bipdRequired,       // dollars (null if unknown)
    fmcsaLiabilityIsRequired: bipdIsReq,         // 'Y', 'N', 'U' (unknown)
    fmcsaCargoOnFile:        cargoOnFile,        // dollars (null if unknown)
    fmcsaCargoIsRequired:    cargoIsReq,         // 'Y', 'N', 'U'
  };

  const filledFields = Object.keys(fmcsaFields).filter(f => {
    const v = fmcsaFields[f];
    return v !== '' && v !== false && v != null;
  });

  // Best-effort: FMCSA outOfServiceDate present → active federal OOS order
  // SaferWatch (operation.outOfService) is more reliable; this catches it when SW is unavailable.
  const activeFederalOOS = !!c.outOfServiceDate;
  // Always include activeFederalOOS and hasBrokerAuthority in filledFields — they are always
  // evaluated from FMCSA data so the PDF certificate can show the source tag even when false.
  if (!filledFields.includes('activeFederalOOS')) filledFields.push('activeFederalOOS');
  if (!filledFields.includes('hasBrokerAuthority')) filledFields.push('hasBrokerAuthority');
  // FMCSA insurance fields — always include so cert always shows them
  for (const f of ['fmcsaLiabilityOnFile', 'fmcsaLiabilityRequired', 'fmcsaLiabilityIsRequired',
                    'fmcsaCargoOnFile', 'fmcsaCargoIsRequired']) {
    if (!filledFields.includes(f)) filledFields.push(f);
  }

  // Crashes: primary source is SAFER HTML (live totals); null = not available → "Not reviewed"
  if (saferCrashes != null) filledFields.push('crashes24mo');

  return {
    ...fmcsaFields,
    activeFederalOOS,
    crashes24mo: saferCrashes,   // null when unavailable — never default to 0
    filledFields,
    manualFields: [
      'autoLiability', 'cargoInsurance', 'pendingInsuranceCancellation',
      'unsafeDrivingBasic', 'crashIndicatorBasic', 'hosBasic', 'vehicleMaintenanceBasic',
      'vehicleDriverObservedBasic', 'driverFitnessBasic', 'hazmatBasic',
      'drugAlcoholViolation', 'contactPhone', 'contactEmail',
      'cleanInspections24mo',
      'carrierAssureGrade', 'fraudFlag', 'doubleBrokerFlag', 'chameleonFlag',
    ],
    _fmcsa: {
      legalName: c.legalName, dbaName: c.dbaName, statusCode: c.statusCode,
      allowedToOperate: c.allowedToOperate,
      commonAuthorityStatus: c.commonAuthorityStatus,
      contractAuthorityStatus: c.contractAuthorityStatus,
      brokerAuthorityStatus: c.brokerAuthorityStatus,
      safetyRating: c.safetyRating, safetyRatingDate: c.safetyRatingDate,
      powerUnits: c.powerUnits, totalDrivers: c.totalDrivers,
      vehicleInsp: truckInsp, vehicleOosInsp: truckOos,
      vehicleOosRate: c.vehicleOosRate, driverInsp: c.driverInsp,
      driverOosInsp: c.driverOosInsp, driverOosRate: c.driverOosRate,
      crashTotal: c.crashTotal, mcs150Date: c.mcs150Date,
    },
    // SAFER HTML parsed inspection/OOS data — exposed for dual-source display on cert.
    // Frontend compares saferData.snapshotDate vs swInspectionsDate (from SW response) to
    // determine which source is more recent. SAFER wins on tie or when SW has no date.
    saferData: {
      snapshotDate:   saferSnapshotDate,
      vehicleInsp:    saferInsp?.vehicleInsp    ?? null,
      driverInsp:     saferInsp?.driverInsp     ?? null,
      vehicleOosInsp: saferInsp?.vehicleOosInsp ?? null,
      driverOosInsp:  saferInsp?.driverOosInsp  ?? null,
      vehicleOosPct:  saferInsp?.vehicleOosPct  ?? null,
      driverOosPct:   saferInsp?.driverOosPct   ?? null,
    },
    sourceErrors,
  };
}

// ── SAFER Company Snapshot — phone, crashes, OOS national averages ─────────────
// These fields are not available from QCMobile JSON; parse directly from the
// publicly accessible SAFER HTML company snapshot page (no API key required).

export function parseSaferPhone(html) {
  const m = html.match(
    /<TH[^>]*SCOPE="ROW"[^>]*>[\s\S]*?Phone:?[\s\S]*?<\/TH>\s*<TD[^>]*class="queryfield"[^>]*>([\s\S]*?)<\/TD>/i
  );
  if (!m) return '';
  return m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').replace(/\s+/g, ' ').trim();
}

// Parse crash totals from SAFER HTML crash section.
// Returns { count, fatal, injury, tow } or null when section not found.
// SAFER uses <TABLE summary="Crashes"> with column headers Fatal|Injury|Tow|Total
// and a data row: <TH SCOPE="ROW">Crashes</TH><TD>...</TD>...
export function parseSaferCrashes(html) {
  try {
    // Find the crash table by its summary attribute
    const tableMatch = html.match(/<TABLE[^>]*summary="Crashes"[^>]*>([\s\S]*?)<\/TABLE>/i);
    if (!tableMatch) return null;
    const tbl = tableMatch[1];

    // Extract all TR rows
    const rows = [];
    const rowRe = /<TR[^>]*>([\s\S]*?)<\/TR>/gi;
    let m;
    while ((m = rowRe.exec(tbl)) !== null) rows.push(m[1]);
    if (rows.length < 2) return null;

    // Header row: column names from TH cells (Type | Fatal | Injury | Tow | Total)
    const headers = [...rows[0].matchAll(/<TH[^>]*>([\s\S]*?)<\/TH>/gi)]
      .map(h => h[1].replace(/<[^>]+>/g, '').trim().toLowerCase());

    // Data row: TR containing <TH SCOPE="ROW">Crashes</TH>
    let dataTds = null;
    for (let i = 1; i < rows.length; i++) {
      if (/crashes/i.test(rows[i]) && /<TH[^>]*/i.test(rows[i])) {
        dataTds = [...rows[i].matchAll(/<TD[^>]*>([\s\S]*?)<\/TD>/gi)]
          .map(td => td[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').trim());
        break;
      }
    }
    if (!dataTds || dataTds.length === 0) return null;

    // headers[0] = "type" (the row-header column); data TDs start at column index 1.
    // dataTds[0] = Fatal value, dataTds[1] = Injury, dataTds[2] = Tow, dataTds[3] = Total
    const findVal = (label) => {
      const idx = headers.findIndex(h => h.includes(label));
      if (idx < 1) return null;
      const n = parseInt(dataTds[idx - 1], 10);
      return isNaN(n) ? null : n;
    };

    const fatal  = findVal('fatal');
    const injury = findVal('injur');
    const tow    = findVal('tow');
    const total  = findVal('total');

    if (total === null && fatal === null && tow === null) return null;
    return {
      count:  total  ?? ((fatal ?? 0) + (injury ?? 0) + (tow ?? 0)),
      fatal:  fatal  ?? 0,
      injury: injury ?? 0,
      tow:    tow    ?? 0,
    };
  } catch (_) { return null; }
}

// Parse live national OOS averages + "as of" date from SAFER HTML OOS section.
// Returns { truckNatAvg, driverNatAvg, asOf } or null when section not found.
// SAFER structure: <TH>Nat'l Average %<br><span>as of DATE MM/DD/YYYY*</span></TH><TD>22.26%</TD><TD>6.67%</TD>...
//
// TR-based regexes fail here because the page has many nested TR/TH structures that
// span large sections. Instead, find the "Nat'l Average" text by character position,
// walk backward to its containing <TH opening tag, forward to its </TH> close, then
// extract the TDs that follow before the next </TR>.
export function parseSaferOosAverages(html) {
  try {
    // Find the exact position of "Nat'l Average" text
    const natIdx = html.search(/Nat.{0,5}l\s+Average/i);
    if (natIdx < 0) return null;

    // Walk backward from natIdx to find the <TH that contains this text
    const thOpenIdx = html.lastIndexOf('<TH', natIdx);
    if (thOpenIdx < 0) return null;

    // Skip past the TH opening tag (find '>')
    const thTagEnd   = html.indexOf('>', thOpenIdx) + 1;
    // Find the closing </TH> after the Nat'l Average text
    const thCloseIdx = html.indexOf('</TH>', natIdx);
    if (thCloseIdx < 0) return null;

    // Extract TH content and parse the "as of DATE MM/DD/YYYY" date
    const thContent = html.slice(thTagEnd, thCloseIdx);
    const thText    = thContent.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const asOfMatch = thText.match(/as\s+of\s+(?:DATE\s+)?([\d]{1,2}\/[\d]{1,2}\/[\d]{4})/i)
                   || thText.match(/as\s+of\s+(?:DATE\s+)?([\d]{4}-[\d]{2}-[\d]{2})/i);

    // Extract TDs between </TH> and the next </TR>
    const afterTh   = html.slice(thCloseIdx + 5); // skip past </TH>
    const trEndMatch = afterTh.match(/<\/TR>/i);
    const rowSlice   = trEndMatch ? afterTh.slice(0, trEndMatch.index) : afterTh.slice(0, 500);

    const tds = [...rowSlice.matchAll(/<TD[^>]*>([\s\S]*?)<\/TD>/gi)]
      .map(td => td[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').replace(/\s+/g, ' ').trim());

    if (tds.length < 2) return null;
    const truck  = tds[0].replace('%', '').trim();
    const driver = tds[1].replace('%', '').trim();
    if (!truck || !driver || isNaN(parseFloat(truck)) || isNaN(parseFloat(driver))) return null;

    return {
      truckNatAvg:  truck,
      driverNatAvg: driver,
      asOf: asOfMatch ? asOfMatch[1] : null,
    };
  } catch (_) { return null; }
}

// Parse the FMCSA data snapshot date from the SAFER HTML page header.
// Returns "MM/DD/YYYY" string or null.
// Page header: "...FMCSA management information systems as of <FONT ...>10/31/2026</FONT>."
export function parseSaferSnapshotDate(html) {
  const m = html.match(/information\s+systems\s+as\s+of\s*(?:<[^>]+>)?\s*([\d]{1,2}\/[\d]{1,2}\/[\d]{4})/i);
  return m ? m[1] : null;
}

// Parse MCS-150 Mileage (Year) from the SAFER HTML company snapshot page.
// Exported for use in tests.
// SAFER structure (immediately after the MCS-150 Mileage (Year): label cell):
//   <TD valign=top><FONT ...><B>5,500,000 (2026)&nbsp;</TD>
// Returns { mileage: number, mileageYear: number } or null when not found.
export function parseSaferMileage(html) {
  try {
    const idx = html.search(/MCS-150\s+Mileage\s*\(Year\)\s*:/i);
    if (idx < 0) return null;
    const tdStart = html.indexOf('<TD', idx);
    if (tdStart < 0) return null;
    const tdEnd = html.indexOf('</TD>', tdStart);
    if (tdEnd < 0) return null;
    const text = html.slice(tdStart, tdEnd)
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const m = text.match(/^([\d,]+)\s*\((\d{4})\)/);
    if (!m) return null;
    const mileage     = parseInt(m[1].replace(/,/g, ''), 10);
    const mileageYear = parseInt(m[2], 10);
    if (isNaN(mileage) || isNaN(mileageYear)) return null;
    return { mileage, mileageYear };
  } catch (_) { return null; }
}

// Parse the first <TABLE summary="Inspections"> from SAFER HTML (24-month carrier data).
// Exported for use in tests.
// Columns: Inspection Type | Vehicle | Driver | Hazmat | IEP
// Rows: Inspections | Out of Service | Out of Service % | Nat'l Average %
// Returns { vehicleInsp, driverInsp, vehicleOosInsp, driverOosInsp, vehicleOosPct, driverOosPct }
// or null when the table cannot be found or parsed.
export function parseSaferInspections(html) {
  try {
    const tableMatch = html.match(/<TABLE[^>]*summary="Inspections"[^>]*>([\s\S]*?)<\/TABLE>/i);
    if (!tableMatch) return null;
    const tbl = tableMatch[1];

    const rows = [];
    const rowRe = /<TR[^>]*>([\s\S]*?)<\/TR>/gi;
    let m;
    while ((m = rowRe.exec(tbl)) !== null) rows.push(m[1]);

    const tdVals = (row) => [...row.matchAll(/<TD[^>]*>([\s\S]*?)<\/TD>/gi)]
      .map(td => td[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').replace(/%/g, '').trim());

    let vehicleInsp = null, driverInsp = null;
    let vehicleOosInsp = null, driverOosInsp = null;
    let vehicleOosPct = null, driverOosPct = null;

    for (const row of rows) {
      const th = row.match(/<TH[^>]*SCOPE="ROW"[^>]*>([\s\S]*?)<\/TH>/i);
      if (!th) continue;
      const label = th[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').trim();
      const cells = tdVals(row);
      if (!cells.length) continue;

      if (/^inspections$/i.test(label)) {
        vehicleInsp = parseInt(cells[0], 10);
        driverInsp  = parseInt(cells[1], 10);
      } else if (/^out of service$/i.test(label)) {
        vehicleOosInsp = parseInt(cells[0], 10);
        driverOosInsp  = parseInt(cells[1], 10);
      } else if (/^out of service\s*%$/i.test(label)) {
        vehicleOosPct = parseFloat(cells[0]);
        driverOosPct  = parseFloat(cells[1]);
      }
    }

    if (vehicleInsp === null && driverInsp === null) return null;
    return {
      vehicleInsp:    isNaN(vehicleInsp)    ? null : vehicleInsp,
      driverInsp:     isNaN(driverInsp)     ? null : driverInsp,
      vehicleOosInsp: isNaN(vehicleOosInsp) ? null : vehicleOosInsp,
      driverOosInsp:  isNaN(driverOosInsp)  ? null : driverOosInsp,
      vehicleOosPct:  isNaN(vehicleOosPct)  ? null : vehicleOosPct,
      driverOosPct:   isNaN(driverOosPct)   ? null : driverOosPct,
    };
  } catch (_) { return null; }
}

// Fetch SAFER snapshot HTML once and extract all data points.
// Retries once on timeout (SAFER occasionally drops connections under load).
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

async function fetchSaferData(dot) {
  const url = `${SAFER_BASE}/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=${dot}`;

  async function attempt() {
    const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) {
      const err = new Error(`SAFER HTTP ${res.status}`);
      err._httpStatus = res.status;
      throw err;
    }
    return res.text();
  }

  let html = null;
  const tSafer = Date.now();
  try {
    html = await attempt();
    console.log(`[TIMING][FMCSA] SAFER HTML snapshot (DOT ${dot}): ${ms(tSafer)}`);
  } catch (e) {
    const reason = e?.message || String(e);
    if (isSaferRetryable(e, e?._httpStatus)) {
      console.warn(`[SAFER] DOT ${dot} — attempt 1 failed (${reason}), retrying in 2s`);
      await new Promise(r => setTimeout(r, 2000));
      try {
        html = await attempt();
        console.log(`[TIMING][FMCSA] SAFER HTML snapshot (DOT ${dot}): ${ms(tSafer)} (retry)`);
      } catch (e2) {
        console.error(`[SAFER] DOT ${dot} — attempt 2 failed (${e2?.message || e2}), giving up`);
        console.log(`[TIMING][FMCSA] SAFER HTML snapshot (DOT ${dot}): ${ms(tSafer)} (failed after retry)`);
      }
    } else {
      console.error(`[SAFER] DOT ${dot} — fetch failed (${reason}), not retryable`);
      console.log(`[TIMING][FMCSA] SAFER HTML snapshot (DOT ${dot}): ${ms(tSafer)} (failed)`);
    }
  }

  if (!html) {
    console.warn(`[SAFER] DOT ${dot} — HTML unavailable, inspection data will be empty`);
    return { _saferUnavailable: true };
  }
  const result = {
    phone:        parseSaferPhone(html),
    crashes:      parseSaferCrashes(html),
    oos:          parseSaferOosAverages(html),
    inspections:  parseSaferInspections(html),
    snapshotDate: parseSaferSnapshotDate(html),
    mileage:      parseSaferMileage(html),
  };
  if (!result.inspections) {
    console.warn(`[SAFER] DOT ${dot} — HTML fetched but inspection table could not be parsed`);
  } else if (result.inspections.vehicleInsp == null) {
    console.warn(`[SAFER] DOT ${dot} — inspection table parsed but vehicle count is empty/NaN`);
  }
  return result;
}

async function fetchGrantDate(dot, webKey) {
  const t = Date.now();
  try {
    const r = await fetchFmcsa(fmcsaUrl(`/carriers/${dot}/authority`, webKey));
    const result = r.ok ? extractGrantDate(await r.json()) : '';
    console.log(`[TIMING][FMCSA] QCMobile authority (DOT ${dot}): ${ms(t)}`);
    return { date: result, error: null };
  } catch (e) {
    console.error(`[FMCSA] Authority fetch failed for DOT ${dot} (${ms(t)}): ${e.message}`);
    return { date: '', error: e.message };
  }
}

// ── Exported core lookup functions (used by /api/lookup combined endpoint) ───

export async function fmcsaDotLookup(dot, webKey) {
  const tTotal = Date.now();
  console.log(`[TIMING][FMCSA] DOT ${dot}: wave 1 start — carrier + docket-numbers in parallel`);
  const tWave1 = Date.now();
  const [carrierRes, docketRes] = await Promise.all([
    fetchFmcsa(fmcsaUrl(`/carriers/${dot}`, webKey)),
    fetchFmcsa(fmcsaUrl(`/carriers/${dot}/docket-numbers`, webKey)),
  ]);
  console.log(`[TIMING][FMCSA] DOT ${dot}: wave 1 (carrier+docket parallel): ${ms(tWave1)}`);

  if (carrierRes.status === 404) {
    const err = new Error(`DOT ${dot} not found in FMCSA database`); err.httpStatus = 404; throw err;
  }
  if (!carrierRes.ok) throw new Error(`FMCSA API HTTP ${carrierRes.status} for DOT ${dot}`);

  const c = (await carrierRes.json())?.content?.carrier;
  if (!c) { const err = new Error('FMCSA returned no carrier record for that DOT'); err.httpStatus = 404; throw err; }

  const docketJson = docketRes.ok ? await docketRes.json() : null;

  const tWave2 = Date.now();
  const [grantResult, saferData] = await Promise.all([
    fetchGrantDate(dot, webKey),
    fetchSaferData(dot),
  ]);
  console.log(`[TIMING][FMCSA] DOT ${dot}: wave 2 (authority+SAFER parallel): ${ms(tWave2)}`);
  console.log(`[TIMING][FMCSA] DOT ${dot}: total: ${ms(tTotal)}`);
  const sourceErrors = {};
  if (grantResult.error) sourceErrors.authorityGrantDate = grantResult.error;
  if (saferData._saferUnavailable) sourceErrors.safer = 'SAFER HTML unavailable';
  return buildPayload(c, dot, docketJson, grantResult.date, saferData, sourceErrors);
}

export async function fmcsaMcLookup(mc, webKey) {
  const docketRes = await fetchFmcsa(fmcsaUrl(`/carriers/docket-number/${mc}`, webKey));
  if (docketRes.status === 404) { const e = new Error(`MC ${mc} not found in FMCSA database`); e.httpStatus = 404; throw e; }
  if (!docketRes.ok) throw new Error(`FMCSA API HTTP ${docketRes.status} for MC ${mc}`);

  // GET /carriers/docket-number/{mc} returns { content: [ { carrier: {…} } ] }
  // — content is an ARRAY of objects, each with a nested .carrier property.
  // Accept legacy shapes (content.carrier, content as carrier) for resilience.
  const json = await docketRes.json();
  const raw = json?.content;
  const c = Array.isArray(raw) ? raw[0]?.carrier
          : raw?.carrier       ? raw.carrier
          : (raw?.dotNumber    ? raw : null);
  if (!c || typeof c !== 'object' || !c.dotNumber) {
    console.error('[FMCSA] MC', mc, 'docket lookup: unexpected response —', JSON.stringify(json).slice(0, 300));
    const e = new Error('FMCSA returned no carrier record for that MC number'); e.httpStatus = 404; throw e;
  }

  const dot = String(c.dotNumber);
  const [docketsRes, grantResult, saferData] = await Promise.all([
    fetchFmcsa(fmcsaUrl(`/carriers/${dot}/docket-numbers`, webKey)).then(r => r.ok ? r.json() : null),
    fetchGrantDate(dot, webKey),
    fetchSaferData(dot),
  ]);
  const sourceErrors = {};
  if (grantResult.error) sourceErrors.authorityGrantDate = grantResult.error;
  if (saferData._saferUnavailable) sourceErrors.safer = 'SAFER HTML unavailable';
  return buildPayload(c, dot, docketsRes, grantResult.date, saferData, sourceErrors);
}

// ── Socrata authority history — grant date fallback ─────────────────────────
// Dataset yu5v-wbh6 "Motus AuthHist - All With History" has per-docket
// authority events with status_change_date (YYYYMMDD) and reason (GRANTED,
// REINSTATED, etc.).  Used when QCMobile /authority has no date fields.
const AUTH_HIST_DS        = 'yu5v-wbh6';
const AUTH_HIST_TIMEOUT   = 5_000;
// Only common/contract carrier authority types — ignore broker rows.
const CARRIER_AUTH_TYPES  = new Set([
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

export async function fetchSocrataGrantDate(dot, opts = {}) {
  const t = Date.now();

  // ── 1. Try nightly-loaded DB cache first (fast, reliable) ──────────────
  try {
    const sb = opts.supabase || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const { data: cached } = await sb
      .from('fmcsa_authority_cache')
      .select('earliest_grant_date,earliest_event_date,earliest_event_reason,reinstatement,loaded_at')
      .eq('dot_number', dot)
      .maybeSingle();

    if (cached) {
      // Stale check: if loaded_at is older than 48h, treat as stale and try Socrata
      const age = Date.now() - new Date(cached.loaded_at).getTime();
      if (age < 48 * 60 * 60 * 1000) {
        const grantDate = cached.earliest_grant_date ?? '';
        const reinstatement = cached.reinstatement ?? null;
        const reinstatementNote = reinstatement
          ? `Authority reinstated on ${reinstatement.reinstatedDate} after a lapse, verify carrier`
          : null;
        const earliestEventDate = cached.earliest_event_date ?? null;
        const earliestEventReason = cached.earliest_event_reason ?? null;
        console.log(`[TIMING][AUTH-HIST] DB cache hit for DOT ${dot}: ${ms(t)}`);
        return { date: grantDate || earliestEventDate || '', error: null, reinstatementNote, reinstatement, fromCache: true, earliestEventDate, earliestEventReason };
      }
      console.log(`[AUTH-HIST] DB cache stale for DOT ${dot} (${Math.round(age / 3600000)}h old), trying Socrata`);
    } else {
      // Cache miss — if the nightly AUTH-CACHE load succeeded recently, FMCSA
      // simply has no authority history for this DOT.  No need to call Socrata.
      const { data: dls } = await sb
        .from('daily_load_status')
        .select('last_verified_at')
        .eq('table_name', 'fmcsa_authority_cache')
        .maybeSingle();
      if (dls?.last_verified_at) {
        const loadAge = Date.now() - new Date(dls.last_verified_at).getTime();
        if (loadAge < 48 * 60 * 60 * 1000) {
          console.log(`[AUTH-HIST] DB cache miss for DOT ${dot} — AUTH-CACHE load is fresh (${Math.round(loadAge / 3600000)}h), treating as no records`);
          return { date: '', error: null, fromCache: true };
        }
        console.log(`[AUTH-HIST] DB cache miss for DOT ${dot} — AUTH-CACHE load is stale (${Math.round(loadAge / 3600000)}h), trying Socrata`);
      }
    }
  } catch (e) {
    console.warn(`[AUTH-HIST] DB cache read failed for DOT ${dot}: ${e.message}`);
  }

  // ── 2. Live Socrata fallback ───────────────────────────────────────────
  try {
    const where = `usdot_number='${dot}'`;
    const url = `${SOCRATA_BASE}/${AUTH_HIST_DS}.json?$where=${encodeURIComponent(where)}&$order=status_change_date ASC&$limit=200`;
    const r = await fetch(url, { headers: socrataHeaders(), signal: AbortSignal.timeout(AUTH_HIST_TIMEOUT) });
    if (!r.ok) {
      console.warn(`[AUTH-HIST] Socrata HTTP ${r.status} for DOT ${dot} (${ms(t)})`);
      return { date: '', error: `Socrata HTTP ${r.status}`, reinstatementNote: null };
    }
    const rows = await r.json();
    console.log(`[TIMING][AUTH-HIST] Socrata authority history (DOT ${dot}): ${ms(t)} — ${rows.length} rows`);

    // Filter to carrier authority types (exclude broker)
    const carrierRows = rows.filter(row => {
      const authType = (row.op_auth_type ?? '').toLowerCase();
      return CARRIER_AUTH_TYPES.has(authType);
    });

    // Find earliest GRANTED row
    const grantedRows = carrierRows.filter(r => (r.reason ?? '').toUpperCase() === 'GRANTED');
    let grantDate = '';
    if (grantedRows.length > 0) {
      // Already sorted ASC by status_change_date
      const d = parseYmd(grantedRows[0].status_change_date);
      if (d) grantDate = d.toISOString().slice(0, 10);
    }

    // If no GRANTED row, use the earliest event of ANY reason as a lower bound.
    // ~23% of active carriers have no GRANTED row (original grant predates AuthHist).
    let earliestEventDate = null;
    let earliestEventReason = null;
    if (!grantDate && carrierRows.length > 0) {
      const d = parseYmd(carrierRows[0].status_change_date);
      if (d) {
        earliestEventDate = d.toISOString().slice(0, 10);
        earliestEventReason = carrierRows[0].reason ?? 'Unknown';
      }
    }

    // Check for reinstatement in the last 90 days.
    let reinstatement = null;
    const now = new Date();
    const cutoff = new Date(now.getTime() - 90 * 86_400_000);
    for (const row of carrierRows) {
      if ((row.reason ?? '').toUpperCase() !== 'REINSTATED') continue;
      const rDate = parseYmd(row.status_change_date);
      if (!rDate || rDate < cutoff) continue;

      const reinstatedDate = rDate.toISOString().slice(0, 10);

      // Scan backwards for the preceding suspension/revocation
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

    // Backfill cache on live success (fire-and-forget)
    if (grantDate || earliestEventDate) {
      try {
        const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
        sb.from('fmcsa_authority_cache')
          .upsert({
            dot_number: dot,
            earliest_grant_date: grantDate || null,
            earliest_event_date: earliestEventDate,
            earliest_event_reason: earliestEventReason,
            reinstatement,
            loaded_at: new Date().toISOString(),
          }, { onConflict: 'dot_number' })
          .then(({ error }) => { if (error) console.warn(`[AUTH-HIST] Cache backfill failed: ${error.message}`); })
          .catch(e => console.warn(`[AUTH-HIST] Cache backfill exception: ${e.message}`));
      } catch (_) { /* ignore */ }
    }

    const reinstatementNote = reinstatement
      ? `Authority reinstated on ${reinstatement.reinstatedDate} after a lapse, verify carrier`
      : null;

    return { date: grantDate || earliestEventDate || '', error: null, reinstatementNote, reinstatement, earliestEventDate, earliestEventReason };
  } catch (e) {
    const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    const reason    = isTimeout ? 'Socrata timeout' : e.message;
    console.warn(`[AUTH-HIST] Authority history for DOT ${dot} failed (${ms(t)}): ${reason}`);
    return { date: '', error: reason, reinstatementNote: null };
  }
}

export { getWebKey, extractGrantDate };

// ── DOT lookup ────────────────────────────────────────────────────────────────
router.get('/dot/:dot', async (req, res, next) => {
  try {
    const webKey = getWebKey();
    if (!webKey) return res.status(503).json({ error: 'FMCSA web key not configured — set FMCSA_WEBKEY in .env' });
    const dot = req.params.dot.replace(/\D/g, '');
    if (!dot) return res.status(400).json({ error: 'Invalid DOT number' });
    const result = await fmcsaDotLookup(dot, webKey);
    res.json(result);
  } catch (e) {
    if (isNetworkError(e)) return res.status(503).json({ cannotVerify: true, lastAttemptAt: new Date().toISOString(), error: e.message });
    if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message });
    next(e);
  }
});

// ── MC number lookup ──────────────────────────────────────────────────────────
router.get('/mc/:mc', async (req, res, next) => {
  try {
    const webKey = getWebKey();
    if (!webKey) return res.status(503).json({ error: 'FMCSA web key not configured — set FMCSA_WEBKEY in .env' });
    const mc = req.params.mc.replace(/^(MC|FF)/i, '').replace(/\D/g, '');
    if (!mc) return res.status(400).json({ error: 'Invalid MC number' });
    const result = await fmcsaMcLookup(mc, webKey);
    res.json(result);
  } catch (e) {
    if (isNetworkError(e)) return res.status(503).json({ cannotVerify: true, lastAttemptAt: new Date().toISOString(), error: e.message });
    if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message });
    next(e);
  }
});

// ── Legacy: keep /:dot working so existing bookmarks don't break ──────────────
router.get('/:dot', async (req, res, next) => {
  try {
    const webKey = getWebKey();
    if (!webKey) return res.status(503).json({ error: 'FMCSA web key not configured — set FMCSA_WEBKEY in .env' });

    const dot = req.params.dot.replace(/\D/g, '');
    if (!dot) return res.status(400).json({ error: 'Invalid DOT number' });

    const [carrierRes, docketRes] = await Promise.all([
      fetchFmcsa(fmcsaUrl(`/carriers/${dot}`, webKey)),
      fetchFmcsa(fmcsaUrl(`/carriers/${dot}/docket-numbers`, webKey)),
    ]);

    if (carrierRes.status === 404) return res.status(404).json({ error: `DOT ${dot} not found in FMCSA database` });
    if (!carrierRes.ok) throw new Error(`FMCSA API HTTP ${carrierRes.status} for DOT ${dot}`);

    const c = (await carrierRes.json())?.content?.carrier;
    if (!c) return res.status(404).json({ error: 'FMCSA returned no carrier record for that DOT' });

    const docketJson = docketRes.ok ? await docketRes.json() : null;
    const [grantResult, saferData] = await Promise.all([
      fetchGrantDate(dot, webKey),
      fetchSaferData(dot),
    ]);
    const sourceErrors = {};
    if (grantResult.error) sourceErrors.authorityGrantDate = grantResult.error;
    if (saferData._saferUnavailable) sourceErrors.safer = 'SAFER HTML unavailable';

    res.json(buildPayload(c, dot, docketJson, grantResult.date, saferData, sourceErrors));
  } catch (e) {
    if (isNetworkError(e)) {
      return res.status(503).json({ cannotVerify: true, lastAttemptAt: new Date().toISOString(), error: e.message });
    }
    next(e);
  }
});

export default router;
