// Standalone cron entry-point — refreshes SMS BASIC estimates then exits.
// Deployed as a Render cron job so a crash or OOM here never affects the web service.
// Schedule: 0 6 * * *  (daily, 6 AM UTC — after FMCSA's nightly Socrata updates)
//
// Checks Socrata rowsUpdatedAt — skips if dataset unchanged since last run.
// Downloads ~674K SMS rows + census data, computes percentiles, upserts to DB.
// Expected runtime: 3–8 minutes. Peak RSS: ~180MB.
//
// Environment variables:
//   DRY_RUN=true          — read-only: fetch data, compute, report stats, no DB writes
//   FORCE_SMS_RELOAD=true — bypass the rowsUpdatedAt skip check for one run

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { withLoadTimeout } from '../lib/monitor.js';
import { refreshSmsBasicEstimates } from '../lib/sms_refresh.js';

const dryRun = process.env.DRY_RUN === 'true';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

console.log(`[DAILY-SMS] Starting SMS basic estimates refresh${dryRun ? ' (DRY RUN)' : ''}…`);

try {
  // 30-minute timeout — dataset is large (~674K rows + census lookups)
  await withLoadTimeout('SMS', () => refreshSmsBasicEstimates(supabase, { dryRun }), 30 * 60 * 1000);
  console.log('[DAILY-SMS] SMS refresh complete.');
  process.exit(0);
} catch (err) {
  console.error(`[DAILY-SMS] FATAL: ${err.message}`);
  process.exit(1);
}
