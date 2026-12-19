// ── Shared authority normalization ────────────────────────────────────────────
// Single source of truth for FMCSA authority status codes.
// Used by fmcsa.js, monitor.js, and saferwatch.js.

// Raw FMCSA codes: A=Active, I=Inactive/Revoked, R=Revocation Pending, S=Suspended, N=None

/**
 * Normalize a carrier object's authority fields into a display label.
 * Reads c.allowedToOperate, c.commonAuthorityStatus, c.contractAuthorityStatus.
 */
export function normalizeAuthorityStatus(c) {
  if ((c.allowedToOperate || '').toUpperCase() === 'N') return 'Not Authorized';
  const common   = (c.commonAuthorityStatus   || '').toUpperCase();
  const contract = (c.contractAuthorityStatus || '').toUpperCase();
  if (common === 'R' || contract === 'R') return 'Revocation Pending';
  if (common   === 'A') return 'Active-Common';
  if (contract === 'A') return 'Active-Contract';
  if (common   === 'S' || contract === 'S') return 'Suspended';
  return 'Inactive';
}

/**
 * Contract-only: carrier has no active common authority but does hold
 * contract authority (active or pending revocation — still valid until revoked).
 * Checks raw status codes so it fires regardless of the display label.
 *
 * common A or R = has common authority (R = pending revocation, still active)
 * contract A or R = has contract authority
 */
export function isContractOnly(c) {
  const common   = (c.commonAuthorityStatus   || '').toUpperCase();
  const contract = (c.contractAuthorityStatus || '').toUpperCase();
  const hasCommon   = common === 'A' || common === 'R';
  const hasContract = contract === 'A' || contract === 'R';
  return !hasCommon && hasContract;
}

/**
 * Normalize SaferWatch authority strings into the same display labels.
 * SW uses full words ('Active', 'Inactive', 'None') and a separate revocation flag.
 */
export function normalizeSwAuthority(commonAuth, contractAuth, revocation) {
  if ((revocation || '').toLowerCase() === 'yes') return 'Revocation Pending';
  const c = (commonAuth   || '').toLowerCase().trim();
  const k = (contractAuth || '').toLowerCase().trim();
  if (c === 'active')   return 'Active-Common';
  if (k === 'active')   return 'Active-Contract';
  if ((c === 'inactive' || c === 'none') && (k === 'inactive' || k === 'none' || k === '')) return 'Inactive';
  if ((k === 'inactive' || k === 'none') && (c === 'inactive' || c === 'none' || c === '')) return 'Inactive';
  if (c === '' && k === '') return '';  // unknown — don't overwrite FMCSA value
  return '';
}
