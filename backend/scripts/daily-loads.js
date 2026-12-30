// Standalone cron entry-point — refreshes all four enforcement tables then exits.
// Deployed as a Render cron job so a crash or OOM here never affects the web service.
// Schedule: 0 4 * * *  (4 AM UTC daily, after Socrata nightly updates)

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import {
  withLoadTimeout,
  refreshInsuranceCancellations,
  refreshOosOrders,
  refreshSaferRevocations,
  refreshMotusSuspensions,
  refreshAuthorityCache,
  runPostRefreshChecks,
  refreshCensusCache,
  refreshCensusContacts,
} from '../lib/monitor.js';
import { logSocrataTokenStatus } from '../lib/socrata.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

logSocrataTokenStatus('[DAILY]');
console.log('[DAILY] Starting enforcement table refresh…');

// Per-step timeout overrides (ms).
// REVOKE: ~87 pages + upserts → 20 min.
// CENSUS-CACHE: single CSV stream of 4.5M rows + batch upserts → 30 min.
// CENSUS-CONTACTS: full census → census_contacts table (diff-only) → 30 min.
const THIRTY_MIN  = 30 * 60 * 1000;
const TWENTY_MIN  = 20 * 60 * 1000;
const TEN_MIN     = 10 * 60 * 1000;

const steps = [
  ['INSUR',        TEN_MIN,    (sig) => refreshInsuranceCancellations(supabase, { signal: sig })],
  ['OOS',          TEN_MIN,    (sig) => refreshOosOrders(supabase, { signal: sig })],
  ['REVOKE',       TWENTY_MIN, (sig) => refreshSaferRevocations(supabase, { signal: sig })],
  ['MOTUS',        TEN_MIN,    (sig) => refreshMotusSuspensions(supabase, { signal: sig })],
  ['AUTH-CACHE',   TEN_MIN,    (sig) => refreshAuthorityCache(supabase, { signal: sig })],
  ['POST-REFRESH', TEN_MIN,    (sig) => runPostRefreshChecks(supabase, { signal: sig })],
  ['CENSUS-CACHE', THIRTY_MIN, (sig) => refreshCensusCache(supabase, { signal: sig })],
  ['CENSUS-CONTACTS', THIRTY_MIN, (sig) => refreshCensusContacts(supabase, { signal: sig })],
];

const failures = [];
for (const [tag, timeoutMs, fn] of steps) {
  const result = await withLoadTimeout(tag, fn, timeoutMs);
  if (!result.ok) failures.push(`${tag}: ${result.error}`);
}

if (failures.length > 0) {
  console.error(`[DAILY] COMPLETED WITH ERRORS:\n  ${failures.join('\n  ')}`);
  process.exit(1);
} else {
  console.log('[DAILY] All loads complete.');
  process.exit(0);
}
