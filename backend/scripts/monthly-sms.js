// Standalone cron entry-point — refreshes SMS BASIC estimates then exits.
// Deployed as a Render cron job so a crash or OOM here never affects the web service.
// Schedule: 0 6 1 * *  (1st of month, 6 AM UTC — after FMCSA's monthly SMS refresh)
//
// Downloads ~674K SMS rows + census data, computes percentiles, upserts to DB.
// Expected runtime: 3–8 minutes. Peak RSS: ~180MB.

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { withLoadTimeout } from '../lib/monitor.js';
import { refreshSmsBasicEstimates } from '../lib/sms_refresh.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

console.log('[MONTHLY] Starting SMS basic estimates refresh…');

// 30-minute timeout — dataset is large (~674K rows + census lookups)
await withLoadTimeout('SMS', () => refreshSmsBasicEstimates(supabase), 30 * 60 * 1000);

console.log('[MONTHLY] SMS refresh complete.');
process.exit(0);
