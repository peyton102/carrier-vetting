// ── POST /api/lookup ──────────────────────────────────────────────────────────
// Combined FMCSA + SaferWatch + insurance + chameleon lookup.
// Saves all raw results + merged auto-filled values to carrier_lookups (insert-only).
// Returns lookupId + all data the browser needs to populate the vetting form.
//
// /run requires the lookupId from this endpoint and uses the server's saved values
// for all auto-filled fields — the browser cannot spoof them.

import express                    from 'express';
import { randomUUID }             from 'crypto';
import { createClient }           from '@supabase/supabase-js';
import { fmcsaDotLookup, fmcsaMcLookup, getWebKey, fetchSocrataGrantDate } from './fmcsa.js';
import { swLookup, resolveSwKeys } from './saferwatch.js';
import { insuranceLookup }        from './insurance.js';
import { chameleonLookup }        from './chameleon.js';
import { mergeResults }           from '../lib/lookup_merge.js';
import { buildSmsOverlay }       from '../lib/sms.js';
import { requireActive }          from '../middleware/requireActive.js';

const router = express.Router();
const LOOKUP_MAX_AGE_MS  = 24 * 60 * 60 * 1000;
const CHAMELEON_CAP_MS   = 12_000;

function getSupabase() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

// ── POST /api/lookup ─────────────────────────────────────────────────────────
router.post('/', requireActive, async (req, res, next) => {
  try {
    const { dot: rawDot, mc: rawMc } = req.body;
    const tenantSlug = req.auth.tenant;

    if (!rawDot && !rawMc) {
      return res.status(400).json({ error: 'dot or mc is required' });
    }

    const webKey = getWebKey();
    if (!webKey) {
      return res.status(503).json({ error: 'FMCSA web key not configured — set FMCSA_WEBKEY in .env' });
    }

    // ── 1. FMCSA lookup (DOT or MC) ──────────────────────────────────────────
    let fmcsa = null;
    let fmcsaCannotVerify = false;
    let resolvedDot = rawDot ? rawDot.replace(/\D/g, '') : null;
    const saferOpts = { supabase: getSupabase() };

    try {
      if (rawMc) {
        const mc = String(rawMc).replace(/^(MC|FF)/i, '').replace(/\D/g, '');
        fmcsa = await fmcsaMcLookup(mc, webKey, saferOpts);
        resolvedDot = String(fmcsa.dotNumber ?? '').replace(/\D/g, '') || resolvedDot;
      } else {
        fmcsa = await fmcsaDotLookup(resolvedDot, webKey, saferOpts);
      }
    } catch (e) {
      if (e.name === 'TimeoutError' || e.name === 'AbortError' ||
          e?.code === 'ECONNRESET' || e?.code === 'ENOTFOUND' || e?.code === 'ECONNREFUSED') {
        fmcsaCannotVerify = true;
        fmcsa = { cannotVerify: true, lastAttemptAt: new Date().toISOString(), error: e.message };
      } else if (e.httpStatus === 404) {
        return res.status(404).json({ error: e.message });
      } else {
        throw e;
      }
    }

    if (!resolvedDot) {
      return res.status(400).json({ error: 'Could not resolve a DOT number from the lookup' });
    }

    // ── 1b. OOS national-average cache ─────────────────────────────────────────
    // These values change monthly; cache them so a SAFER outage doesn't silently
    // disable the OOS yellow-flag check for every lookup.
    if (fmcsa && !fmcsaCannotVerify) {
      const hasAvg = fmcsa.nationalAvgTruckOos && fmcsa.nationalAvgDriverOos;
      if (hasAvg) {
        // Write cache (fire-and-forget)
        getSupabase().from('oos_national_averages_cache').upsert({
          id:         'current',
          truck_avg:  parseFloat(fmcsa.nationalAvgTruckOos),
          driver_avg: parseFloat(fmcsa.nationalAvgDriverOos),
          as_of:      fmcsa.nationalAvgOosAsOf || null,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'id' })
          .then(({ error }) => { if (error) console.warn('[LOOKUP] OOS avg cache write failed:', error.message); })
          .catch(e => console.warn('[LOOKUP] OOS avg cache write exception:', e.message));
      } else if (fmcsa.sourceErrors?.safer) {
        // SAFER failed — try to fill from cache
        try {
          const { data: cached } = await getSupabase()
            .from('oos_national_averages_cache')
            .select('truck_avg, driver_avg, as_of')
            .eq('id', 'current')
            .maybeSingle();
          if (cached) {
            fmcsa.nationalAvgTruckOos  = String(cached.truck_avg);
            fmcsa.nationalAvgDriverOos = String(cached.driver_avg);
            fmcsa.nationalAvgOosAsOf   = cached.as_of || '';
            fmcsa.nationalAvgOosCached = true;
            console.log(`[LOOKUP] OOS national averages filled from cache (as of ${cached.as_of})`);
          }
        } catch (e) {
          console.warn('[LOOKUP] OOS avg cache read failed:', e.message);
        }
      }
    }

    // ── 2. Check SW key availability, then SaferWatch + insurance + chameleon ──
    const swKeys = await resolveSwKeys(tenantSlug);
    const swKeyPath = swKeys.source === 'tenant' ? 'own key'
                    : swKeys.source === 'env'    ? 'env (allowed)'
                    : 'none';
    console.log(`[SW] tenant ${tenantSlug}: ${swKeyPath}`);
    const swNotConnected = swKeys.source === 'none';

    // Chameleon is capped at 12s so a slow query never blocks /run.
    // When the cap fires, read census_contacts directly for contact snapshot,
    // then fall back to chameleon_cache if census_contacts has no row.
    const chameleonCapped = Promise.race([
      chameleonLookup(resolvedDot, tenantSlug),
      new Promise(resolve =>
        setTimeout(async () => {
          try {
            // Try census_contacts first (nightly mirror, always available)
            const { data: cc } = await getSupabase()
              .from('census_contacts')
              .select('phone,email_address,phy_street,phy_city,phy_state')
              .eq('dot_number', resolvedDot)
              .maybeSingle();
            if (cc) {
              const parts = [cc.phy_street, cc.phy_city, cc.phy_state].filter(Boolean);
              resolve({
                notReviewed: true, timedOut: true,
                fmcsaRegisteredEmail:   cc.email_address || null,
                fmcsaRegisteredPhone:   cc.phone || null,
                fmcsaRegisteredAddress: parts.length ? parts.join(', ') : null,
              });
              return;
            }
            // Fall back to chameleon_cache
            const { data: cached } = await getSupabase()
              .from('chameleon_cache')
              .select('pulled_at,result')
              .eq('dot_number', resolvedDot)
              .maybeSingle();
            if (cached?.result?.fmcsaRegisteredEmail != null) {
              resolve({
                notReviewed: true, timedOut: true,
                censusCachedAt: cached.pulled_at,
                fmcsaRegisteredEmail:   cached.result.fmcsaRegisteredEmail,
                fmcsaRegisteredPhone:   cached.result.fmcsaRegisteredPhone ?? null,
                fmcsaRegisteredAddress: cached.result.fmcsaRegisteredAddress ?? null,
              });
              return;
            }
          } catch (e) {
            console.warn(`[LOOKUP] Chameleon cap: fallback read failed: ${e.message}`);
          }
          resolve({ notReviewed: true, timedOut: true });
        }, CHAMELEON_CAP_MS)
      ),
    ]);

    // Skip SW call entirely when tenant has no keys — no network call.
    const swPromise = swNotConnected
      ? Promise.resolve(null)
      : swLookup(resolvedDot, 'dot', tenantSlug);

    const sourceNames = ['SaferWatch', 'Insurance', 'Chameleon'];
    const settled = await Promise.allSettled([
      swPromise,
      insuranceLookup(resolvedDot, getSupabase()),
      chameleonCapped,
    ]);
    const [sw, insurance, chameleon] = settled.map((r, i) => {
      if (r.status === 'fulfilled') return r.value;
      console.error(`[LOOKUP] ${sourceNames[i]} lookup failed for DOT ${resolvedDot}: ${r.reason?.message ?? r.reason}`);
      return null;
    });

    // ── 2b. Socrata authority grant date ────────────────────────────────────
    // Always fetch the FMCSA earliest GRANTED date from Socrata AuthHist.
    // This is the authoritative authority age source for ALL tenants.
    // SW may show a reinstatement date instead of the original grant.
    if (!fmcsaCannotVerify && fmcsa && !fmcsa.authorityGrantDate) {
      const socrata = await fetchSocrataGrantDate(resolvedDot);
      if (socrata.date) {
        fmcsa.authorityGrantDate = socrata.date;
        if (!fmcsa.filledFields?.includes('authorityGrantDate')) {
          fmcsa.filledFields = [...(fmcsa.filledFields ?? []), 'authorityGrantDate'];
        }
        if (fmcsa.sourceErrors?.authorityGrantDate) {
          delete fmcsa.sourceErrors.authorityGrantDate;
        }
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
      if (socrata.reinstatementNote) {
        fmcsa._authorityReinstatementNote = socrata.reinstatementNote;
      }
      if (socrata.reinstatement) {
        fmcsa._authorityReinstatement = socrata.reinstatement;
      }
    }

    // ── 2c. SMS BASIC estimates (from pre-computed sms_basic_estimates table) ──
    let sms = null;
    try {
      const supabaseSms = getSupabase();
      const [metaRes, estRes] = await Promise.all([
        supabaseSms.from('sms_dataset_meta').select('dataset_as_of').eq('id', 'current').maybeSingle(),
        supabaseSms.from('sms_basic_estimates').select('*').eq('dot_number', resolvedDot).maybeSingle(),
      ]);
      const metaAsOf = metaRes.data?.dataset_as_of ?? null;
      if (estRes.data) {
        sms = buildSmsOverlay(estRes.data, metaAsOf);
      }
    } catch (e) {
      console.warn(`[LOOKUP] SMS estimate query failed for DOT ${resolvedDot}: ${e.message}`);
    }

    // ── 3. Merge results (server-side applyLookupResults equivalent) ──────────
    const { autoFilled, fieldSources, serverFields } = mergeResults({
      fmcsa:      fmcsaCannotVerify ? null : fmcsa,
      sw,
      insurance,
      chameleon,
      swNotConnected,
      sms,
    });

    // Track which secondary sources failed entirely (Promise rejected, not just empty data).
    const lookupSourceFailures = [];
    settled.forEach((r, i) => {
      if (r.status === 'rejected') lookupSourceFailures.push(sourceNames[i]);
    });
    if (lookupSourceFailures.length) serverFields.lookupSourceFailures = lookupSourceFailures;

    // ── 4. Save to carrier_lookups ────────────────────────────────────────────
    const lookupId = randomUUID();
    const supabase = getSupabase();
    const { error: insertErr } = await supabase
      .from('carrier_lookups')
      .insert({
        id:                  lookupId,
        tenant_id:           tenantSlug,
        dot_number:          resolvedDot,
        raw_fmcsa:           fmcsa,
        raw_saferwatch:      sw,
        raw_insurance:       insurance,
        raw_chameleon:       chameleon,
        auto_filled:         autoFilled,
        field_sources:       fieldSources,
        server_fields:       serverFields,
        fmcsa_cannot_verify: fmcsaCannotVerify,
      });

    if (insertErr) {
      console.error('[LOOKUP] Failed to save carrier_lookups row:', insertErr.message);
      // Non-fatal only if DB isn't configured (dev without supabase) — otherwise rethrow
      if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) throw insertErr;
    }

    // ── 5. Return combined payload ────────────────────────────────────────────
    // autoFilled is the single authoritative object for form pre-fill.
    // The browser uses it directly — no re-derivation from raw responses.
    // Raw source responses are still included for display-only context.
    res.json({
      lookupId,
      autoFilled,
      fieldSources,
      serverFields,
      fmcsa:              fmcsaCannotVerify ? null : fmcsa,
      fmcsaCannotVerify,
      fmcsaLastAttemptAt: fmcsaCannotVerify ? fmcsa?.lastAttemptAt ?? null : null,
      sw,
      swNotConnected,
      insurance,
      chameleon,
    });

  } catch (e) { next(e); }
});

// ── GET /api/lookup/:id — verify a lookup is still valid ──────────────────────
// Used by /run to validate before accepting a submission. Also available to the
// browser for sanity checks (is my lookupId still fresh?).
router.get('/:id', async (req, res, next) => {
  try {
    const supabase = getSupabase();
    const { data: row, error } = await supabase
      .from('carrier_lookups')
      .select('id, dot_number, created_at, fmcsa_cannot_verify')
      .eq('id', req.params.id)
      .eq('tenant_id', req.auth.tenant)
      .single();

    if (error || !row) return res.status(404).json({ error: 'Lookup not found' });
    const ageMs = Date.now() - new Date(row.created_at).getTime();
    res.json({ id: row.id, dotNumber: row.dot_number, createdAt: row.created_at, fresh: ageMs < LOOKUP_MAX_AGE_MS });
  } catch (e) { next(e); }
});

export { LOOKUP_MAX_AGE_MS };
export default router;
