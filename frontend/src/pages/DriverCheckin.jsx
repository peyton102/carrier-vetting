import { useState, useEffect } from 'react';
import { useParams } from 'react-router-dom';

const wrap = {
  minHeight: '100vh', background: '#f1f5f9',
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  padding: 16, fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
};
const card = {
  background: '#fff', borderRadius: 14, border: '1px solid #e2e8f0',
  boxShadow: '0 4px 24px rgba(0,0,0,.08)', padding: '32px 28px',
  width: '100%', maxWidth: 420,
};
const btn = (bg, color = '#fff', disabled = false) => ({
  width: '100%', padding: '12px', border: 'none', borderRadius: 8,
  fontWeight: 700, fontSize: 15, cursor: disabled ? 'not-allowed' : 'pointer',
  background: disabled ? '#e2e8f0' : bg, color: disabled ? '#94a3b8' : color,
  fontFamily: 'inherit', marginTop: 12, opacity: disabled ? 0.7 : 1,
});

export default function DriverCheckin() {
  const { token } = useParams();
  const [info, setInfo]       = useState(null);
  const [error, setError]     = useState('');
  const [step, setStep]       = useState('loading'); // loading | confirm | locating | submitting | done | retry | error
  const [result, setResult]   = useState(null);
  const [locError, setLocError] = useState('');
  const [retryMsg, setRetryMsg] = useState('');

  // Load check-in info on mount
  useEffect(() => {
    if (!token) { setError('Invalid check-in link'); setStep('error'); return; }
    fetch(`/api/checkin/${token}`)
      .then(async r => {
        const d = await r.json();
        if (!r.ok) { setError(d.error || 'Link not valid'); setStep('error'); return; }
        setInfo(d);
        setStep('confirm');
      })
      .catch(() => { setError('Could not connect — check your internet and try again'); setStep('error'); });
  }, [token]);

  function handleConfirm() {
    setStep('locating');
    setLocError('');

    if (!navigator.geolocation) {
      setLocError('Your browser does not support location access. Please use a modern mobile browser.');
      setStep('confirm');
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        submitCheckin(pos.coords.latitude, pos.coords.longitude);
      },
      (err) => {
        const msgs = {
          1: 'Location access was denied. Please allow location access in your browser settings and try again.',
          2: 'Could not determine your location. Please try again in an open area.',
          3: 'Location request timed out. Please try again.',
        };
        setLocError(msgs[err.code] || 'Could not get your location. Please try again.');
        setStep('confirm');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
    );
  }

  async function submitCheckin(lat, lng) {
    setStep('submitting');
    try {
      const res = await fetch(`/api/checkin/${token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lat, lng, confirmedName: info.driverName }),
      });
      const d = await res.json();
      if (!res.ok) { setError(d.error || 'Check-in failed'); setStep('error'); return; }
      if (d.status === 'pending') {
        setRetryMsg(d.message);
        setStep('retry');
        return;
      }
      setResult(d);
      setStep('done');
    } catch {
      setError('Could not connect — check your internet and try again');
      setStep('error');
    }
  }

  // ── Loading ────────────────────────────────────────────────────
  if (step === 'loading') {
    return (
      <div style={wrap}>
        <div style={card}>
          <div style={{ textAlign: 'center' }}>
            <Brand />
            <div style={{ color: '#64748b', fontSize: 14, marginTop: 12 }}>Loading check-in…</div>
          </div>
        </div>
      </div>
    );
  }

  // ── Error ──────────────────────────────────────────────────────
  if (step === 'error') {
    return (
      <div style={wrap}>
        <div style={card}>
          <Brand />
          <div style={{
            background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8,
            padding: 16, marginTop: 16, color: '#991b1b', fontSize: 14,
          }}>
            {error}
          </div>
        </div>
      </div>
    );
  }

  // ── Done ───────────────────────────────────────────────────────
  if (step === 'done') {
    const passed = result?.status === 'passed';
    return (
      <div style={wrap}>
        <div style={card}>
          <Brand />
          <div style={{
            background: passed ? '#f0fdf4' : '#fef2f2',
            border: `1px solid ${passed ? '#bbf7d0' : '#fecaca'}`,
            borderRadius: 8, padding: 16, marginTop: 16, textAlign: 'center',
          }}>
            <div style={{
              fontSize: 40, marginBottom: 8,
            }}>{passed ? '\u2705' : '\u274C'}</div>
            <div style={{
              fontWeight: 700, fontSize: 18,
              color: passed ? '#166534' : '#991b1b', marginBottom: 8,
            }}>
              {passed ? 'Check-In Successful' : 'Check-In Failed'}
            </div>
            <div style={{ fontSize: 14, color: passed ? '#15803d' : '#b91c1c' }}>
              {result?.message}
            </div>
            {result?.distance != null && (
              <div style={{ fontSize: 13, color: '#64748b', marginTop: 8 }}>
                Distance from pickup: {result.distance} miles
              </div>
            )}
          </div>
          <div style={{ fontSize: 12, color: '#94a3b8', textAlign: 'center', marginTop: 16 }}>
            You may close this page.
          </div>
        </div>
      </div>
    );
  }

  // ── Retry (outside geofence or name mismatch) ─────────────────
  if (step === 'retry') {
    return (
      <div style={wrap}>
        <div style={card}>
          <Brand />
          <div style={{
            background: '#fefce8', border: '1px solid #fde68a', borderRadius: 8,
            padding: 16, marginTop: 16, textAlign: 'center',
          }}>
            <div style={{ fontSize: 32, marginBottom: 8 }}>&#x1F4CD;</div>
            <div style={{ fontWeight: 700, fontSize: 16, color: '#854d0e', marginBottom: 8 }}>
              Not at Pickup Yet
            </div>
            <div style={{ fontSize: 14, color: '#92400e' }}>
              {retryMsg}
            </div>
          </div>
          <button
            onClick={() => { setRetryMsg(''); setStep('confirm'); }}
            style={btn('#f97316')}
          >
            Try Again
          </button>
          <div style={{ fontSize: 11, color: '#94a3b8', textAlign: 'center', marginTop: 12 }}>
            Open this link again when you arrive at the pickup location.
          </div>
        </div>
      </div>
    );
  }

  // ── Confirm + locate ───────────────────────────────────────────
  return (
    <div style={wrap}>
      <div style={card}>
        <Brand />
        <div style={{ fontSize: 15, fontWeight: 700, color: '#0f172a', marginTop: 16, marginBottom: 16 }}>
          Driver Check-In
        </div>

        <InfoRow label="Your name" value={info?.driverName} />
        <InfoRow label="Carrier" value={info?.carrierName} />
        <InfoRow label="Load" value={info?.loadRef} />
        {info?.tractorUnit && <InfoRow label="Tractor unit" value={info.tractorUnit} />}
        {info?.trailerNumber && <InfoRow label="Trailer" value={info.trailerNumber} />}

        <div style={{
          background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 8,
          padding: 12, marginTop: 16, fontSize: 13, color: '#1e40af',
        }}>
          {info?.hasPickupAddress
            ? 'When you tap "Check In", your phone will share your location to verify you are at the pickup.'
            : 'When you tap "Check In", your phone will share your location. This will be recorded for the load file.'}
        </div>

        {locError && (
          <div style={{
            background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8,
            padding: 12, marginTop: 12, fontSize: 13, color: '#991b1b',
          }}>
            {locError}
          </div>
        )}

        <button
          onClick={handleConfirm}
          disabled={step === 'locating' || step === 'submitting'}
          style={btn('#f97316', '#fff', step === 'locating' || step === 'submitting')}
        >
          {step === 'locating' ? 'Getting your location…'
            : step === 'submitting' ? 'Submitting…'
            : 'Check In'}
        </button>

        <div style={{ fontSize: 11, color: '#94a3b8', textAlign: 'center', marginTop: 12 }}>
          By tapping Check In, you confirm the information above is correct
          and agree to share your current location.
        </div>
      </div>
    </div>
  );
}

function Brand() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <span style={{
        width: 8, height: 8, borderRadius: '50%', background: '#22c55e',
        boxShadow: '0 0 8px rgba(34,197,94,.5)', display: 'inline-block',
      }} />
      <span style={{ fontWeight: 800, fontSize: 18, color: '#0f172a' }}>Torevez</span>
      <span style={{ fontSize: 13, color: '#64748b', marginLeft: 4 }}>Pickup Verification</span>
    </div>
  );
}

function InfoRow({ label, value }) {
  if (!value) return null;
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #f1f5f9' }}>
      <span style={{ fontSize: 13, color: '#64748b' }}>{label}</span>
      <span style={{ fontSize: 14, fontWeight: 600, color: '#0f172a' }}>{value}</span>
    </div>
  );
}
