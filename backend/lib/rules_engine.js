// ── Carrier Vetting — Rules Engine ───────────────────────────────────────────
// All thresholds come from per-tenant settings fetched from the DB.
// DEFAULT_SETTINGS use FMCSA's published SMS intervention thresholds for
// property carriers. Tenants may adjust any value from the Settings page.

// Increment when verdict logic changes so stored records can be identified.
export const RULES_VERSION = '5';

/**
 * Default settings — FMCSA SMS percentile intervention thresholds.
 * Applied when a tenant has no saved settings yet.
 *
 * Hardcoded (not in settings):
 *  - Unsatisfactory safety rating → always RED, no override
 *  - Drug/alcohol violation (binary yes/no) → true = always RED, no override
 */
export const DEFAULT_SETTINGS = {
  // ── BASIC thresholds (percentile 1–100) — FMCSA intervention thresholds ───
  // Controlled Substances/Alcohol BASIC removed; replaced by binary drugAlcoholViolation field
  basicUnsafeDrivingThreshold:             65,
  basicUnsafeDrivingAction:                'reject',
  basicCrashIndicatorThreshold:            65,
  basicCrashIndicatorAction:               'reject',
  basicHosThreshold:                       65,
  basicHosAction:                          'hold',
  basicVehicleMaintenanceThreshold:        80,
  basicVehicleMaintenanceAction:           'hold',
  basicDriverFitnessThreshold:             80,
  basicDriverFitnessAction:                'hold',
  basicVehicleDriverObservedThreshold:     65,
  basicVehicleDriverObservedAction:        'hold',
  basicHazmatThreshold:                    80,
  basicHazmatAction:                       'hold',
  // ── Insurance minimums (USD) ──────────────────────────────────────────────
  autoLiabilityMin:  1_000_000,
  cargoMin:            100_000,
  // ── Authority age ─────────────────────────────────────────────────────────
  authorityMinDays:   365,
  authorityAgeAction: 'hold',  // 'hold' | 'block'
  // ── OOS yellow flag: carrier rate >= national_avg * multiplier → HOLD ─────
  oosRateMultiplier: 2,
  // ── OOS reject thresholds (RED, no override) ──────────────────────────────
  // oosMaxTruck: single vehicle OOS ceiling — above this = REJECT (10–35%)
  oosMaxTruck:         20,
  oosHardBlockDriver:   7,
  // ── OOS absolute floor — truck-specific REJECT even below hard block ────────
  // Carriers above this % are rejected regardless of national average.
  // Configurable 10–35%; default 20% matches historical FMCSA floor.
  oosAbsFloorTruck:    20,
  // ── Inspection volume minimum ─────────────────────────────────────────────
  inspectionVolumeMin: 3,
  // ── BIPD cancellation notice threshold (days) ────────────────────────────
  // Carriers with a BMC-35 effective within this many days → HOLD
  bipdCancelDays: 30,
  // ── Chameleon check lookback window (days) ────────────────────────────────
  // A bad event (OOS, revocation) older than this AND no longer active → informational only.
  // Default 1095 = 3 years.
  chameleonLookbackDays: 1095,
  // ── Fleet consistency (MCS-150 mileage vs power units) ───────────────────
  mileagePerUnitMin:  1_000,    // mi/year below this → HOLD
  mileagePerUnitMax:  250_000,  // mi/year above this → HOLD
  driversPerTruckMax: 3,        // drivers/unit above this → informational note
  // ── Insurance churn ──────────────────────────────────────────────────────
  insurerChurnThreshold: 3,   // distinct insurers in 12mo → HOLD
  // ── Safety rating — Conditional action ────────────────────────────────────
  // 'reject' = RED (no override), 'hold' = YELLOW (manager review)
  safetyRatingConditionalAction: 'reject',
  // ── Alert email recipients ────────────────────────────────────────────────
  alertRecipients: '',
  // ── Pickup verification ─────────────────────────────────────────────────
  pickupGeofenceMiles:      5,
  pickupCheckinExpiryHours: 24,
  // ── MCS-150 contact change lookback ─────────────────────────────────────
  mcs150ChangeDays:   60,
  mcs150ChangeAction: 'hold',   // 'hold' | 'note' | 'off'
  // ── Authority reinstatement ───────────────────────────────────────────
  // Involuntary suspension → reinstatement within 90 days.
  // 'hold' = YELLOW (manager override), 'note' = informational only.
  reinstatementAction: 'hold',
  // ── Contract-only authority ────────────────────────────────────────────
  // Carrier has contract authority but no active common authority.
  // 'allow' = treat contract as valid (no flag), 'hold' = YELLOW, 'reject' = RED
  contractOnlyAction: 'allow',
  // ── Broker authority (double-brokering risk) ───────────────────────────
  // Carrier also holds active or pending FMCSA broker authority.
  // 'reject' = RED (no override), 'hold' = YELLOW (manager review)
  brokerAuthorityAction: 'reject',
  timezone: 'America/New_York',
};

// Format an ISO date (YYYY-MM-DD) as MM/DD/YYYY for display in reason strings.
function fmtDate(v) {
  if (!v) return v;
  const s = String(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : s;
}

// Federal auto liability floor — always RED regardless of tenant setting.
const FEDERAL_AUTO_LIABILITY_MIN = 750_000;

// FMCSA complaint portal — referenced in identity-check warnings.
const FMCSA_COMPLAINT_URL = 'https://nccdb.fmcsa.dot.gov';

// Free email provider domains. Contact email on one of these triggers HOLD
// because the dispatcher cannot verify carrier identity by email domain alone.
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com',
  'aol.com', 'icloud.com', 'protonmail.com', 'proton.me', 'me.com',
  'ymail.com', 'msn.com', 'mail.com', 'inbox.com', 'gmx.com', 'gmx.net',
  'zoho.com', 'fastmail.com',
]);

/**
 * Classify an OOS rate into a severity level.
 * RED uses > (strictly above threshold); YELLOW uses >= (at or above).
 * Exported and used by pdf_generator so the cert label and rule always agree.
 *
 * @param {number} val              — OOS rate (e.g. 19.5 for 19.5%)
 * @param {number} natAvg           — live national average OOS rate
 * @param {number} multiplier       — yellow threshold = natAvg × multiplier
 * @param {number} rejectThreshold  — above this → RED, no override
 * @returns {'hard_block'|'yellow'|'clear'|'unknown'}
 */
export function classifyOos(val, natAvg, multiplier, rejectThreshold) {
  if (val == null || isNaN(val)) return 'unknown';
  if (val > rejectThreshold)                    return 'hard_block';
  if (natAvg > 0 && val >= natAvg * multiplier) return 'yellow';
  return 'clear';
}

/**
 * Classify a dispatcher's contact email against the FMCSA registered email.
 * Single source of truth used by both runVettingRules (hold decisions) and
 * pdf_generator (Email Match label), so they can never disagree.
 *
 * Returns null when d.contactEmail is absent/empty.
 * Otherwise returns:
 *   {
 *     match:        boolean    — true = no hold from this check
 *     pdfLabel:     string     — display text for the "Email Match:" row on the cert
 *     rulesMessage: string|null — verbose reason for the yellow/hold log (no URL suffix); null when match
 *     summaryIssue: string|null — one-phrase text for the identity summary; null when match
 *   }
 */
export function classifyEmailMatch(d) {
  if (!d.contactEmail) return null;
  const rawContact    = String(d.contactEmail).replace(/\s/g, '').toLowerCase();
  if (!rawContact) return null;
  const contactDomain = rawContact.split('@').pop() || '';
  const rawFmcsa      = d.fmcsaRegisteredEmail
    ? String(d.fmcsaRegisteredEmail).replace(/\s/g, '').toLowerCase()
    : null;
  const fmcsaDomain   = rawFmcsa ? rawFmcsa.split('@').pop() : null;
  const isFree        = FREE_EMAIL_DOMAINS.has(contactDomain);

  if (rawFmcsa) {
    // Rule 1: exact address match (works even on free providers)
    if (rawContact === rawFmcsa) {
      return { match: true, pdfLabel: 'MATCH \u2014 exact match with FMCSA registered email', rulesMessage: null, summaryIssue: null };
    }
    // Rule 2: same domain — only for company domains; free providers are shared infrastructure
    if (contactDomain === fmcsaDomain && !FREE_EMAIL_DOMAINS.has(fmcsaDomain)) {
      return { match: true, pdfLabel: `MATCH \u2014 same registered domain (${contactDomain})`, rulesMessage: null, summaryIssue: null };
    }
    // Rule 3: free provider, doesn't match registered email
    if (isFree) {
      return {
        match: false,
        pdfLabel:     `FREE PROVIDER (${contactDomain}) \u2014 does not match FMCSA registered email`,
        rulesMessage: `Contact email uses a free provider (${contactDomain}) and does not match the FMCSA registered email \u2014 ` +
                      `carrier identity cannot be verified by email domain. ` +
                      `Confirm identity through FMCSA records or phone.`,
        summaryIssue: `Email: Free provider, no match (${contactDomain})`,
      };
    }
    // Rule 4: different company domain — possible lookalike
    return {
      match: false,
      pdfLabel:     `DOMAIN MISMATCH \u2014 contact: ${contactDomain} vs FMCSA: ${fmcsaDomain}`,
      rulesMessage: `Email domain (${contactDomain}) doesn't match FMCSA record (registered domain: ${fmcsaDomain}) \u2014 ` +
                    `possible lookalike domain; confirm carrier identity before booking.`,
      summaryIssue: `Email: Domain mismatch (${contactDomain} vs ${fmcsaDomain})`,
    };
  }

  if (d.fmcsaEmailNotReviewed) {
    if (isFree) return {
      match: false,
      pdfLabel:     `FREE PROVIDER (${contactDomain}) \u2014 census unreachable, identity unverifiable`,
      rulesMessage: `Contact email uses a free provider (${contactDomain}) \u2014 carrier identity cannot be verified by email domain. ` +
                    `Confirm identity through FMCSA records or phone.`,
      summaryIssue: `Email: Free provider, census unreachable (${contactDomain})`,
    };
    return {
      match: false,
      pdfLabel:     `NOT REVIEWED \u2014 census unreachable, domain (${contactDomain}) unverified`,
      rulesMessage: `Email domain (${contactDomain}) could not be verified against FMCSA records \u2014 census was unreachable. ` +
                    `Confirm carrier identity before booking.`,
      summaryIssue: `Email: Unverified domain, census unreachable (${contactDomain})`,
    };
  }

  // Rule 5: confirmed no FMCSA email on file
  if (isFree) return {
    match: false,
    pdfLabel:     `FREE PROVIDER (${contactDomain}) \u2014 identity unverifiable by domain`,
    rulesMessage: `Contact email uses a free provider (${contactDomain}) \u2014 carrier identity cannot be verified by email domain. ` +
                  `Confirm identity through FMCSA records or phone.`,
    summaryIssue: `Email: Free consumer domain (${contactDomain})`,
  };
  return {
    match: true,
    pdfLabel:     `Company domain (${contactDomain}) \u2014 no FMCSA email to compare`,
    rulesMessage: null,
    summaryIssue: null,
  };
}

/**
 * Run the tri-tier (RED / YELLOW / GREEN) vetting rules.
 *
 * RED    → REJECT, canOverride: false — no one can override
 * YELLOW → HOLD,   canOverride: true  — manager name + reason required
 * GREEN  → APPROVE
 *
 * IMPORTANT: Yellow checks always run even when red findings exist, so that a
 * REJECT cert lists every HOLD-level warning too (phone mismatch, free email, etc.).
 * The result shape is always:
 *   { verdict, tier, reasons, warnings, notes, authorityDays, canOverride }
 * where `warnings` is the yellow findings on a REJECT, empty on HOLD/APPROVE.
 *
 * Field behaviour:
 *  drugAlcoholViolation:
 *    true  → RED REJECT, no override
 *    false → clear
 *    null  → in monitoring context (_monitoringContext=true): informational note only.
 *            in initial vetting: HOLD (required field not answered).
 *            null NEVER counts as a pass.
 *
 *  fmcsaPhone empty (and not monitoring context, and FMCSA was reachable) → HOLD
 *  hasBrokerAuthority: true → HOLD
 *  contactPhone / fmcsaPhone: mismatch → HOLD
 *  contactEmail on free provider → HOLD
 *
 * @param {object} d    — carrier data fields
 * @param {object} cfg  — tenant settings, merged with DEFAULT_SETTINGS by caller
 * @returns {{ verdict, tier, reasons, warnings, notes, authorityDays, canOverride }}
 */
export function runVettingRules(d, cfg = DEFAULT_SETTINGS) {
  const red    = [];
  const yellow = [];
  const notes  = [];

  // ── Source availability notes ─────────────────────────────────────────────
  if (d.swNotConnected && !d.smsIsEstimated) {
    notes.push('BASIC scores, cargo insurance, and drug/alcohol data were not reviewed');
  } else if (d.swNotConnected && d.smsIsEstimated) {
    notes.push('Cargo insurance not reviewed (not in FMCSA public data)');
  }
  const srcErr = d.sourceErrors ?? {};
  if (srcErr.safer) {
    notes.push('SAFER HTML was unavailable during lookup — phone, crash data, national OOS averages, and mileage were not reviewed');
  }
  // Authority grant date missing — handled below in the authority age section.
  // Keep a Data Gaps note when the grant date source had an error.
  if (srcErr.authorityGrantDate) {
    notes.push('Authority grant date could not be retrieved (FMCSA data gap)');
  }
  const srcFails = d.lookupSourceFailures ?? [];
  for (const src of srcFails) {
    notes.push(`${src} was unavailable during lookup — ${src}-sourced fields were not reviewed`);
  }
  // Authority reinstatement — involuntary suspension → HOLD (configurable)
  if (d.authorityReinstatement?.reinstatedDate) {
    const r = d.authorityReinstatement;
    const action = cfg.reinstatementAction || 'hold';
    if (r.involuntary && r.suspendedDate) {
      const daysStr = r.suspensionDays != null ? ` (${r.suspensionDays} day${r.suspensionDays === 1 ? '' : 's'})` : '';
      const msg = `Authority involuntarily suspended ${fmtDate(r.suspendedDate)} (${r.suspensionReason})${daysStr} and reinstated ${fmtDate(r.reinstatedDate)} — verify before booking`;
      if (action === 'hold') yellow.push(msg);
      else notes.push(msg);
    } else if (d.authorityReinstatementNote) {
      // Voluntary or unknown — always informational note
      notes.push(d.authorityReinstatementNote);
    }
  } else if (d.authorityReinstatementNote) {
    notes.push(d.authorityReinstatementNote);
  }
  if (d.authorityDateMismatchNote) {
    notes.push(d.authorityDateMismatchNote);
  }
  if (d.insuranceHistoryNotReviewed) {
    notes.push('Insurance history not reviewed — FMCSA was slow to respond; insurer changes and lapse checks skipped');
  }

  // ── Pre-flight: inspection volume + BASIC data availability ─────────────────
  const inspCount = parseInt(d.inspections24mo, 10);
  const inspKnown = !isNaN(inspCount);
  const _volMinRaw = parseInt(cfg.inspectionVolumeMin, 10);
  const volMin     = isNaN(_volMinRaw) ? 3 : _volMinRaw;
  const lowVolume = inspKnown && inspCount < volMin;

  // "No-Percentile" check: all 7 remaining BASIC fields blank → percentiles unavailable
  const basicValues = [
    d.unsafeDrivingBasic, d.hosBasic, d.crashIndicatorBasic,
    d.vehicleMaintenanceBasic, d.vehicleDriverObservedBasic,
    d.driverFitnessBasic, d.hazmatBasic,
  ];
  const hasBASICData = basicValues.some(v => v != null && v !== '' && !isNaN(parseFloat(v)));

  // Real percentiles from SW/FMCSA are ALWAYS evaluated against tenant thresholds.
  // Low vehicle-inspection volume produces an independent HOLD warning but never
  // suppresses BASIC threshold checks — a reported percentile is a reported percentile.
  const runBASICChecks = hasBASICData;

  // ── Authority age ─────────────────────────────────────────────────────────
  const authorityDays = d.authorityGrantDate
    ? Math.floor((Date.now() - new Date(d.authorityGrantDate).getTime()) / 86_400_000)
    : null;

  const status    = (d.authorityStatus    ?? '').toLowerCase();
  const grade     = (d.carrierAssureGrade ?? '').toUpperCase();

  // Normalize safety rating — handles full words, single-letter codes, and None/Unrated.
  const safetyRatingRaw = (d.safetyRating ?? '').trim();
  const ratingKey       = safetyRatingRaw.toLowerCase().replace(/[/\s]/g, '');
  const normalizedRating = (() => {
    if (['u', 'unsatisfactory'].includes(ratingKey)) return 'unsatisfactory';
    if (['c', 'conditional'].includes(ratingKey))    return 'conditional';
    if (['s', 'satisfactory'].includes(ratingKey))   return 'satisfactory';
    if (['', 'none', 'unrated', 'noneunrated', 'notrated'].includes(ratingKey)) return 'unrated';
    return 'unknown';
  })();
  const isUnrated = normalizedRating === 'unrated' || normalizedRating === 'unknown';

  // ── RED — Immediate REJECT (no override path) ────────────────────────────

  // Operating authority
  if (['inactive', 'suspended', 'revoked', 'not authorized'].includes(status)) {
    red.push(`Operating authority is ${d.authorityStatus} — carrier cannot operate legally`);
  }

  // FMCSA safety rating — Unsatisfactory is a hardcoded REJECT, no override.
  if (normalizedRating === 'unsatisfactory') {
    red.push('FMCSA safety rating is Unsatisfactory — automatic disqualification, no override');
  }
  // Conditional safety rating — tenant-configurable action ('reject' or 'hold').
  if (normalizedRating === 'conditional') {
    if (cfg.safetyRatingConditionalAction === 'hold') {
      yellow.push('FMCSA safety rating is Conditional — manager review required before booking');
    } else {
      red.push('FMCSA safety rating is Conditional — automatic disqualification, no override');
    }
  }
  // Unrecognized value → never a silent pass; note it so the dispatcher/manager sees it.
  if (normalizedRating === 'unknown') {
    notes.push(`Safety rating not reviewed (unrecognized value: "${safetyRatingRaw}")`);
  }

  // Drug/alcohol violation — hardcoded REJECT, no override, no configurable threshold
  if (d.drugAlcoholViolation === true) {
    red.push('Drug/alcohol violation reported in the last 24 months — automatic disqualification, no override');
  }

  // Auto liability — two-tier check
  const autoLiab = parseFloat(d.autoLiability);
  if (!isNaN(autoLiab)) {
    if (autoLiab < FEDERAL_AUTO_LIABILITY_MIN) {
      red.push(`Auto liability $${fmtMoney(autoLiab)} is below the federal minimum of $${fmtMoney(FEDERAL_AUTO_LIABILITY_MIN)} — hard fail`);
    } else if (autoLiab < cfg.autoLiabilityMin) {
      red.push(`Auto liability $${fmtMoney(autoLiab)} is below this broker's $${fmtMoney(cfg.autoLiabilityMin)} minimum — hard fail`);
    } else if (autoLiab < 1_000_000 && cfg.autoLiabilityMin > FEDERAL_AUTO_LIABILITY_MIN) {
      notes.push(`Auto liability $${fmtMoney(autoLiab)} meets the federal minimum ($${fmtMoney(FEDERAL_AUTO_LIABILITY_MIN)}) but is below the industry-standard $1,000,000 — informational only`);
    }
  }

  // Cargo insurance
  const cargo = parseFloat(d.cargoInsurance);
  if (!isNaN(cargo) && cargo < cfg.cargoMin) {
    red.push(`Cargo insurance $${fmtMoney(cargo)} is below this broker's $${fmtMoney(cfg.cargoMin)} minimum`);
  }

  // FMCSA-sourced BIPD already lapsed — cancellation took effect, no replacement on file.
  // If SaferWatch or a newer active filing (BMC-91/91X/82) shows coverage, downgrade to
  // HOLD.  If QCMobile still shows adequate $, that's stale data — keep REJECT but note it.
  if (d.bipdCancelLapsed === true) {
    const effPart    = d.bipdCancelEffectiveDate ? ` ${fmtDate(d.bipdCancelEffectiveDate)}` : '';
    const swExpDays  = daysUntilExpiry(d.autoLiabilityExpiration);
    const swIsActive = swExpDays !== null && swExpDays >= 0;
    const hasActiveFiling = !!d.currentInsurer && !d.insuranceHistoryNotReviewed;
    if (swIsActive) {
      yellow.push(
        `FMCSA shows BI&PD liability cancelled${effPart}, no replacement on file — ` +
        `but SaferWatch shows active coverage (expires ${fmtDate(d.autoLiabilityExpiration)}); ` +
        `sources conflict, manager review required`
      );
    } else if (hasActiveFiling) {
      yellow.push(
        `FMCSA shows BI&PD liability cancelled${effPart}, no replacement on file — ` +
        `but active FMCSA filing (BMC-91/91X/82) shows insurer ${d.currentInsurer}; ` +
        `sources conflict, manager review required`
      );
    } else {
      red.push(`Liability insurance cancelled${effPart}, no replacement on file (FMCSA)`);
      // QCMobile may still show stale $; note it but don't downgrade
      const qcLiabOnFile = parseFloat(d.fmcsaLiabilityOnFile);
      if (!isNaN(qcLiabOnFile) && qcLiabOnFile > 0) {
        notes.push(`FMCSA live record still shows $${fmtMoney(qcLiabOnFile)} on file, likely not yet updated`);
      }
    }
  }

  // FMCSA QCMobile live liability cross-source check
  // bipdIsReq 'Y' = FMCSA says liability is required; 'U' = unknown → "Not reviewed"
  // RED only when ALL available sources agree there's no coverage.
  // If any source disagrees → HOLD "sources conflict". If 'U' → not reviewed.
  {
    const fmcsaOnFile   = d.fmcsaLiabilityOnFile;
    const fmcsaRequired = d.fmcsaLiabilityRequired;
    const fmcsaIsReq    = (d.fmcsaLiabilityIsRequired ?? '').toUpperCase();
    if (fmcsaIsReq !== 'Y' && fmcsaIsReq !== 'N' && fmcsaOnFile == null) {
      notes.push('FMCSA live liability check not run (data unavailable)');
    }
    if (fmcsaIsReq === 'Y' && fmcsaOnFile != null) {
      const liabOnFile = parseFloat(fmcsaOnFile);
      const liabReq    = parseFloat(fmcsaRequired) || 0;
      const nightlyLapsed = d.bipdCancelLapsed === true;
      // Independent sources that can contradict QCMobile
      const swAutoLiab      = parseFloat(d.autoLiability);
      const swHasCoverage   = !isNaN(swAutoLiab) && swAutoLiab >= liabReq;
      const hasActiveFiling = !!d.currentInsurer && !d.insuranceHistoryNotReviewed;
      const anySourceShowsCoverage = swHasCoverage || hasActiveFiling;
      if (!isNaN(liabOnFile) && (liabOnFile === 0 || liabOnFile < liabReq)) {
        if (nightlyLapsed && !anySourceShowsCoverage) {
          // All sources agree — no adequate coverage
          red.push(`FMCSA liability on file $${fmtMoney(liabOnFile)} is below the required $${fmtMoney(liabReq)} — both live and nightly FMCSA data confirm no adequate coverage`);
        } else if (swHasCoverage) {
          // SaferWatch shows adequate coverage — conflict with QCMobile
          yellow.push(`FMCSA live data shows liability on file $${fmtMoney(liabOnFile)} below required $${fmtMoney(liabReq)}, but SaferWatch shows $${fmtMoney(swAutoLiab)} — sources conflict, manager review required`);
        } else if (hasActiveFiling) {
          // Active FMCSA filing shows an insurer — conflict with QCMobile
          yellow.push(`FMCSA live data shows liability on file $${fmtMoney(liabOnFile)} below required $${fmtMoney(liabReq)}, but active FMCSA filing shows insurer ${d.currentInsurer} — sources conflict, manager review required`);
        } else if (!nightlyLapsed) {
          // QCMobile says short, but nightly doesn't confirm lapse — out of sync
          yellow.push(`FMCSA live data shows liability on file $${fmtMoney(liabOnFile)} below required $${fmtMoney(liabReq)} — nightly data does not confirm lapse; sources may be out of sync, manager review required`);
        }
      }
    }
  }

  // Insurance expiry — already expired → hard fail
  const autoExpDays = daysUntilExpiry(d.autoLiabilityExpiration);
  if (autoExpDays !== null && autoExpDays < 0) {
    red.push(`Auto liability insurance expired on ${fmtDate(d.autoLiabilityExpiration)} (${Math.abs(autoExpDays)} day${Math.abs(autoExpDays) === 1 ? '' : 's'} ago) — carrier cannot legally haul`);
  }
  const cargoExpDays = daysUntilExpiry(d.cargoExpiration);
  if (cargoExpDays !== null && cargoExpDays < 0) {
    red.push(`Cargo insurance expired on ${fmtDate(d.cargoExpiration)} (${Math.abs(cargoExpDays)} day${Math.abs(cargoExpDays) === 1 ? '' : 's'} ago)`);
  }

  // Carrier Assure grade F
  if (grade === 'F') {
    red.push('Carrier Assure grade F — automatic disqualification');
  }

  // Active federal OOS order
  if (d.activeFederalOOS) {
    red.push('Carrier has an active federal Out-of-Service order');
  }

  // Self-enforcement: surface carrier's own enforcement records from DB
  if (Array.isArray(d.selfEnforcement)) {
    for (const r of d.selfEnforcement) {
      const datePart = r.date ? ` (${fmtDate(r.date)})` : '';
      if (r.type === 'oos' && r.stillActive) {
        // Already covered by activeFederalOOS above — add detail as note
        notes.push(`OOS order detail: ${r.description}${datePart}`);
      } else if (r.type === 'oos' && !r.stillActive) {
        notes.push(`Prior OOS order (rescinded): ${r.description}${datePart}`);
      } else if (r.type === 'revocation') {
        yellow.push(`FMCSA involuntary revocation: ${r.description}${datePart}`);
      } else if (r.type === 'suspension') {
        yellow.push(`Motus involuntary suspension: ${r.description}${datePart}`);
      } else if (r.type === 'revocation_notice') {
        notes.push(`Revocation notice: ${r.description}`);
      } else if (r.type === 'suspension_notice') {
        const serveDate = r.description.match(/served (\S+)/)?.[1] ?? '';
        const servePart = serveDate ? ` served ${fmtDate(serveDate)}` : '';
        yellow.push(`Authority suspension notice${servePart}, verify before booking`);
      } else if (r.type === 'lapsed_bipd') {
        // Covered by insurance cancellation checks — just note it
        notes.push(`Enforcement DB: ${r.description}${datePart}`);
      }
    }
  }

  // Ghost-carrier pattern — applies to ALL carriers regardless of rated status.
  // Fires only when BOTH vehicle AND driver inspection counts are known and both
  // are 0. A carrier with driver inspections but 0 vehicle inspections is operating
  // (drivers are being inspected) and must not be flagged as a ghost.
  const units       = parseInt(d.powerUnits, 10);
  const drvInspCount = parseInt(d.driverInspections24mo, 10);
  const drvInspKnown = !isNaN(drvInspCount);
  if (!isNaN(units) && units >= 5) {
    if (inspKnown && drvInspKnown && inspCount === 0 && drvInspCount === 0) {
      red.push(`Ghost-carrier pattern: ${units} power units with 0 vehicle and 0 driver inspections in 24 months`);
    } else if (!inspKnown || !drvInspKnown) {
      notes.push(`Ghost-carrier check skipped: inspection data unavailable (${units} power units)`);
    }
  }

  // Unrated carrier with Carrier Assure C/D → hard reject
  if (isUnrated && ['C', 'D'].includes(grade)) {
    red.push(`Unrated carrier with Carrier Assure grade ${grade} — auto-reject`);
  }

  // OOS rate classification — uses classifyOos() so rule and cert label always use the same >= comparison
  const _rawMaxTruck     = parseFloat(cfg.oosMaxTruck);
  const _rawHardBlockDrv = parseFloat(cfg.oosHardBlockDriver);
  const maxTruck        = isNaN(_rawMaxTruck)     ? DEFAULT_SETTINGS.oosMaxTruck : _rawMaxTruck;
  const hardBlockDriver = isNaN(_rawHardBlockDrv) ? 7 : _rawHardBlockDrv;
  const _rawAvgTruck  = parseFloat(d.nationalAvgTruckOos);
  const _rawAvgDriver = parseFloat(d.nationalAvgDriverOos);
  const avgTruck  = isNaN(_rawAvgTruck)  ? null : _rawAvgTruck;
  const avgDriver = isNaN(_rawAvgDriver) ? null : _rawAvgDriver;
  const _rawMult  = parseFloat(cfg.oosRateMultiplier);
  const mult      = isNaN(_rawMult) ? 2 : _rawMult;
  const truckOos  = parseFloat(d.truckOosPct);
  const driverOos = parseFloat(d.driverOosPct);

  const truckOosClass  = classifyOos(truckOos,  avgTruck ?? 0,  mult, maxTruck);
  const driverOosClass = classifyOos(driverOos, avgDriver ?? 0, mult, hardBlockDriver);

  // When national averages are unavailable, the yellow flag (>= natAvg * mult) cannot fire.
  // Hard-block (> rejectThreshold) still works because it doesn't use the average.
  if ((avgTruck === null || avgDriver === null) && !isNaN(truckOos) && !isNaN(driverOos)) {
    notes.push('OOS national-average comparison not run (national average data unavailable)');
  } else if (d.nationalAvgOosCached && avgTruck !== null) {
    const asOf = d.nationalAvgOosAsOf ? ` as of ${d.nationalAvgOosAsOf}` : '';
    notes.push(`OOS national averages used from cache (${avgTruck}% / ${avgDriver}%${asOf}) — SAFER was unavailable during this lookup`);
  }

  if (truckOosClass === 'hard_block') {
    red.push(`Vehicle OOS rate ${truckOos}% exceeds the ${maxTruck}% maximum — automatic disqualification, no override`);
  }
  if (driverOosClass === 'hard_block') {
    red.push(`Driver OOS rate ${driverOos}% exceeds the ${hardBlockDriver}% hard limit — automatic disqualification, no override`);
  }

  // CSA BASIC checks — 7 BASICs (Controlled Substances replaced by binary flag above)
  // When BASICs are SMS estimates (smsIsEstimated), cap action at HOLD (never REJECT).
  // Informational-only BASICs from SMS (e.g. driverFitness) are skipped entirely.
  const smsEstimated       = !!d.smsIsEstimated;
  const smsInfoBasics      = new Set(d.smsInformationalBasics ?? []);
  const capAction = (action, smsKey) => {
    if (!smsEstimated) return action;
    if (smsInfoBasics.has(smsKey)) return 'skip';
    return 'hold';
  };

  if (runBASICChecks) {
    checkBasic(red, yellow, d.unsafeDrivingBasic,         cfg.basicUnsafeDrivingThreshold,         capAction(cfg.basicUnsafeDrivingAction, 'unsafeDriving'),         'Unsafe Driving');
    checkBasic(red, yellow, d.crashIndicatorBasic,        cfg.basicCrashIndicatorThreshold,        cfg.basicCrashIndicatorAction,        'Crash Indicator');
    checkBasic(red, yellow, d.hosBasic,                   cfg.basicHosThreshold,                   capAction(cfg.basicHosAction, 'hos'),                   'Hours of Service');
    checkBasic(red, yellow, d.vehicleMaintenanceBasic,    cfg.basicVehicleMaintenanceThreshold,    capAction(cfg.basicVehicleMaintenanceAction, 'vehicleMaintenance'),    'Vehicle Maintenance');
    checkBasic(red, yellow, d.vehicleDriverObservedBasic, cfg.basicVehicleDriverObservedThreshold, cfg.basicVehicleDriverObservedAction, 'Vehicle Driver-Observed');
    checkBasic(red, yellow, d.driverFitnessBasic,         cfg.basicDriverFitnessThreshold,         capAction(cfg.basicDriverFitnessAction, 'driverFitness'),         'Driver Fitness');
    checkBasic(red, yellow, d.hazmatBasic,                cfg.basicHazmatThreshold,                cfg.basicHazmatAction,                'Hazardous Materials');
  }

  if (smsEstimated) {
    notes.push('BASIC percentiles are estimated from FMCSA SMS public data — maximum action is HOLD (Crash Indicator and HM Compliance not available)');
  }

  // Authority age — 'block' action goes into RED
  if (authorityDays !== null && authorityDays < cfg.authorityMinDays && cfg.authorityAgeAction === 'block') {
    red.push(`Authority age ${authorityDays} days is under this broker's ${cfg.authorityMinDays}-day minimum — hard block`);
  }

  // ── YELLOW — HOLD for manager review (override allowed) ─────────────────
  // NOTE: yellow checks always run even when red findings exist, so a REJECT cert
  // lists every HOLD-level warning too (phone mismatch, free email, etc.).

  // FMCSA unreachable during initial lookup
  if (d.fmcsaCannotVerify === true || d.fmcsaCannotVerify === 'true') {
    const ts = d.fmcsaLastAttemptAt
      ? ` Last attempt: ${new Date(d.fmcsaLastAttemptAt).toLocaleString('en-US', { timeZone: 'America/New_York', timeZoneName: 'short' })}.`
      : '';
    yellow.push(
      `FMCSA was unreachable during initial lookup — carrier status could not be verified from live data.${ts}` +
      ' Manager authorization required to proceed.'
    );
  }

  // Drug/alcohol: null in initial vetting = required field not answered → HOLD.
  // null in monitoring context (_monitoringContext=true) = not re-evaluated → note only.
  // null NEVER counts as a pass.
  if (d.drugAlcoholViolation === null || d.drugAlcoholViolation === undefined) {
    if (d._monitoringContext === true) {
      notes.push('Drug/alcohol violation check: not re-evaluated during monitoring — checked at initial booking only');
    } else {
      yellow.push('Drug/alcohol violation question was not answered — this is a required field; complete it and re-run vetting');
    }
  }

  // No FMCSA phone on record — cannot verify carrier identity.
  // Skip in monitoring context (already flagged at initial vetting if applicable)
  // and when FMCSA was unreachable (phone unavailable through no fault of dispatcher).
  if (
    !d._monitoringContext &&
    !(d.fmcsaCannotVerify === true || d.fmcsaCannotVerify === 'true') &&
    (!d.fmcsaPhone || !String(d.fmcsaPhone).trim())
  ) {
    yellow.push('Cannot verify identity: no phone number found on FMCSA record for this DOT — confirm carrier identity manually before booking');
  }

  // Contract-only authority — no active common authority (checked via raw codes, not label)
  if (d.contractOnlyAuthority && cfg.contractOnlyAction !== 'allow') {
    const msg = 'Carrier has contract authority only, no active common authority.';
    if (cfg.contractOnlyAction === 'reject') {
      red.push(msg);
    } else {
      yellow.push(msg);
    }
  }

  // Carrier also holds broker authority (active or pending)
  if (d.hasBrokerAuthority) {
    const msg = 'Carrier also holds broker authority (double-brokering risk). Carriers with broker authority not accepted.';
    if (cfg.brokerAuthorityAction === 'reject') {
      red.push(msg);
    } else {
      yellow.push(msg);
    }
  }

  // Contact phone mismatch against FMCSA record
  if (d.contactPhone && d.fmcsaPhone) {
    const dispDigits  = String(d.contactPhone).replace(/\D/g, '');
    const fmcsaDigits = String(d.fmcsaPhone).replace(/\D/g, '');
    if (dispDigits && fmcsaDigits && dispDigits !== fmcsaDigits) {
      yellow.push(
        `Contact phone ${d.contactPhone} does not match FMCSA record (${d.fmcsaPhone}) — ` +
        `verify carrier identity before booking. ` +
        `Report suspicious activity: ${FMCSA_COMPLAINT_URL}`
      );
    }
  }

  // Contact email — uses classifyEmailMatch() so rules engine and PDF can never disagree.
  {
    const em = classifyEmailMatch(d);
    if (em && !em.match) {
      yellow.push(em.rulesMessage + ` Report suspicious activity: ${FMCSA_COMPLAINT_URL}`);
    }
  }

  // FMCSA contact info change (configurable lookback + action)
  // firstSeen is informational only — cert note, no HOLD
  {
    const changeDays   = parseInt(cfg.mcs150ChangeDays, 10)   || 60;
    const changeAction = cfg.mcs150ChangeAction               || 'hold';
    if (changeAction !== 'off' && d.fmcsaContactChange?.recentChanges?.length > 0) {
      const { recentChanges, mcs150Recent, mcs150Date } = d.fmcsaContactChange;
      const cutoff = new Date(Date.now() - changeDays * 24 * 60 * 60 * 1000);
      const recent = recentChanges.filter(c => new Date(c.detected_at) >= cutoff);
      if (recent.length > 0) {
        const changeLines = recent.map(c => {
          const when = new Date(c.detected_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
          return `${c.field_label} changed ${when}: "${c.old_value ?? ''}" -> "${c.new_value ?? ''}"`;
        });
        let msg = `FMCSA contact info changed in the last ${changeDays} days: ${changeLines.join('; ')} — confirm carrier identity before booking`;
        if (mcs150Recent && mcs150Date) msg += `; MCS-150 also updated ${mcs150Date}`;
        msg += `. Report suspicious activity: ${FMCSA_COMPLAINT_URL}`;
        if (changeAction === 'hold') yellow.push(msg);
        else notes.push(msg);
      }
    }
  }

  // Inspection volume safeguard
  if (lowVolume) {
    yellow.push(
      `Only ${inspCount} vehicle inspection${inspCount === 1 ? '' : 's'} in 24 months ` +
      `(minimum ${volMin} required for reliable percentile evaluation) — ` +
      `route to supervisor for manual review`
    );
  }

  // Missing inspection count
  if (!inspKnown) {
    yellow.push('Inspection count not provided — cannot evaluate BASIC percentiles; route to manual review');
  }

  // Sufficient inspections but no BASIC scores.
  // Skip when SMS estimates are present — null BASICs mean FMCSA didn't rank the
  // carrier (insufficient data for that BASIC), not a data failure on our side.
  if (inspKnown && !lowVolume && !hasBASICData && !d.smsIsEstimated) {
    yellow.push('Inspection volume sufficient but no BASIC percentile scores entered — route to manual review');
  }

  // Authority age — 'hold' action
  if (authorityDays !== null && authorityDays < cfg.authorityMinDays && cfg.authorityAgeAction !== 'block') {
    yellow.push(`Authority age ${authorityDays} days is under this broker's ${cfg.authorityMinDays}-day minimum — manager override required`);
  }

  // Authority age — no grant date at all (no GRANTED row and no earliest-event fallback).
  // Missing data is never an auto-REJECT; cap at HOLD regardless of tenant action.
  // "FMCSA did not respond" only for actual fetch errors (timeout, HTTP failure).
  // The merge sets a generic placeholder ('No authority grant date available from FMCSA')
  // when no source explicitly errored — that means the data was checked, just not available.
  if (authorityDays === null && cfg.authorityMinDays > 0 && !d.authorityGrantDate) {
    const authErr = srcErr.authorityGrantDate;
    const isFetchError = authErr && authErr !== 'No authority grant date available from FMCSA';
    if (isFetchError) {
      yellow.push('Authority age could not be verified: FMCSA did not respond. Re-run vetting or confirm authority age before booking.');
    } else {
      yellow.push('Authority age could not be verified: no grant date in FMCSA records. Confirm authority age before booking.');
    }
  }

  // Carrier Assure C/D — rated carriers only (unrated C/D is RED above)
  if (!isUnrated && ['C', 'D'].includes(grade)) {
    yellow.push(`Carrier Assure grade ${grade} — manager review required`);
  }

  // Revocation pending
  if (status === 'revocation pending') {
    yellow.push('Authority revocation is pending — carrier is at immediate risk of losing operating authority; confirm status before booking');
  }

  // Insurance expiry — within 30 days → HOLD
  if (autoExpDays !== null && autoExpDays >= 0 && autoExpDays <= 30) {
    yellow.push(`Auto liability insurance expires in ${autoExpDays} day${autoExpDays === 1 ? '' : 's'} (${fmtDate(d.autoLiabilityExpiration)}) — confirm renewal before booking`);
  }
  if (cargoExpDays !== null && cargoExpDays >= 0 && cargoExpDays <= 30) {
    yellow.push(`Cargo insurance expires in ${cargoExpDays} day${cargoExpDays === 1 ? '' : 's'} (${fmtDate(d.cargoExpiration)}) — confirm renewal before booking`);
  }

  // Pending insurance cancellation (legacy SW-based field — kept for existing certs)
  if (d.pendingInsuranceCancellation && d.bipdCancelPending == null) {
    yellow.push('Pending insurance cancellation notice on file');
  }

  // FMCSA-sourced BIPD cancellation (BMC-35) — within threshold → HOLD
  if (d.bipdCancelPending === true) {
    const daysOut   = d.bipdCancelDaysUntil;
    const threshold = parseInt(cfg.bipdCancelDays, 10) || 30;
    if (daysOut !== null && daysOut !== undefined && daysOut <= threshold) {
      const effPart = d.bipdCancelEffectiveDate ? ` effective ${fmtDate(d.bipdCancelEffectiveDate)}` : '';
      yellow.push(
        `BI&PD cancellation notice on file (FMCSA BMC-35)${effPart} — ` +
        `${daysOut} day${daysOut === 1 ? '' : 's'} until cancellation, within this broker's ${threshold}-day threshold`
      );
    }
    // Far out (> threshold): the cert row is informational only — no rule violation
  }

  // Insurance churn — too many distinct insurers in 12 months
  {
    const churnCount = parseInt(d.insurerChanges12mo, 10);
    const churnThreshold = parseInt(cfg.insurerChurnThreshold, 10) || 3;
    if (!isNaN(churnCount) && churnCount >= churnThreshold) {
      yellow.push(
        `Insurance churn: ${churnCount} distinct insurer${churnCount === 1 ? '' : 's'} in the last 12 months ` +
        `(threshold: ${churnThreshold}) — frequent insurer changes may indicate instability, manager review required`
      );
    }
    if (d.insuranceHistoryIncomplete) {
      notes.push('Insurance history incomplete (FMCSA history data unavailable) — churn count may be low');
    }
  }

  // Policy started recently — informational only
  if (d.currentPolicyStartDate) {
    const policyDaysAgo = -daysUntilExpiry(d.currentPolicyStartDate);
    if (policyDaysAgo >= 0 && policyDaysAgo <= 30) {
      notes.push(`Current insurance policy started ${policyDaysAgo} day${policyDaysAgo === 1 ? '' : 's'} ago (${fmtDate(d.currentPolicyStartDate)}) — recently issued`);
    }
  }

  // FMCSA identity linkage (chameleon check) — one HOLD per linked carrier with bad history
  if (Array.isArray(d.fmcsaChameleonMatches)) {
    for (const m of d.fmcsaChameleonMatches) {
      if (!m.isHold) continue;
      const reasons = (m.badReasons ?? []).map(r => {
        const datePart = r.date ? ` (${r.date})` : '';
        return r.description + datePart;
      }).join('; ');
      yellow.push(
        `Identity linkage: DOT ${m.dot} (${m.name}) shares ${m.matchField} — ${reasons}`
      );
    }
  }

  // Fleet consistency (MCS-150 mileage vs power units)
  {
    const units    = parseInt(d.powerUnits, 10);
    const drivers  = d.totalDrivers     != null && d.totalDrivers     !== '' ? parseInt(d.totalDrivers, 10)     : NaN;
    const mileage  = d.mcs150Mileage    != null && d.mcs150Mileage    !== '' ? parseInt(d.mcs150Mileage, 10)    : NaN;
    const milYear  = d.mcs150MileageYear != null && d.mcs150MileageYear !== '' ? parseInt(d.mcs150MileageYear, 10) : NaN;
    const authYear = d.authorityGrantDate ? parseInt(d.authorityGrantDate.slice(0, 4), 10) : NaN;
    const milMin   = parseInt(cfg.mileagePerUnitMin,  10) || 1_000;
    const milMax   = parseInt(cfg.mileagePerUnitMax,  10) || 250_000;
    const drvMax   = parseInt(cfg.driversPerTruckMax, 10) || 3;

    if (units > 0) {
      if (isNaN(mileage)) {
        notes.push('Mileage not evaluated: not reported on MCS-150');
      } else if (isNaN(milYear)) {
        notes.push('Mileage not evaluated: mileage year not reported');
      } else if (!isNaN(authYear) && milYear <= authYear) {
        notes.push(`Mileage not evaluated: mileage year (${milYear}) is same as or before authority grant year (${authYear})`);
      } else {
        const mpu = mileage / units;
        if (mpu < milMin || mpu > milMax) {
          yellow.push(
            `Reported mileage doesn't match fleet size: ` +
            `${mileage.toLocaleString()} mi / ${units} unit${units === 1 ? '' : 's'} = ` +
            `${Math.round(mpu).toLocaleString()} mi/unit ` +
            `(expected ${milMin.toLocaleString()}–${milMax.toLocaleString()}) — route to supervisor for review`
          );
        }
      }
    }

    if (units > 0 && !isNaN(drivers)) {
      if (drivers === 0) {
        notes.push(`Fleet: ${units} power unit${units === 1 ? '' : 's'}, 0 drivers reported — verify fleet data`);
      } else if (drivers > units * drvMax) {
        notes.push(`Fleet: ${drivers} driver${drivers === 1 ? '' : 's'} for ${units} power unit${units === 1 ? '' : 's'} (${(drivers / units).toFixed(1)}× ratio) — informational`);
      }
    }

    if (!isNaN(milYear) && new Date().getFullYear() - milYear > 2) {
      notes.push(`Fleet data last updated ${milYear} — MCS-150 mileage may be stale`);
    }
  }

  // OOS yellow-flag — classifyOos() result from above; already handles all range guards
  if (truckOosClass === 'yellow') {
    yellow.push(`Truck OOS ${truckOos}% >= ${mult}x national average (${(avgTruck * mult).toFixed(1)}%) — manager review required`);
  }
  if (driverOosClass === 'yellow') {
    yellow.push(`Driver OOS ${driverOos}% >= ${mult}x national average (${(avgDriver * mult).toFixed(1)}%) — manager review required`);
  }

  // ── Determine verdict ────────────────────────────────────────────────────
  if (red.length > 0) {
    // Return yellow findings as `warnings` so the cert and app can show all findings
    // even though the carrier is rejected. Do not block delivery.
    return { verdict: 'REJECT', tier: 'RED', reasons: red, warnings: yellow, notes, authorityDays, canOverride: false };
  }

  if (yellow.length > 0) {
    return { verdict: 'HOLD', tier: 'YELLOW', reasons: yellow, warnings: [], notes, authorityDays, canOverride: true };
  }

  // ── GREEN — APPROVE ──────────────────────────────────────────────────────
  return {
    verdict: 'APPROVE',
    tier: 'GREEN',
    reasons: ['All vetting criteria met — carrier approved for booking'],
    warnings: [],
    notes,
    authorityDays,
    canOverride: false,
  };
}

function checkBasic(red, yellow, rawVal, threshold, action, label) {
  if (action === 'skip') return;
  const val = parseFloat(rawVal);
  if (isNaN(val) || val < threshold) return;
  const msg = `${label} BASIC ${val}% at or above this broker's ${threshold}% threshold`;
  if (action === 'reject') red.push(msg + ' — automatic disqualification, no override');
  else yellow.push(msg);
}

function fmtMoney(n) {
  return Number(n).toLocaleString('en-US');
}

function daysUntilExpiry(dateStr) {
  if (!dateStr) return null;
  const exp = new Date(dateStr);
  if (isNaN(exp.getTime())) return null;
  const now = new Date();
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.floor((exp.getTime() - todayMs) / 86_400_000);
}
