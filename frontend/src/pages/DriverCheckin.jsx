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

const PHOTO_TYPES = [
  { key: 'cdl',           label: 'CDL (Driver License)' },
  { key: 'cab_door',      label: 'Cab Door (DOT / MC #)' },
  { key: 'license_plate', label: 'Tractor License Plate' },
  { key: 'trailer',       label: 'Trailer Number' },
];

export default function DriverCheckin() {
  const { token } = useParams();
  const [info, setInfo]       = useState(null);
  const [error, setError]     = useState('');
  // loading | confirm | locating | submitting | photos | done | retry | error
  const [step, setStep]       = useState('loading');
  const [result, setResult]   = useState(null);
  const [locError, setLocError] = useState('');
  const [retryMsg, setRetryMsg] = useState('');
  const [photos, setPhotos]     = useState({});     // { cdl: 'done', cab_door: 'uploading', ... }
  const [photoErr, setPhotoErr] = useState('');

  // Load check-in info on mount
  useEffect(() => {
    if (!token) { setError('Invalid check-in link'); setStep('error'); return; }
    fetch(`/api/checkin/${token}`)
      .then(async r => {
        const d = await r.json();
        if (!r.ok) { setError(d.error || 'Link not valid'); setStep('error'); return; }
        setInfo(d);
        // If location already confirmed, go straight to photos
        if (d.locationConfirmed) {
          const done = {};
          for (const t of (d.uploadedPhotoTypes || [])) done[t] = 'done';
          setPhotos(done);
          setStep('photos');
        } else {
          setStep('confirm');
        }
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

      if (d.status === 'passed') {
        // All photos were already uploaded (edge case)
        setResult(d);
        setStep('done');
        return;
      }
      if (d.status === 'location_confirmed') {
        // Location good — now upload photos
        setStep('photos');
        return;
      }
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

  async function uploadPhoto(photoType, file) {
    setPhotoErr('');
    setPhotos(p => ({ ...p, [photoType]: 'uploading' }));
    try {
      // 1. Get signed upload URL
      const urlRes = await fetch(`/api/checkin/${token}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photoType }),
      });
      const urlData = await urlRes.json();
      if (!urlRes.ok) {
        setPhotoErr(urlData.error || 'Could not get upload URL');
        setPhotos(p => ({ ...p, [photoType]: 'error' }));
        return;
      }

      // 2. Upload directly to Supabase Storage
      const uploadRes = await fetch(urlData.signedUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
        body: file,
      });

      if (!uploadRes.ok) {
        setPhotoErr('Upload failed — please try again');
        setPhotos(p => ({ ...p, [photoType]: 'error' }));
        return;
      }

      setPhotos(p => ({ ...p, [photoType]: 'done' }));

      // 3. Notify backend to check if all photos are in → auto-pass
      const completeRes = await fetch(`/api/checkin/${token}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (completeRes.ok) {
        const d = await completeRes.json();
        if (d.status === 'passed') {
          setResult({ status: 'passed', message: d.message });
          setStep('done');
        }
      }
    } catch {
      setPhotoErr('Upload failed — check your connection and try again');
      setPhotos(p => ({ ...p, [photoType]: 'error' }));
    }
  }

  function handlePhotoCapture(photoType) {
    return (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) {
        setPhotoErr('Photo must be under 10 MB');
        return;
      }
      uploadPhoto(photoType, file);
    };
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
            <div style={{ fontSize: 40, marginBottom: 8 }}>{passed ? '\u2705' : '\u274C'}</div>
            <div style={{
              fontWeight: 700, fontSize: 18,
              color: passed ? '#166534' : '#991b1b', marginBottom: 8,
            }}>
              {passed ? 'Check-In Complete' : 'Check-In Failed'}
            </div>
            <div style={{ fontSize: 14, color: passed ? '#15803d' : '#b91c1c' }}>
              {result?.message}
            </div>
          </div>
          <div style={{ fontSize: 12, color: '#94a3b8', textAlign: 'center', marginTop: 16 }}>
            You may close this page.
          </div>
        </div>
      </div>
    );
  }

  // ── Photos (location confirmed, now uploading) ─────────────────
  if (step === 'photos') {
    return (
      <div style={wrap}>
        <div style={card}>
          <Brand />
          <div style={{
            background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 8,
            padding: 12, marginTop: 16, fontSize: 13, color: '#166534', textAlign: 'center',
          }}>
            Location confirmed — now upload your photos to complete check-in.
          </div>

          <div style={{ marginTop: 16 }}>
            <div style={{ fontWeight: 700, fontSize: 15, color: '#0f172a', marginBottom: 12 }}>
              Upload Photos
            </div>
            <div style={{
              background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 8,
              padding: 10, fontSize: 12, color: '#1e40af', marginBottom: 12,
            }}>
              Take a clear photo of each item. Photos are securely stored and only visible to your dispatcher.
            </div>

            {photoErr && (
              <div style={{
                background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8,
                padding: 10, fontSize: 12, color: '#991b1b', marginBottom: 12,
              }}>
                {photoErr}
              </div>
            )}

            {PHOTO_TYPES.map(pt => (
              <div key={pt.key} style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '10px 0', borderBottom: '1px solid #f1f5f9',
              }}>
                <span style={{ fontSize: 14, color: '#334155', fontWeight: 500 }}>{pt.label}</span>
                {photos[pt.key] === 'done' ? (
                  <span style={{
                    fontSize: 12, fontWeight: 700, color: '#166534',
                    background: '#dcfce7', padding: '3px 10px', borderRadius: 12,
                  }}>Uploaded</span>
                ) : photos[pt.key] === 'uploading' ? (
                  <span style={{ fontSize: 12, color: '#64748b' }}>Uploading...</span>
                ) : (
                  <label style={{
                    fontSize: 12, fontWeight: 700, color: '#f97316', cursor: 'pointer',
                    background: '#fff7ed', padding: '5px 12px', borderRadius: 6,
                    border: '1px solid #fed7aa',
                  }}>
                    {photos[pt.key] === 'error' ? 'Retry' : 'Take Photo'}
                    <input
                      type="file"
                      accept="image/*"
                      capture="environment"
                      style={{ display: 'none' }}
                      onChange={handlePhotoCapture(pt.key)}
                    />
                  </label>
                )}
              </div>
            ))}
          </div>

          <div style={{ fontSize: 11, color: '#94a3b8', textAlign: 'center', marginTop: 16 }}>
            All 4 photos are required to complete check-in.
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
