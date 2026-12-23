// GET /api/chameleon/:dot
//
// Checks census_contacts (nightly mirror of FMCSA Company Census az4n-8mr2)
// for other carriers sharing the vetting carrier's phone, email, physical
// address, or officer name, then classifies each linked carrier as HOLD-worthy
// or informational.  Zero live Socrata calls during vetting.
//
// HOLD if the linked carrier "went bad" AND the bad event is recent/still active:
//   - OOS order              → oos_orders table         (daily mirror of p2mt-9ige)
//   - Involuntary revocation → safer_revocations table  (daily mirror of sa6p-acbp)
//   - Involuntary suspension → motus_suspensions table  (daily mirror of wb4f-neki)
//   - Safety rating U or C   → census_contacts (from CC row already fetched)
//   - Lapsed BIPD insurance  → insurance_cancellations  (daily mirror of FMCSA BMC-35)
//
// Tightened HOLD rule (isHoldWorthy):
//   condA — carrier is inactive OR bad event is still in effect (not rescinded)
//   condB — event is still active OR within chameleonLookbackDays (default 1095 = 3 yrs)
// Old/rescinded events on active carriers → informational only.
//
// Shared service: if >5 carriers share a field value, treat as dispatch/agent →
//   one summary informational entry, no individual HOLD checks.
//
// Officer rule: officer name match only counts if the linked carrier also shares
//   the vetting carrier's state, or shares phone, or shares street address.
//
// Cache: results stored in chameleon_cache for 24 h (same DOT vetted by many brokers
//   = 1 lookup per day). Response includes pulledAt timestamp.
// Census staleness: if census_contacts last_verified_at > 48 h → notReviewed.

import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { fetchSettings } from '../lib/settings.js';

const router = express.Router();

const SHARED_SERVICE_THRESHOLD = 5;  // >5 sharing same value → shared service
const MAX_CENSUS_AGE_MS = 48 * 60 * 60 * 1000;  // 48 h

// Increment when the cache result shape changes (new fields added/removed) so stale
// cache entries are automatically invalidated rather than served with missing fields.
const CACHE_VERSION = '6';

// Columns fetched for linked carrier results
const LINKED_SELECT = 'dot_number,legal_name,status_code,safety_rating,phy_city,phy_state';

function ms(start) { return `${Date.now() - start}ms`; }

function norm(s) { return String(s ?? '').toUpperCase().trim().replace(/\s+/g, ' '); }

function fmtPhone(p) {
  const d = String(p ?? '').replace(/\D/g, '');
  if (d.length === 10) return `(${d.slice(0,3)}) ${d.slice(3,6)}-${d.slice(6)}`;
  return p;
}

function statusLabel(code) {
  return code === 'A' ? 'Active' : code === 'I' ? 'Inactive' : code === 'P' ? 'Pending' : (code ?? 'Unknown');
}

// Escape value for PostgREST .or() filter — double-quote if it contains special chars
function pgOrVal(val) {
  if (/[,()."']/.test(val)) return `"${val.replace(/"/g, '""')}"`;
  return val;
}

// Returns array of bad-reason objects for a given DOT number.
// OOS orders, revocations, and suspensions are read from Supabase tables (daily mirrors).
// Each reason carries:
//   stillActive  — true if the event has not been resolved/rescinded
//   eventDate    — ISO date string used for lookback window comparison (or null)
//   rescindDate  — ISO date string when it was resolved, if applicable
//
// "stillActive" semantics per type:
//   oos         — explicit: !rescind_date
//   revocation  — proxy: carrier is currently inactive (status_code='I')
//   suspension  — proxy: carrier is currently inactive
//   rating      — proxy: carrier is currently inactive
//   lapsed_bipd — always true (removed from table when replaced by new policy)
async function getBadReasons(dot, ccRow, supabase) {
  const tTotal  = Date.now();
  const reasons    = [];
  const isInactive = ccRow?.status_code === 'I';

  // Safety rating from CC row — no extra query needed
  if (ccRow?.safety_rating === 'U') {
    reasons.push({ type: 'rating', description: 'Safety rating: Unsatisfactory', date: null, rescindDate: null, stillActive: isInactive, eventDate: null });
  }
  if (ccRow?.safety_rating === 'C') {
    reasons.push({ type: 'rating', description: 'Safety rating: Conditional',   date: null, rescindDate: null, stillActive: isInactive, eventDate: null });
  }

  // Run all 6 Supabase queries in parallel
  const tQueries = Date.now();
  const [
    { data: oosRows },
    { data: revRows },
    { data: noticeRows },
    { data: motusRows },
    { data: motusNoticeRows },
    { data: lapsedRow },
  ] = await Promise.all([
    supabase.from('oos_orders')              .select('oos_reason,oos_date,rescind_date')  .eq('dot_number', dot).limit(5),
    supabase.from('safer_revocations')       .select('order_type_desc,effective_date')    .eq('dot_number', dot).limit(5),
    supabase.from('safer_revocation_notices').select('order_type_desc,serve_date')        .eq('dot_number', dot).limit(5),
    supabase.from('motus_suspensions')       .select('order_type_desc,effective_date')    .eq('dot_number', dot).limit(5),
    supabase.from('motus_suspension_notices').select('order_type_desc,serve_date')        .eq('dot_number', dot).limit(5),
    supabase.from('insurance_cancellations') .select('effective_date').eq('dot_number', dot).eq('status', 'lapsed').maybeSingle(),
  ]);
  console.log(`[TIMING][CHAM]   Supabase 6 queries parallel (linked DOT ${dot}): ${ms(tQueries)}`);

  // OOS orders
  for (const o of (oosRows ?? [])) {
    const rescindDate = o.rescind_date ?? null;
    reasons.push({
      type:        'oos',
      description: `OOS order: ${o.oos_reason ?? ''}`,
      date:        o.oos_date ?? null,
      rescindDate,
      stillActive: !rescindDate,
      eventDate:   o.oos_date ?? null,
    });
  }

  // SAFER involuntary revocations — confirmed (order2_effective_date present)
  for (const r of (revRows ?? [])) {
    const d = r.effective_date ?? null;
    reasons.push({ type: 'revocation', description: r.order_type_desc, date: d, rescindDate: null, stillActive: isInactive, eventDate: d });
  }

  // SAFER revocation notices — order served but no effective date on record.
  // stillActive: false → informational only, never HOLD.
  for (const n of (noticeRows ?? [])) {
    const serveLabel = n.serve_date ? `served ${n.serve_date}` : '(serve date unknown)';
    reasons.push({
      type:        'revocation_notice',
      description: `Revocation notice ${serveLabel} — no effective date on record`,
      date:        null,
      rescindDate: null,
      stillActive: false,
      eventDate:   null,
    });
  }

  // Motus involuntary suspensions — confirmed (order1_effective_date present)
  for (const m of (motusRows ?? [])) {
    const d = m.effective_date ?? null;
    reasons.push({ type: 'suspension', description: m.order_type_desc, date: d, rescindDate: null, stillActive: isInactive, eventDate: d });
  }

  // Motus suspension notices — informational only
  for (const n of (motusNoticeRows ?? [])) {
    const serveLabel = n.serve_date ? `served ${n.serve_date}` : '(serve date unknown)';
    reasons.push({
      type:        'suspension_notice',
      description: `Suspension notice ${serveLabel} — no effective date on record`,
      date:        null,
      rescindDate: null,
      stillActive: false,
      eventDate:   null,
    });
  }

  // Lapsed BIPD — insurance_cancellations table (refreshed daily from FMCSA BMC-35)
  if (lapsedRow) {
    reasons.push({ type: 'lapsed_bipd', description: 'Lapsed BIPD insurance, no replacement on file', date: lapsedRow.effective_date ?? null, rescindDate: null, stillActive: true, eventDate: lapsedRow.effective_date ?? null });
  }

  console.log(`[TIMING][CHAM]   getBadReasons total (linked DOT ${dot}): ${ms(tTotal)} — 6 parallel Supabase queries`);
  return reasons;
}

// Checks that all enforcement mirror tables were loaded successfully within the
// last 48 hours. Returns { ok, loadedAt }.
async function getEnforcementTableStatus(supabase) {
  const MAX_AGE_MS = 48 * 60 * 60 * 1000;
  const now        = Date.now();

  const tStatus = Date.now();
  const TABLE_NAMES = ['oos_orders', 'motus_suspensions', 'safer_revocations', 'safer_revocation_notices'];
  const results = await Promise.all(
    TABLE_NAMES.map(tn => supabase.from('daily_load_status').select('last_verified_at').eq('table_name', tn).maybeSingle()),
  );
  console.log(`[TIMING][CHAM] Supabase enforcement table status (4 parallel): ${ms(tStatus)}`);

  const stale = [];
  const timestamps = [];
  for (let i = 0; i < TABLE_NAMES.length; i++) {
    const ts = results[i].data?.last_verified_at;
    const err = results[i].error;
    if (err) {
      stale.push(`${TABLE_NAMES[i]}: query error — ${err.message}`);
    } else if (!ts) {
      stale.push(`${TABLE_NAMES[i]}: no row in daily_load_status`);
    } else if (now - new Date(ts).getTime() > MAX_AGE_MS) {
      const ageH = ((now - new Date(ts).getTime()) / 3_600_000).toFixed(1);
      stale.push(`${TABLE_NAMES[i]}: ${ageH}h old (${ts})`);
    } else {
      timestamps.push(ts);
    }
  }

  if (stale.length > 0) {
    console.warn(`[CHAMELEON] Enforcement table status FAIL:\n  ${stale.join('\n  ')}`);
    return { ok: false, loadedAt: null, staleDetail: stale };
  }

  return { ok: true, loadedAt: [...timestamps].sort()[0] };
}

// ── Contact snapshot normalization ────────────────────────────────────────────
// Formatting differences (phone formatting, street abbreviations, extra spaces)
// must NOT trigger a HOLD — only genuine data changes should.
const STREET_ABBREV = new Map([
  ['STREET','ST'],  ['AVENUE','AVE'],    ['BOULEVARD','BLVD'], ['DRIVE','DR'],
  ['ROAD','RD'],    ['LANE','LN'],       ['COURT','CT'],       ['CIRCLE','CIR'],
  ['HIGHWAY','HWY'],['PLACE','PL'],      ['SUITE','STE'],      ['TERRACE','TER'],
  ['TRAIL','TRL'],  ['PARKWAY','PKWY'],  ['EXPRESSWAY','EXPY'],
]);
function normPhone(s)  { return (s ?? '').replace(/\D/g, ''); }
function normText(s)   { return (s ?? '').trim().toUpperCase().replace(/\s+/g, ' '); }
function normStreet(s) { return normText(s).split(' ').map(w => STREET_ABBREV.get(w) ?? w).join(' '); }

const CONTACT_FIELDS = [
  { key: 'phone',             label: 'Phone',     norm: normPhone  },
  { key: 'email_address',     label: 'Email',     norm: normText   },
  { key: 'phy_street',        label: 'Street',    norm: normStreet },
  { key: 'phy_city',          label: 'City',      norm: normText   },
  { key: 'phy_state',         label: 'State',     norm: normText   },
  { key: 'company_officer_1', label: 'Officer 1', norm: normText   },
  { key: 'company_officer_2', label: 'Officer 2', norm: normText   },
];

async function checkContactSnapshot(dot, self, supabase) {
  const CHANGE_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
  const now              = new Date().toISOString();
  const lookbackCutoff   = new Date(Date.now() - CHANGE_WINDOW_MS).toISOString();

  const t = Date.now();
  const [snapRes, changesRes] = await Promise.all([
    supabase.from('carrier_contact_snapshots')
      .select('phone,email_address,phy_street,phy_city,phy_state,company_officer_1,company_officer_2,first_seen_at')
      .eq('dot_number', dot)
      .maybeSingle(),
    supabase.from('carrier_contact_changes')
      .select('field_label,old_value,new_value,detected_at')
      .eq('dot_number', dot)
      .gte('detected_at', lookbackCutoff)
      .order('detected_at', { ascending: true }),
  ]);
  console.log(`[TIMING][CHAM] Supabase snapshot + changes read (DOT ${dot}): ${ms(t)}`);

  const snap         = snapRes.data;
  const priorChanges = changesRes.data ?? [];

  const snapPayload = {
    phone:             self.phone             ?? null,
    email_address:     self.email_address     ?? null,
    phy_street:        self.phy_street        ?? null,
    phy_city:          self.phy_city          ?? null,
    phy_state:         self.phy_state         ?? null,
    company_officer_1: self.company_officer_1 ?? null,
    company_officer_2: self.company_officer_2 ?? null,
    mcs150_date:       self.mcs150_date       ?? null,
    last_seen_at:      now,
  };

  if (!snap) {
    supabase.from('carrier_contact_snapshots')
      .insert({ dot_number: dot, ...snapPayload, first_seen_at: now })
      .then(({ error }) => { if (error) console.warn('[CHAM] Snapshot insert failed:', error.message); })
      .catch(e => console.warn('[CHAM] Snapshot insert exception:', e.message));
    return { firstSeen: now };
  }

  const newDiffs = [];
  for (const { key, label, norm: normFn } of CONTACT_FIELDS) {
    if (normFn(snap[key]) !== normFn(self[key])) {
      newDiffs.push({ field_name: key, field_label: label, old_value: snap[key] ?? null, new_value: self[key] ?? null, detected_at: now });
    }
  }

  supabase.from('carrier_contact_snapshots')
    .update({ ...snapPayload, ...(newDiffs.length > 0 ? { last_changed_at: now } : {}) })
    .eq('dot_number', dot)
    .then(({ error }) => { if (error) console.warn('[CHAM] Snapshot update failed:', error.message); })
    .catch(e => console.warn('[CHAM] Snapshot update exception:', e.message));

  if (newDiffs.length > 0) {
    supabase.from('carrier_contact_changes')
      .insert(newDiffs.map(d => ({ dot_number: dot, field_name: d.field_name, field_label: d.field_label, old_value: d.old_value, new_value: d.new_value, detected_at: d.detected_at })))
      .then(({ error }) => { if (error) console.warn('[CHAM] Change log insert failed:', error.message); })
      .catch(e => console.warn('[CHAM] Change log insert exception:', e.message));
  }

  const recentChanges = [
    ...priorChanges,
    ...newDiffs.map(d => ({ field_label: d.field_label, old_value: d.old_value, new_value: d.new_value, detected_at: d.detected_at })),
  ];

  if (recentChanges.length === 0) return null;

  const mcs150Date   = self.mcs150_date ?? null;
  const mcs150Recent = (() => {
    if (!mcs150Date) return false;
    const dt = new Date(mcs150Date);
    if (isNaN(dt.getTime())) return false;
    return dt.getTime() > Date.now() - CHANGE_WINDOW_MS;
  })();

  return { recentChanges, mcs150Recent, mcs150Date };
}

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

// ── Linkage search helpers (census_contacts, Supabase) ───────────────────────

async function searchByField(supabase, column, value, dot) {
  const { data, error } = await supabase
    .from('census_contacts')
    .select(LINKED_SELECT)
    .eq(column, value)
    .neq('dot_number', dot)
    .limit(SHARED_SERVICE_THRESHOLD + 1);
  if (error) throw new Error(`census_contacts ${column} search: ${error.message}`);
  return data || [];
}

async function searchByAddress(supabase, street, city, state, dot) {
  const { data, error } = await supabase
    .from('census_contacts')
    .select(LINKED_SELECT)
    .eq('street_norm', street)
    .eq('city_norm', city)
    .eq('phy_state', state)
    .neq('dot_number', dot)
    .limit(SHARED_SERVICE_THRESHOLD + 1);
  if (error) throw new Error(`census_contacts address search: ${error.message}`);
  return data || [];
}

async function searchByOfficer(supabase, name, corrobFilter, dot) {
  // Search both officer columns in parallel, each with corroboration
  const queries = [];
  for (const col of ['officer_1_norm', 'officer_2_norm']) {
    let q = supabase
      .from('census_contacts')
      .select(LINKED_SELECT)
      .eq(col, name)
      .neq('dot_number', dot)
      .limit(SHARED_SERVICE_THRESHOLD + 1);
    if (corrobFilter) q = q.or(corrobFilter);
    queries.push(q);
  }
  const results = await Promise.all(queries);
  for (const r of results) {
    if (r.error) throw new Error(`census_contacts officer search: ${r.error.message}`);
  }
  // Deduplicate across both columns
  const seen = new Set();
  const rows = [];
  for (const r of results) {
    for (const row of (r.data || [])) {
      if (!seen.has(row.dot_number)) {
        seen.add(row.dot_number);
        rows.push(row);
      }
    }
  }
  return rows;
}

// ── Census staleness check ───────────────────────────────────────────────────

async function getCensusContactsStatus(supabase) {
  const { data, error } = await supabase
    .from('daily_load_status')
    .select('last_verified_at')
    .eq('table_name', 'census_contacts')
    .maybeSingle();
  if (error) return { ok: false, reason: `query error: ${error.message}` };
  if (!data?.last_verified_at) return { ok: false, reason: 'no row in daily_load_status' };
  const age = Date.now() - new Date(data.last_verified_at).getTime();
  if (age > MAX_CENSUS_AGE_MS) {
    const ageH = (age / 3_600_000).toFixed(1);
    return { ok: false, reason: `${ageH}h old (${data.last_verified_at})` };
  }
  return { ok: true };
}

// ── Main lookup (exported for /api/lookup combined endpoint) ─────────────────

export async function chameleonLookup(dot, tenantSlug) {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const cfg = await fetchSettings(tenantSlug);
  return _chameleonCore(dot, tenantSlug, supabase, cfg);
}

async function _chameleonCore(dot, tenantSlug, supabase, cfg) {
  const tTotal = Date.now();
  const lookbackDays = parseInt(cfg.chameleonLookbackDays, 10) || 1095;

  // 24-hour cache: census data updates at most daily.
  // Same DOT vetted by many brokers = one set of queries per 24 h.
  // Cache is also invalidated when any enforcement table was reloaded AFTER
  // the cache entry was saved.
  const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const t = Date.now();
  const [{ data: cached }, { data: newestLoad }] = await Promise.all([
    supabase.from('chameleon_cache').select('pulled_at,result').eq('dot_number', dot).maybeSingle(),
    supabase.from('daily_load_status')
      .select('last_verified_at')
      .order('last_verified_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  console.log(`[TIMING][CHAM] DOT ${dot}: Supabase cache + DLS read (parallel): ${ms(t)}`);

  const cachedVersion = parseInt(cached?.result?.cacheVersion, 10) || 0;
  const isCensusOnly  = !!(cached?.result?.censusOnly);
  if (cached &&
      (Date.now() - new Date(cached.pulled_at).getTime()) < CACHE_TTL_MS &&
      cachedVersion >= 3 &&
      !isCensusOnly) {
    const latestLoad = newestLoad?.last_verified_at;
    if (latestLoad && latestLoad > cached.pulled_at) {
      console.log(`[TIMING][CHAM] DOT ${dot}: cache STALE — enforcement refreshed after cache (${latestLoad} > ${cached.pulled_at})`);
    } else {
      console.log(`[TIMING][CHAM] DOT ${dot}: cache HIT — returning cached result, /chameleon total: ${ms(tTotal)}`);
      return { ...cached.result, pulledAt: cached.pulled_at, fromCache: true };
    }
  }
  console.log(`[TIMING][CHAM] DOT ${dot}: cache MISS — running full lookup`);

  // Enforcement tables must be populated and fresh.
  const tableStatus = await getEnforcementTableStatus(supabase);
  if (!tableStatus.ok) {
    console.warn('[CHAMELEON] Enforcement tables empty or stale — notReviewed for DOT', dot);
    const ce = cached?.result?.fmcsaRegisteredEmail;
    const base = { notReviewed: true, enforcementStale: true };
    if (ce != null) {
      return {
        ...base,
        censusCachedAt: cached.pulled_at,
        fmcsaRegisteredEmail:   ce,
        fmcsaRegisteredPhone:   cached.result.fmcsaRegisteredPhone ?? null,
        fmcsaRegisteredAddress: cached.result.fmcsaRegisteredAddress ?? null,
      };
    }
    return base;
  }
  const enforcementTablesLoadedAt = tableStatus.loadedAt;

  // Census contacts must be populated and fresh.
  const censusStatus = await getCensusContactsStatus(supabase);
  if (!censusStatus.ok) {
    console.warn(`[CHAMELEON] Census contacts stale — notReviewed for DOT ${dot}: ${censusStatus.reason}`);
    // Fallback: return cached census data for identity check if available
    const cr = cached?.result;
    if (cr?.fmcsaRegisteredEmail != null || (parseInt(cr?.cacheVersion, 10) || 0) >= 5) {
      return {
        notReviewed: true,
        censusStale: true,
        censusCachedAt: cached.pulled_at,
        fmcsaRegisteredEmail:   cr.fmcsaRegisteredEmail ?? null,
        fmcsaRegisteredPhone:   cr.fmcsaRegisteredPhone ?? null,
        fmcsaRegisteredAddress: cr.fmcsaRegisteredAddress ?? null,
      };
    }
    return { notReviewed: true, censusStale: true };
  }

  try {
    // 1. Fetch carrier's own CC row from census_contacts (Supabase, not Socrata).
    const tSelf = Date.now();
    const { data: self, error: selfErr } = await supabase
      .from('census_contacts')
      .select('*')
      .eq('dot_number', dot)
      .maybeSingle();
    console.log(`[TIMING][CHAM] census_contacts self row (DOT ${dot}): ${ms(tSelf)}`);
    if (selfErr) throw new Error(`census_contacts self row: ${selfErr.message}`);
    if (!self) return { notReviewed: false, matches: [], fmcsaRegisteredEmail: null };

    // Use pre-normalized columns for searches
    const selfPhoneNorm  = self.phone_norm ?? '';
    const selfEmailNorm  = self.email_norm ?? '';
    const selfStreetNorm = self.street_norm ?? '';
    const selfCityNorm   = self.city_norm ?? '';
    const selfState      = (self.phy_state ?? '').toUpperCase();

    // Build officer corroboration filter for PostgREST .or()
    const corrobParts = [];
    if (selfState)      corrobParts.push(`phy_state.eq.${pgOrVal(selfState)}`);
    if (selfPhoneNorm)  corrobParts.push(`phone_norm.eq.${pgOrVal(selfPhoneNorm)}`);
    if (selfStreetNorm) corrobParts.push(`street_norm.eq.${pgOrVal(selfStreetNorm)}`);
    const corrobFilter = corrobParts.length ? corrobParts.join(',') : null;

    // Build list of searches: { field, displayVal, query() }
    const searches = [];

    if (selfPhoneNorm.length >= 10) {
      searches.push({
        field:      'phone',
        displayVal: fmtPhone(self.phone),
        query:      () => searchByField(supabase, 'phone_norm', selfPhoneNorm, dot),
      });
    }
    if (selfEmailNorm) {
      searches.push({
        field:      'email',
        displayVal: self.email_address,
        query:      () => searchByField(supabase, 'email_norm', selfEmailNorm, dot),
      });
    }
    if (selfStreetNorm && selfCityNorm && selfState) {
      searches.push({
        field:      'address',
        displayVal: `${self.phy_street}, ${self.phy_city}, ${selfState}`,
        query:      () => searchByAddress(supabase, selfStreetNorm, selfCityNorm, selfState, dot),
      });
    }
    if (corrobFilter) {
      for (const fld of ['company_officer_1', 'company_officer_2']) {
        const rawName = self[fld];
        const name = norm(rawName);
        if (name) {
          searches.push({
            field:      'officer',
            displayVal: rawName,
            query:      () => searchByOfficer(supabase, name, corrobFilter, dot),
          });
        }
      }
    }

    // 2. Run all field searches AND snapshot check in parallel.
    const [searchResults, contactChange] = await Promise.all([
      Promise.all(searches.map(s =>
        s.query().then(rows => ({ s, rows }))
      )),
      checkContactSnapshot(dot, self, supabase),
    ]);

    // Build deduped list of unique linked carriers to check (in original search order)
    const matchMap   = new Map();
    const toCheck    = [];

    for (const { s, rows } of searchResults) {
      if (rows.length > SHARED_SERVICE_THRESHOLD) {
        const key = `__shared_${s.field}_${s.displayVal}`;
        if (!matchMap.has(key)) {
          matchMap.set(key, {
            dot:          null,
            name:         `${SHARED_SERVICE_THRESHOLD}+ carriers`,
            status:       null,
            matchField:   s.field,
            matchValue:   s.displayVal,
            sharedService: true,
            isHold:        false,
            badReasons:    [],
          });
        }
        continue;
      }

      for (const row of rows) {
        const linkedDot = row.dot_number;
        if (matchMap.has(linkedDot)) continue;
        matchMap.set(linkedDot, null);
        toCheck.push({ linkedDot, row, s });
      }
    }

    // Check all unique linked carriers + carrier's own enforcement in parallel
    const [selfEnforcement, ...badReasonsAll] = await Promise.all([
      getBadReasons(dot, self, supabase),
      ...toCheck.map(({ linkedDot, row }) => getBadReasons(linkedDot, row, supabase)),
    ]);
    for (let i = 0; i < toCheck.length; i++) {
      const { linkedDot, row, s } = toCheck[i];
      const badReasons = badReasonsAll[i];
      matchMap.set(linkedDot, {
        dot:          linkedDot,
        name:         row.legal_name ?? '',
        status:       statusLabel(row.status_code),
        matchField:   s.field,
        matchValue:   s.displayVal,
        sharedService: false,
        isHold:        isHoldWorthy(row, badReasons, lookbackDays),
        badReasons,
      });
    }

    const matches  = [...matchMap.values()];
    const pulledAt = new Date().toISOString();
    console.log(`[TIMING][CHAM] DOT ${dot}: /chameleon total: ${ms(tTotal)} — ${searches.length} searches, ${matches.length} matches`);
    // Cache only complete successful results — never cache notReviewed or errors
    const fmcsaRegisteredEmail   = self.email_address || null;
    const fmcsaRegisteredPhone   = self.phone || null;
    const fmcsaRegisteredAddress = (self.phy_street && self.phy_city && self.phy_state)
      ? `${self.phy_street}, ${self.phy_city}, ${self.phy_state}` : null;
    supabase.from('chameleon_cache')
      .upsert({ dot_number: dot, pulled_at: pulledAt,
                result: { cacheVersion: CACHE_VERSION, notReviewed: false, matches, selfEnforcement, enforcementTablesLoadedAt, fmcsaRegisteredEmail, fmcsaRegisteredPhone, fmcsaRegisteredAddress, contactChange } },
               { onConflict: 'dot_number' })
      .then(({ error }) => { if (error) console.warn('[CHAMELEON] Cache write failed:', error.message); })
      .catch(e => console.warn('[CHAMELEON] Cache write exception:', e.message));
    return { notReviewed: false, matches, selfEnforcement, pulledAt, enforcementTablesLoadedAt, fmcsaRegisteredEmail, fmcsaRegisteredPhone, fmcsaRegisteredAddress, contactChange };

  } catch (e) {
    console.error('[CHAMELEON] error for DOT', dot, ':', e.message);

    // Fallback: return cached census data for identity check
    const cr = cached?.result;
    if (cr?.fmcsaRegisteredEmail != null || (parseInt(cr?.cacheVersion, 10) || 0) >= 5) {
      console.log(`[CHAMELEON] DOT ${dot}: lookup failed, falling back to cached census from ${cached.pulled_at}`);
      return {
        notReviewed: true,
        censusCachedAt: cached.pulled_at,
        fmcsaRegisteredEmail:   cr.fmcsaRegisteredEmail ?? null,
        fmcsaRegisteredPhone:   cr.fmcsaRegisteredPhone ?? null,
        fmcsaRegisteredAddress: cr.fmcsaRegisteredAddress ?? null,
      };
    }

    return { notReviewed: true };
  }
}

router.get('/:dot', async (req, res) => {
  const dot = req.params.dot.replace(/\D/g, '');
  if (!dot) return res.status(400).json({ error: 'Invalid DOT' });
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const cfg = await fetchSettings(req.auth.tenant);
  const result = await _chameleonCore(dot, req.auth.tenant, supabase, cfg);
  res.json(result);
});

export default router;
