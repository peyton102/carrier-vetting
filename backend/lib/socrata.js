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

/**
 * Fetch a Socrata URL with automatic retry on 429 / 5xx / network errors.
 *
 * Options:
 *   timeoutMs  — per-attempt AbortSignal.timeout  (default 30 000)
 *   retries    — max retry count after first attempt (default 3)
 *   tag        — log prefix, e.g. '[SMS]'
 *   label      — human description appended to log lines
 *   fatal      — if true (default), throw after all retries exhausted;
 *                if false, return null
 */
export async function socrataFetch(url, opts = {}) {
  const {
    timeoutMs = 30_000,
    retries   = 3,
    tag       = '',
    label     = '',
    fatal     = true,
  } = opts;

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
        const delay = Math.max(retryAfter * 1000, 2000 * 2 ** attempt);
        if (attempt < retries) {
          console.warn(`${tag} 429 rate-limited${label ? ' ' + label : ''} — retry ${attempt + 1} in ${(delay / 1000).toFixed(1)}s`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        lastErr = new Error(`Socrata 429 after ${retries + 1} attempts${label ? ' ' + label : ''}`);
        break;
      }

      // Retry on 5xx
      if (res.status >= 500) {
        const delay = 2000 * 2 ** attempt;
        if (attempt < retries) {
          console.warn(`${tag} HTTP ${res.status}${label ? ' ' + label : ''} — retry ${attempt + 1} in ${(delay / 1000).toFixed(1)}s`);
          await new Promise(r => setTimeout(r, delay));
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
      const delay = 2000 * 2 ** attempt;
      if (attempt < retries) {
        console.warn(`${tag} ${err.message}${label ? ' ' + label : ''} — retry ${attempt + 1} in ${(delay / 1000).toFixed(1)}s`);
        await new Promise(r => setTimeout(r, delay));
        lastErr = err;
        continue;
      }
      lastErr = err;
    }
  }

  if (fatal) throw lastErr;
  return null;
}
