import { useState, useEffect, useRef } from 'react';

const card = {
  background: '#fff', borderRadius: 10, border: '1px solid #e2e8f0',
  boxShadow: '0 1px 4px rgba(0,0,0,.04)', padding: '24px 28px', marginBottom: 20,
};
const label = { display: 'block', fontSize: 13, fontWeight: 600, color: '#334155', marginBottom: 4 };
const input = {
  width: '100%', padding: '8px 12px', border: '1.5px solid #cbd5e1', borderRadius: 6,
  fontSize: 14, fontFamily: 'inherit', boxSizing: 'border-box', background: '#f8fafc',
};
const btn = (bg, color = '#fff') => ({
  padding: '9px 20px', border: 'none', borderRadius: 7, fontWeight: 700, fontSize: 14,
  cursor: 'pointer', background: bg, color, fontFamily: 'inherit',
});

function Badge({ type, children }) {
  const colors = {
    green:  { bg: '#dcfce7', text: '#166534' },
    red:    { bg: '#fee2e2', text: '#991b1b' },
    yellow: { bg: '#fef9c3', text: '#854d0e' },
    gray:   { bg: '#f1f5f9', text: '#475569' },
    blue:   { bg: '#dbeafe', text: '#1e40af' },
  };
  const c = colors[type] || colors.gray;
  return <span style={{ display: 'inline-block', padding: '2px 10px', borderRadius: 20, fontSize: 12, fontWeight: 700, background: c.bg, color: c.text }}>{children}</span>;
}

function lineTypeBadge(lt) {
  if (!lt) return null;
  if (lt === 'mobile') return <Badge type="green">Mobile</Badge>;
  if (lt === 'not_checked') return <Badge type="gray">Not checked</Badge>;
  if (['nonFixedVoip', 'voip'].includes(lt)) return <Badge type="red">VoIP — flag</Badge>;
  if (lt === 'fixedVoip') return <Badge type="yellow">Fixed VoIP</Badge>;
  if (lt === 'landline') return <Badge type="yellow">Landline</Badge>;
  if (lt === 'error') return <Badge type="gray">Check failed</Badge>;
  return <Badge type="gray">{lt}</Badge>;
}

function vinBadge(v) {
  if (!v) return null;
  if (v.valid && v.isTruck) return <Badge type="green">Valid — {v.bodyClass}</Badge>;
  if (v.valid && !v.isTruck) return <Badge type="red">Valid but NOT a truck-tractor: {v.bodyClass}</Badge>;
  return <Badge type="red">Invalid VIN{v.error ? `: ${v.error}` : ''}</Badge>;
}

function statusBadge(s) {
  if (s === 'passed') return <Badge type="green">Passed</Badge>;
  if (s === 'failed') return <Badge type="red">Failed</Badge>;
  if (s === 'expired') return <Badge type="gray">Expired</Badge>;
  return <Badge type="yellow">Pending</Badge>;
}

export default function Pickup({ settings }) {
  const [form, setForm] = useState({
    loadRef: '', dotNumber: '', carrierName: '',
    driverName: '', driverCell: '', tractorVin: '',
    tractorUnit: '', trailerNumber: '', pickupAddress: '',
    pickupNumber: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [list, setList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState(null);
  const [attempts, setAttempts] = useState([]);
  const [failing, setFailing] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [redoing, setRedoing] = useState(false);
  const [redoForm, setRedoForm] = useState(null);
  const [addrSuggestions, setAddrSuggestions] = useState([]);
  const [addrError, setAddrError] = useState('');
  const addrTimerRef = useRef(null);
  const addrAbortRef = useRef(null);
  const sessionTokenRef = useRef(null);
  const browserLocRef = useRef(null);

  // Request browser location once for autocomplete bias
  useEffect(() => {
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => { browserLocRef.current = { lat: pos.coords.latitude, lng: pos.coords.longitude }; },
        () => {} // permission denied or unavailable — skip bias
      );
    }
  }, []);

  const tz = settings?.timezone || 'America/New_York';
  const tzShort = { 'America/New_York': 'ET', 'America/Chicago': 'CT', 'America/Denver': 'MT', 'America/Los_Angeles': 'PT' }[tz] || tz?.replace(/^America\//, '').replace(/_/g, ' ') || 'UTC';

  function fmtTime(v) {
    if (!v) return '—';
    try {
      return new Date(v).toLocaleString('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }) + ' ' + tzShort;
    } catch { return new Date(v).toLocaleString(); }
  }
  function fmtDate(v) {
    if (!v) return '—';
    try {
      return new Date(v).toLocaleDateString('en-US', { timeZone: tz, dateStyle: 'medium' });
    } catch { return new Date(v).toLocaleDateString(); }
  }

  function searchAddress(query, setter) {
    if (addrTimerRef.current) clearTimeout(addrTimerRef.current);
    if (addrAbortRef.current) addrAbortRef.current.abort();
    if (!query || query.length < 4) { setAddrSuggestions([]); setAddrError(''); return; }
    // Start a new Google session on first keystroke of a typing session
    if (!sessionTokenRef.current) sessionTokenRef.current = crypto.randomUUID();
    addrTimerRef.current = setTimeout(async () => {
      const ac = new AbortController();
      addrAbortRef.current = ac;
      try {
        const params = new URLSearchParams({ q: query, sessionToken: sessionTokenRef.current });
        const loc = browserLocRef.current;
        if (loc) { params.set('lat', loc.lat); params.set('lng', loc.lng); }
        const res = await fetch(`/api/geocode/autocomplete?${params}`, { signal: ac.signal });
        if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
          setAddrSuggestions(await res.json());
          setAddrError('');
        } else {
          console.error(`[geocode] autocomplete failed: ${res.status} ${res.statusText}`, await res.text().catch(() => ''));
          setAddrError('Address suggestions unavailable');
        }
      } catch (err) {
        if (err.name === 'AbortError') return; // cancelled by newer keystroke
        console.error('[geocode] autocomplete error:', err);
        setAddrError('Address suggestions unavailable');
      }
    }, 350);
  }

  async function pickSuggestion(s, setter) {
    setAddrSuggestions([]);
    setAddrError('');
    // Call Place Details to resolve lat/lng (closes the Google session)
    try {
      const params = new URLSearchParams({ placeId: s.placeId });
      if (sessionTokenRef.current) params.set('sessionToken', sessionTokenRef.current);
      const res = await fetch(`/api/geocode/details?${params}`);
      sessionTokenRef.current = null; // reset — next typing starts a new session
      if (res.ok) {
        const detail = await res.json();
        setter(prev => ({ ...prev, pickupAddress: detail.display_name, pickupLat: detail.lat, pickupLng: detail.lng }));
        return;
      }
    } catch { /* fall through to display_name fallback */ }
    sessionTokenRef.current = null;
    // Fallback: use display_name without coords (Nominatim geocodes on submit)
    setter(prev => ({ ...prev, pickupAddress: s.display_name }));
  }

  const set = (k) => (e) => setForm(f => ({ ...f, [k]: e.target.value }));

  useEffect(() => { loadList(); }, []);

  async function loadList() {
    setLoading(true);
    try {
      const res = await fetch('/api/pickup');
      if (res.ok) setList(await res.json());
    } catch { /* ignore */ }
    setLoading(false);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError(''); setResult(null); setSubmitting(true);
    try {
      const payload = { ...form };
      if (!payload.pickupLat) { delete payload.pickupLat; delete payload.pickupLng; }
      const res = await fetch('/api/pickup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error || 'Failed'); return; }
      setResult(data);
      setForm({ loadRef: '', dotNumber: '', carrierName: '', driverName: '', driverCell: '', tractorVin: '', tractorUnit: '', trailerNumber: '', pickupAddress: '', pickupNumber: '' });
      loadList();
    } catch (err) { setError(err.message); }
    finally { setSubmitting(false); }
  }

  async function viewDetail(id) {
    try {
      const [detailRes, attemptsRes] = await Promise.all([
        fetch(`/api/pickup/${id}`),
        fetch(`/api/pickup/${id}/attempts`),
      ]);
      if (detailRes.ok) setDetail(await detailRes.json());
      if (attemptsRes.ok) setAttempts(await attemptsRes.json());
      else setAttempts([]);
    } catch { /* ignore */ }
  }

  async function markFailed(id) {
    if (!confirm('Mark this verification as FAILED? This cannot be undone.')) return;
    setFailing(true);
    try {
      const res = await fetch(`/api/pickup/${id}/fail`, { method: 'POST' });
      if (res.ok) {
        viewDetail(id);
        loadList();
      }
    } catch { /* ignore */ }
    setFailing(false);
  }

  async function generateRecord(id) {
    setGenerating(true);
    try {
      const res = await fetch(`/api/pickup/${id}/finalize`, { method: 'POST' });
      if (res.ok) {
        viewDetail(id);
        loadList();
      }
    } catch { /* ignore */ }
    setGenerating(false);
  }

  async function downloadRecord(id) {
    try {
      const res = await fetch(`/api/pickup/${id}/record`);
      if (!res.ok) return;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pickup_record_${id}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch { /* ignore */ }
  }

  async function handleRedo(id) {
    if (!redoForm) return;
    setRedoing(true);
    try {
      const payload = { ...redoForm };
      if (!payload.pickupLat) { delete payload.pickupLat; delete payload.pickupLng; }
      const res = await fetch(`/api/pickup/${id}/redo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const data = await res.json();
        setRedoForm(null);
        setDetail(null);
        setAttempts([]);
        loadList();
        viewDetail(data.id);
      }
    } catch { /* ignore */ }
    setRedoing(false);
  }

  function copyText(text) {
    try { navigator.clipboard.writeText(text); } catch { /* fallback */ }
  }

  const checkinLink = (token) => `${window.location.origin}/checkin/${token}`;

  function copyLink(token) { copyText(checkinLink(token)); }

  return (
    <div style={{ maxWidth: 900, margin: '0 auto', padding: 20 }}>
      <h2 style={{ fontSize: 22, fontWeight: 800, marginBottom: 16, color: '#0f172a' }}>Pickup Verification</h2>

      {/* ── New verification form ─────────────────────────────────── */}
      <div style={card}>
        <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 14, color: '#0f172a' }}>New Verification</h3>
        <form onSubmit={handleSubmit}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px 16px' }}>
            <div><label style={label}>Load Ref *</label><input style={input} value={form.loadRef} onChange={set('loadRef')} required /></div>
            <div><label style={label}>DOT Number *</label><input style={input} value={form.dotNumber} onChange={set('dotNumber')} required /></div>
            <div><label style={label}>Carrier Name</label><input style={input} value={form.carrierName} onChange={set('carrierName')} placeholder="Auto-filled from FMCSA" /></div>
            <div style={{ position: 'relative' }}>
              <label style={label}>Pickup Address</label>
              <input style={input} value={form.pickupAddress} onChange={e => { set('pickupAddress')(e); searchAddress(e.target.value, setForm); }} placeholder="Start typing a US address…" autoComplete="off" />
              {addrSuggestions.length > 0 && (
                <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 10, background: '#fff', border: '1px solid #cbd5e1', borderRadius: 6, maxHeight: 180, overflow: 'auto', boxShadow: '0 4px 12px rgba(0,0,0,.1)' }}>
                  {addrSuggestions.map((s, i) => (
                    <div key={i} style={{ padding: '6px 10px', fontSize: 12, cursor: 'pointer', borderBottom: '1px solid #f1f5f9' }}
                      onClick={() => pickSuggestion(s, setForm)}
                      onMouseDown={e => e.preventDefault()}>
                      {s.display_name}
                    </div>
                  ))}
                </div>
              )}
              {addrError && <div style={{ fontSize: 11, color: '#dc2626', marginTop: 2 }}>{addrError}</div>}
            </div>
            <div><label style={label}>Pickup Number</label><input style={input} value={form.pickupNumber} onChange={set('pickupNumber')} placeholder="Hidden until check-in passes" /></div>
          </div>

          <div style={{ borderTop: '1px solid #e2e8f0', margin: '16px 0', paddingTop: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: '#475569', marginBottom: 10 }}>Driver & Equipment</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px 16px' }}>
              <div><label style={label}>Driver Name *</label><input style={input} value={form.driverName} onChange={set('driverName')} required /></div>
              <div><label style={label}>Driver Cell *</label><input style={input} value={form.driverCell} onChange={set('driverCell')} placeholder="(555) 123-4567" required /></div>
              <div style={{ gridColumn: 'span 2' }}><label style={label}>Tractor VIN *</label><input style={input} value={form.tractorVin} onChange={set('tractorVin')} placeholder="17-character VIN" required /></div>
              <div><label style={label}>Tractor Unit #</label><input style={input} value={form.tractorUnit} onChange={set('tractorUnit')} /></div>
              <div><label style={label}>Trailer #</label><input style={input} value={form.trailerNumber} onChange={set('trailerNumber')} /></div>
            </div>
          </div>

          {error && <div style={{ color: '#dc2626', fontSize: 13, marginBottom: 10 }}>{error}</div>}

          <button type="submit" disabled={submitting} style={btn(submitting ? '#e2e8f0' : '#f97316', submitting ? '#94a3b8' : '#fff')}>
            {submitting ? 'Creating…' : 'Create Verification'}
          </button>
        </form>

        {/* ── Inline result ───────────────────────────────────────── */}
        {result && (
          <div style={{ marginTop: 16, padding: 16, background: '#f0fdf4', borderRadius: 8, border: '1px solid #bbf7d0' }}>
            <div style={{ fontWeight: 700, color: '#166534', marginBottom: 8 }}>Verification Created</div>
            <div style={{ fontSize: 13, marginBottom: 6 }}>
              <strong>VIN:</strong> {result.vinDecode?.make} {result.vinDecode?.model} {result.vinDecode?.year}{' '}
              {vinBadge(result.vinDecode)}
            </div>
            <div style={{ fontSize: 13, marginBottom: 6 }}>
              <strong>Phone:</strong> {lineTypeBadge(result.lineType?.lineType)}
              {result.lineType?.carrier && <span style={{ marginLeft: 8, color: '#64748b' }}>({result.lineType.carrier})</span>}
            </div>
            <div style={{ fontSize: 13, marginBottom: 6 }}>
              <strong>Check-in link:</strong>{' '}
              <code style={{ fontSize: 12, background: '#e2e8f0', padding: '2px 6px', borderRadius: 4 }}>
                {checkinLink(result.checkinToken)}
              </code>{' '}
              <button onClick={() => copyLink(result.checkinToken)} style={{ ...btn('#e2e8f0', '#334155'), padding: '3px 10px', fontSize: 12 }}>Copy</button>
            </div>
            <div style={{ fontSize: 12, color: '#64748b' }}>
              Expires: {fmtTime(result.checkinExpiresAt)}
            </div>
          </div>
        )}
      </div>

      {/* ── Detail modal ──────────────────────────────────────────── */}
      {detail && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.3)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999 }} onClick={() => { setDetail(null); setAttempts([]); }}>
          <div style={{ ...card, maxWidth: 600, width: '90%', maxHeight: '80vh', overflow: 'auto' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h3 style={{ fontSize: 16, fontWeight: 700, margin: 0 }}>Verification Detail</h3>
              <button onClick={() => { setDetail(null); setAttempts([]); }} style={{ background: 'none', border: 'none', fontSize: 18, cursor: 'pointer', color: '#64748b' }}>x</button>
            </div>
            <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
              <tbody>
                {[
                  ['Load Ref', detail.load_ref],
                  ['DOT', detail.dot_number],
                  ['Carrier', detail.carrier_name],
                  ['Driver', detail.driver_name],
                  ['Driver Cell', detail.driver_cell],
                  ['Phone Type', null, lineTypeBadge(detail.driver_cell_line_type)],
                  ['Tractor VIN', detail.tractor_vin],
                  ['VIN Status', null, vinBadge(detail.vin_decode)],
                  ['VIN Decode', detail.vin_decode ? `${detail.vin_decode.make || ''} ${detail.vin_decode.model || ''} ${detail.vin_decode.year || ''} — ${detail.vin_decode.bodyClass || ''}` : ''],
                  ['Tractor Unit', detail.tractor_unit],
                  ['Trailer #', detail.trailer_number],
                  ['Pickup Address', detail.pickup_address],
                  ['Pickup #', null, detail.pickup_number
                    ? (detail.checkin_status === 'passed' && (!detail.replacedBy || detail.replacedBy.checkin_status === 'passed')
                      ? <span key="pn"><code style={{ fontSize: 12 }}>{detail.pickup_number}</code> <button onClick={() => copyText(detail.pickup_number)} style={{ ...btn('#e2e8f0', '#334155'), padding: '2px 8px', fontSize: 11 }}>Copy</button></span>
                      : <span key="pn" style={{ color: '#94a3b8' }}>{'*'.repeat(detail.pickup_number.length)} <Badge type="gray">hidden until passed</Badge></span>)
                    : null],
                  ['Check-in Status', null, statusBadge(detail.checkin_status)],
                  ['Check-in Link', null, <span key="cl"><code style={{ fontSize: 11 }}>{checkinLink(detail.checkin_token)}</code> <button onClick={() => copyLink(detail.checkin_token)} style={{ ...btn('#e2e8f0', '#334155'), padding: '2px 8px', fontSize: 11 }}>Copy</button></span>],
                  ...(detail.checkin_completed_at ? [
                    ['Check-in Time', fmtTime(detail.checkin_completed_at)],
                    ['Driver Confirmed', detail.checkin_name_confirmed],
                    ['Distance', detail.checkin_distance_mi != null ? `${detail.checkin_distance_mi} miles` : 'No pickup address'],
                    ['Location', detail.checkin_lat != null ? `${detail.checkin_lat.toFixed(5)}, ${detail.checkin_lng.toFixed(5)}` : '—'],
                  ] : []),
                  ['Expires', fmtTime(detail.checkin_expires_at)],
                  ['Created', fmtTime(detail.created_at)],
                ].map(([lbl, val, el], i) => (
                  <tr key={i} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '6px 8px', fontWeight: 600, color: '#475569', whiteSpace: 'nowrap' }}>{lbl}</td>
                    <td style={{ padding: '6px 8px', color: '#0f172a' }}>{el || val || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            {/* ── Photos ─────────────────────────────────────── */}
            {detail.photos?.length > 0 && (
              <div style={{ marginTop: 16 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: '#475569', marginBottom: 8 }}>Photos</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  {detail.photos.map(p => (
                    <PhotoThumb key={p.id} photo={p} verificationId={detail.id} />
                  ))}
                </div>
              </div>
            )}

            {/* ── Check-in attempts log ─────────────────────── */}
            {attempts.length > 0 && (
              <div style={{ marginTop: 16 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: '#475569', marginBottom: 8 }}>Check-in Attempts</div>
                <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ borderBottom: '2px solid #e2e8f0' }}>
                      {['Time', 'Name', 'Distance', 'Result'].map(h => (
                        <th key={h} style={{ padding: '4px 6px', textAlign: 'left', fontWeight: 700, color: '#475569' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {attempts.map(a => (
                      <tr key={a.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '4px 6px', whiteSpace: 'nowrap', color: '#64748b' }}>{fmtTime(a.attempted_at)}</td>
                        <td style={{ padding: '4px 6px' }}>
                          {a.name_entered}
                          {a.name_mismatch && <Badge type="red">mismatch</Badge>}
                        </td>
                        <td style={{ padding: '4px 6px' }}>{a.distance_mi != null ? `${a.distance_mi} mi` : '—'}</td>
                        <td style={{ padding: '4px 6px' }}>
                          {a.result === 'passed' ? <Badge type="green">Passed</Badge>
                            : a.result === 'name_mismatch' ? <Badge type="red">Name mismatch</Badge>
                            : <Badge type="yellow">Outside geofence</Badge>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* ── Replaced-by link (discovered via server reverse lookup) ── */}
            {detail.replacedBy && (
              <div style={{ marginTop: 12, padding: '8px 12px', background: '#f1f5f9', borderRadius: 6, fontSize: 12, color: '#475569' }}>
                Replaced by: {statusBadge(detail.replacedBy.checkin_status)}{' '}
                <button onClick={() => viewDetail(detail.replacedBy.id)} style={{ ...btn('#e2e8f0', '#1e40af'), padding: '2px 8px', fontSize: 11 }}>View replacement</button>
              </div>
            )}

            {/* ── Mark Failed button (only for pending verifications) ── */}
            {detail.checkin_status === 'pending' && (
              <div style={{ marginTop: 16, borderTop: '1px solid #e2e8f0', paddingTop: 12, display: 'flex', gap: 8 }}>
                <button
                  onClick={() => markFailed(detail.id)}
                  disabled={failing}
                  style={{ ...btn(failing ? '#e2e8f0' : '#dc2626', failing ? '#94a3b8' : '#fff'), padding: '8px 16px', fontSize: 13 }}
                >
                  {failing ? 'Marking…' : 'Mark as Failed'}
                </button>
              </div>
            )}

            {/* ── Redo Check-in (any status, not already replaced) ── */}
            {!detail.replacedBy && (
              <div style={{ marginTop: 12, borderTop: '1px solid #e2e8f0', paddingTop: 12 }}>
                {!redoForm ? (
                  <button
                    onClick={() => setRedoForm({ driverName: detail.driver_name, driverCell: detail.driver_cell, tractorVin: detail.tractor_vin, tractorUnit: detail.tractor_unit || '', trailerNumber: detail.trailer_number || '', pickupAddress: detail.pickup_address || '', pickupNumber: detail.pickup_number || '' })}
                    style={{ ...btn('#475569'), padding: '8px 16px', fontSize: 13 }}
                  >
                    Redo Check-in (substitute driver/truck)
                  </button>
                ) : (
                  <div style={{ background: '#f8fafc', borderRadius: 8, padding: 12, border: '1px solid #e2e8f0' }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: '#475569', marginBottom: 8 }}>Redo Verification</div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px 12px', fontSize: 12 }}>
                      <div style={{ position: 'relative' }}>
                        <label style={label}>Pickup Address</label>
                        <input style={input} value={redoForm.pickupAddress} onChange={e => { setRedoForm(f => ({...f, pickupAddress: e.target.value, pickupLat: undefined, pickupLng: undefined})); searchAddress(e.target.value, setRedoForm); }} autoComplete="off" />
                        {addrSuggestions.length > 0 && (
                          <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 10, background: '#fff', border: '1px solid #cbd5e1', borderRadius: 6, maxHeight: 180, overflow: 'auto', boxShadow: '0 4px 12px rgba(0,0,0,.1)' }}>
                            {addrSuggestions.map((s, i) => (
                              <div key={i} style={{ padding: '6px 10px', fontSize: 12, cursor: 'pointer', borderBottom: '1px solid #f1f5f9' }}
                                onClick={() => pickSuggestion(s, setRedoForm)}
                                onMouseDown={e => e.preventDefault()}>
                                {s.display_name}
                              </div>
                            ))}
                          </div>
                        )}
                        {addrError && <div style={{ fontSize: 11, color: '#dc2626', marginTop: 2 }}>{addrError}</div>}
                      </div>
                      <div><label style={label}>Pickup Number</label><input style={input} value={redoForm.pickupNumber} onChange={e => setRedoForm(f => ({...f, pickupNumber: e.target.value}))} /></div>
                      <div><label style={label}>Driver Name *</label><input style={input} value={redoForm.driverName} onChange={e => setRedoForm(f => ({...f, driverName: e.target.value}))} /></div>
                      <div><label style={label}>Driver Cell *</label><input style={input} value={redoForm.driverCell} onChange={e => setRedoForm(f => ({...f, driverCell: e.target.value}))} /></div>
                      <div style={{ gridColumn: 'span 2' }}><label style={label}>Tractor VIN *</label><input style={input} value={redoForm.tractorVin} onChange={e => setRedoForm(f => ({...f, tractorVin: e.target.value}))} /></div>
                      <div><label style={label}>Tractor Unit</label><input style={input} value={redoForm.tractorUnit} onChange={e => setRedoForm(f => ({...f, tractorUnit: e.target.value}))} /></div>
                      <div><label style={label}>Trailer #</label><input style={input} value={redoForm.trailerNumber} onChange={e => setRedoForm(f => ({...f, trailerNumber: e.target.value}))} /></div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                      <button onClick={() => handleRedo(detail.id)} disabled={redoing} style={{ ...btn(redoing ? '#e2e8f0' : '#f97316', redoing ? '#94a3b8' : '#fff'), padding: '7px 14px', fontSize: 12 }}>
                        {redoing ? 'Creating…' : 'Create New Check-in'}
                      </button>
                      <button onClick={() => { setRedoForm(null); setAddrSuggestions([]); }} style={{ ...btn('#f1f5f9', '#475569'), padding: '7px 14px', fontSize: 12 }}>Cancel</button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* ── Load Record (passed/failed only) ── */}
            {['passed', 'failed'].includes(detail.checkin_status) && (
              <div style={{ marginTop: 16, borderTop: '1px solid #e2e8f0', paddingTop: 12, display: 'flex', gap: 8, alignItems: 'center' }}>
                {detail.record_hash ? (
                  <>
                    <button onClick={() => downloadRecord(detail.id)} style={{ ...btn('#1e3a5f'), padding: '8px 16px', fontSize: 13 }}>
                      Download Record
                    </button>
                    <span style={{ fontSize: 11, color: '#64748b' }}>SHA-256: {detail.record_hash.slice(0, 16)}…</span>
                  </>
                ) : (
                  <button
                    onClick={() => generateRecord(detail.id)}
                    disabled={generating}
                    style={{ ...btn(generating ? '#e2e8f0' : '#f97316', generating ? '#94a3b8' : '#fff'), padding: '8px 16px', fontSize: 13 }}
                  >
                    {generating ? 'Generating…' : 'Generate Load Record'}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── List ──────────────────────────────────────────────────── */}
      <div style={card}>
        <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 14, color: '#0f172a' }}>Recent Verifications</h3>
        {loading ? (
          <div style={{ color: '#64748b', fontSize: 13 }}>Loading…</div>
        ) : list.length === 0 ? (
          <div style={{ color: '#64748b', fontSize: 13 }}>No verifications yet.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #e2e8f0' }}>
                  {['Load Ref', 'Carrier', 'Driver', 'VIN', 'Phone', 'Check-in', 'Created', ''].map(h => (
                    <th key={h} style={{ padding: '6px 8px', textAlign: 'left', fontWeight: 700, color: '#475569', whiteSpace: 'nowrap' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {list.map(r => (
                  <tr key={r.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '6px 8px', fontWeight: 600 }}>{r.load_ref}</td>
                    <td style={{ padding: '6px 8px' }}>{r.carrier_name || r.dot_number}</td>
                    <td style={{ padding: '6px 8px' }}>{r.driver_name}</td>
                    <td style={{ padding: '6px 8px' }}>{r.vin_valid === true ? vinBadge(r.vin_decode) : r.vin_valid === false ? <Badge type="red">Invalid</Badge> : '—'}</td>
                    <td style={{ padding: '6px 8px' }}>{lineTypeBadge(r.driver_cell_line_type)}</td>
                    <td style={{ padding: '6px 8px' }}>{statusBadge(r.checkin_status)}</td>
                    <td style={{ padding: '6px 8px', color: '#64748b', whiteSpace: 'nowrap' }}>{fmtDate(r.created_at)}</td>
                    <td style={{ padding: '6px 8px' }}>
                      <button onClick={() => viewDetail(r.id)} style={{ ...btn('#f1f5f9', '#334155'), padding: '3px 10px', fontSize: 12 }}>View</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

const PHOTO_LABELS = { cdl: 'CDL', cab_door: 'Cab Door', license_plate: 'License Plate', trailer: 'Trailer' };

function PhotoThumb({ photo, verificationId }) {
  const [url, setUrl] = useState(null);
  const [loading, setLoading] = useState(false);

  async function loadUrl() {
    setLoading(true);
    try {
      const res = await fetch(`/api/pickup/${verificationId}/photos/${photo.id}/url`);
      if (res.ok) {
        const data = await res.json();
        setUrl(data.signedUrl);
      }
    } catch { /* ignore */ }
    setLoading(false);
  }

  return (
    <div style={{
      border: '1px solid #e2e8f0', borderRadius: 8, padding: 8,
      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6,
    }}>
      {url ? (
        <a href={url} target="_blank" rel="noopener noreferrer" style={{ display: 'block' }}>
          <img src={url} alt={photo.photo_type} style={{ width: '100%', maxHeight: 160, objectFit: 'cover', borderRadius: 6 }} />
        </a>
      ) : (
        <button
          onClick={loadUrl}
          disabled={loading}
          style={{
            width: '100%', height: 80, border: '1px dashed #cbd5e1', borderRadius: 6,
            background: '#f8fafc', cursor: 'pointer', fontSize: 12, color: '#64748b',
          }}
        >
          {loading ? 'Loading...' : 'View Photo'}
        </button>
      )}
      <span style={{ fontSize: 11, fontWeight: 600, color: '#475569' }}>
        {PHOTO_LABELS[photo.photo_type] || photo.photo_type}
      </span>
    </div>
  );
}
