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
} from '../lib/monitor.js';
import { logSocrataTokenStatus } from '../lib/socrata.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

logSocrataTokenStatus('[DAILY]');
console.log('[DAILY] Starting enforcement table refresh…');

const steps = [
  ['INSUR',        () => refreshInsuranceCancellations(supabase)],
  ['OOS',          () => refreshOosOrders(supabase)],
  ['REVOKE',       () => refreshSaferRevocations(supabase)],
  ['MOTUS',        () => refreshMotusSuspensions(supabase)],
  ['AUTH-CACHE',   () => refreshAuthorityCache(supabase)],
  ['POST-REFRESH', () => runPostRefreshChecks(supabase)],
  ['CENSUS-CACHE', () => refreshCensusCache(supabase)],
];

const failures = [];
for (const [tag, fn] of steps) {
  const result = await withLoadTimeout(tag, fn);
  if (!result.ok) failures.push(`${tag}: ${result.error}`);
}

if (failures.length > 0) {
  console.error(`[DAILY] COMPLETED WITH ERRORS:\n  ${failures.join('\n  ')}`);
  process.exit(1);
} else {
  console.log('[DAILY] All loads complete.');
  process.exit(0);
}
