// Standalone cron entry-point — refreshes SMS BASIC estimates then exits.
// Deployed as a Render cron job so a crash or OOM here never affects the web service.
// Schedule: 0 6 * * *  (daily, 6 AM UTC — after FMCSA's nightly Socrata updates)
//
// Checks Socrata rowsUpdatedAt — skips if dataset unchanged since last run.
// Downloads ~674K SMS rows, reuses stored census segments, upserts to DB.
// Expected runtime: 2–5 minutes. Peak RSS: ~180MB.
//
// Environment variables:
//   DRY_RUN=true            — read-only: fetch data, compute, report stats, no DB writes
//   FORCE_SMS_RELOAD=true   — bypass the rowsUpdatedAt skip check for one run
//   FORCE_CENSUS_RELOAD=true — re-download full census instead of reusing stored segments

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { withLoadTimeout } from '../lib/monitor.js';
import { refreshSmsBasicEstimates } from '../lib/sms_refresh.js';
import { logSocrataTokenStatus } from '../lib/socrata.js';

const dryRun = process.env.DRY_RUN === 'true';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

logSocrataTokenStatus('[DAILY-SMS]');
console.log(`[DAILY-SMS] Starting SMS basic estimates refresh${dryRun ? ' (DRY RUN)' : ''}…`);

// 30-minute timeout — dataset is large (~674K rows + census lookups)
const result = await withLoadTimeout('SMS', () => refreshSmsBasicEstimates(supabase, { dryRun }), 30 * 60 * 1000);
if (!result.ok) {
  console.error(`[DAILY-SMS] COMPLETED WITH ERRORS: ${result.error}`);
  process.exit(1);
} else {
  console.log('[DAILY-SMS] SMS refresh complete.');
  process.exit(0);
}
