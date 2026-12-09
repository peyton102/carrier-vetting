// ── Shared Socrata HTTP helpers ──────────────────────────────────────────────
// Provides app-token injection and retry with Retry-After / exponential backoff
// for every Socrata call in the codebase.

export const SOCRATA_BASE = 'https://data.transportation.gov/resource';
export const SOCRATA_META = 'https://data.transportation.gov/api/views';

/**
 * Build standard headers for Socrata requests.
 * Sends X-App-Token when SOCRATA_APP_TOKEN is set in the environment.
 */
export function socrataHeaders() {
  const token = process.env.SOCRATA_APP_TOKEN;
  if (token) return { 'X-App-Token': token };
  return {};
}

// ── Retry profiles ──────────────────────────────────────────────────────────
// 'cron' — patient backoff for nightly batch jobs (5s → 120s, 6 attempts)
// 'live' — fast for web lookups (2s, 1 retry, then give up / "not reviewed")
const PROFILES = {
  cron: { retries: 5, backoff: [5, 15, 30, 60, 120] },
  live: { retries: 1, backoff: [2] },
};

/**
 * Fetch a Socrata URL with automatic retry on 429 / 5xx / network errors.
 *
 * Options:
 *   mode       — 'cron' (patient) or 'live' (fast, default)
 *   timeoutMs  — per-attempt AbortSignal.timeout  (default 30 000)
 *   retries    — override max retry count (default from mode profile)
 *   tag        — log prefix, e.g. '[SMS]'
 *   label      — human description appended to log lines
 *   fatal      — if true (default), throw after all retries exhausted;
 *                if false, return null
 */
export async function socrataFetch(url, opts = {}) {
  const profile = PROFILES[opts.mode] ?? PROFILES.live;
  const {
    timeoutMs = 30_000,
    retries   = profile.retries,
    tag       = '',
    label     = '',
    fatal     = true,
  } = opts;
  const backoff = profile.backoff;

  const headers = socrataHeaders();
  let lastErr;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });

      // Respect Retry-After on 429
      if (res.status === 429) {
        const retryAfter = parseInt(res.headers.get('Retry-After') || '0', 10);
        const scheduleDelay = (backoff[attempt] ?? backoff[backoff.length - 1] ?? 2) * 1000;
        const delay = retryAfter > 0 ? Math.max(retryAfter * 1000, scheduleDelay) : scheduleDelay;
        if (attempt < retries) {
          console.warn(`${tag} 429 rate-limited${label ? ' ' + label : ''} — retry ${attempt + 1}/${retries} in ${(delay / 1000).toFixed(0)}s`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        lastErr = new Error(`Socrata 429 after ${retries + 1} attempts${label ? ' ' + label : ''}`);
        break;
      }

      // Retry on 5xx
      if (res.status >= 500) {
        const scheduleDelay = (backoff[attempt] ?? backoff[backoff.length - 1] ?? 2) * 1000;
        if (attempt < retries) {
          console.warn(`${tag} HTTP ${res.status}${label ? ' ' + label : ''} — retry ${attempt + 1}/${retries} in ${(scheduleDelay / 1000).toFixed(0)}s`);
          await new Promise(r => setTimeout(r, scheduleDelay));
          continue;
        }
        lastErr = new Error(`Socrata HTTP ${res.status} after ${retries + 1} attempts${label ? ' ' + label : ''}`);
        break;
      }

      if (!res.ok) {
        lastErr = new Error(`Socrata HTTP ${res.status}${label ? ' ' + label : ''}`);
        break; // 4xx (non-429) is not retryable
      }

      return res;
    } catch (err) {
      // Network / timeout errors are retryable
      const scheduleDelay = (backoff[attempt] ?? backoff[backoff.length - 1] ?? 2) * 1000;
      if (attempt < retries) {
        console.warn(`${tag} ${err.message}${label ? ' ' + label : ''} — retry ${attempt + 1}/${retries} in ${(scheduleDelay / 1000).toFixed(0)}s`);
        await new Promise(r => setTimeout(r, scheduleDelay));
        lastErr = err;
        continue;
      }
      lastErr = err;
    }
  }

  if (fatal) throw lastErr;
  return null;
}

/**
 * Log once at startup whether X-App-Token is configured.
 * Call this from cron entry points so the operator knows the token is active.
 */
export function logSocrataTokenStatus(tag = '') {
  const hasToken = !!process.env.SOCRATA_APP_TOKEN;
  console.log(`${tag} Socrata X-App-Token: ${hasToken ? 'YES (configured)' : 'NO — requests will be throttled'}`);
}
