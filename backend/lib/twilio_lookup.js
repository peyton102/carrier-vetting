// Twilio Lookup v2 — line type intelligence.
// Requires TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN in .env.
// If creds are missing, returns { lineType: 'not_checked' } — never blocks.
// Cost: $0.03 per lookup.

const LOOKUP_URL = 'https://lookups.twilio.com/v2/PhoneNumbers';

/**
 * Check the line type of a US phone number.
 * Returns { lineType, carrier, raw } where lineType is one of:
 *   'mobile' | 'landline' | 'fixedVoip' | 'nonFixedVoip' | 'voip' |
 *   'tollFree' | 'pager' | 'unknown' | 'not_checked' | 'error'
 *
 * VoIP/nonFixedVoip are flagged as suspicious (common in spoofing).
 */
export async function checkLineType(phoneNumber) {
  const sid   = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;

  if (!sid || !token) {
    return { lineType: 'not_checked', reason: 'Twilio credentials not configured' };
  }

  // Normalize to E.164
  const digits = String(phoneNumber ?? '').replace(/\D/g, '');
  if (digits.length < 10) {
    return { lineType: 'error', reason: 'Phone number too short' };
  }
  const e164 = digits.length === 10 ? `+1${digits}` : `+${digits}`;

  try {
    const url = `${LOOKUP_URL}/${encodeURIComponent(e164)}?Fields=line_type_intelligence`;
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');

    const res = await fetch(url, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { lineType: 'error', reason: `Twilio HTTP ${res.status}: ${body.slice(0, 200)}` };
    }

    const json = await res.json();
    const lti  = json.line_type_intelligence;
    const type = lti?.type ?? 'unknown';

    // Normalize Twilio's types to our simpler categories
    const normalized = (() => {
      if (type === 'mobile')       return 'mobile';
      if (type === 'landline')     return 'landline';
      if (type === 'fixedVoip')    return 'fixedVoip';
      if (type === 'nonFixedVoip') return 'nonFixedVoip';
      if (type === 'voip')         return 'voip';
      if (type === 'tollFree')     return 'tollFree';
      if (type === 'pager')        return 'pager';
      return 'unknown';
    })();

    return {
      lineType: normalized,
      carrier:  lti?.carrier_name ?? null,
      isFlagged: ['nonFixedVoip', 'voip'].includes(normalized),
      raw:      lti,
    };
  } catch (e) {
    const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
    return {
      lineType: 'error',
      reason:   isTimeout ? 'Twilio request timed out' : `Twilio error: ${e.message}`,
    };
  }
}
