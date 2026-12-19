// Generate an immutable Pickup Verification Record PDF.
// Embeds all verification data, check-in results, attempts, and photos.

import PDFDocument from 'pdfkit';

const C = {
  blue:   '#1e3a5f',
  green:  '#16a34a',
  yellow: '#b45309',
  red:    '#dc2626',
  gray:   '#6b7280',
  light:  '#f3f4f6',
  border: '#d1d5db',
  black:  '#111827',
};

// Map IANA timezone → short US label
const TZ_LABELS = {
  'America/New_York':    'ET',
  'America/Chicago':     'CT',
  'America/Denver':      'MT',
  'America/Los_Angeles': 'PT',
  'America/Anchorage':   'AKT',
  'Pacific/Honolulu':    'HT',
};

function tzLabel(tz) {
  return TZ_LABELS[tz] || tz?.replace(/^America\//, '').replace(/_/g, ' ') || 'UTC';
}

/**
 * Format a timestamp in the given IANA timezone with zone label.
 * e.g. "Dec 19, 2026, 3:49 PM ET"
 */
export function fmtTs(v, tz) {
  if (!v) return '—';
  const d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  const formatted = d.toLocaleString('en-US', {
    timeZone: tz || 'America/New_York',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  return `${formatted} ${tzLabel(tz)}`;
}

function statusLabel(s) {
  return { passed: 'PASSED', failed: 'FAILED', expired: 'EXPIRED', pending: 'PENDING' }[s] || s;
}

function statusColor(s) {
  return { passed: C.green, failed: C.red, expired: C.gray }[s] || C.yellow;
}

const PHOTO_LABELS = {
  cdl: 'CDL (Driver License)',
  cab_door: 'Cab Door (DOT / MC #)',
  license_plate: 'Tractor License Plate',
  trailer: 'Trailer Number',
};

/**
 * Generate a Pickup Verification Record PDF.
 *
 * @param {object} opts
 * @param {object} opts.verification  — full pickup_verifications row
 * @param {object[]} opts.photos      — pickup_verification_photos rows
 * @param {Buffer[]} opts.photoBuffers — photo image buffers, same order as opts.photos
 * @param {object[]} opts.attempts    — pickup_checkin_attempts rows
 * @param {object|null} opts.vettingSnapshot — { id, verdict, created_at, pdf_sha256 } from vetting_logs
 * @param {string} opts.recordId      — verification UUID
 * @param {Date} opts.generatedAt
 * @param {string} [opts.timezone]    — IANA timezone (default: America/New_York)
 * @returns {Promise<Buffer>}
 */
export function generatePickupRecordPDF(opts) {
  return new Promise((resolve, reject) => {
    const { verification: v, photos, photoBuffers, attempts, vettingSnapshot, recordId, generatedAt, timezone } = opts;
    const tz = timezone || 'America/New_York';

    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 50, bottom: 50, left: 55, right: 55 } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    let y;

    // ── Header ────────────────────────────────────────────────────────
    doc.rect(0, 0, doc.page.width, 80).fill(C.blue);
    doc.font('Helvetica-Bold').fontSize(20).fillColor('#ffffff')
      .text('Pickup Verification Record', 55, 28, { width: W });

    y = 95;

    // Status banner
    const sColor = statusColor(v.checkin_status);
    doc.rect(doc.page.margins.left, y, W, 28).fill(sColor);
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#ffffff')
      .text(statusLabel(v.checkin_status), doc.page.margins.left + 10, y + 7, { width: W - 20 });
    y += 40;

    // ── Section helper ────────────────────────────────────────────────
    function sectionHeader(title) {
      if (y > doc.page.height - 100) { doc.addPage(); y = doc.page.margins.top; }
      doc.rect(doc.page.margins.left, y, W, 22).fill(C.light);
      doc.font('Helvetica-Bold').fontSize(11).fillColor(C.blue)
        .text(title, doc.page.margins.left + 8, y + 5, { width: W - 16 });
      y += 28;
    }

    function dataRow(label, value) {
      if (y > doc.page.height - 40) { doc.addPage(); y = doc.page.margins.top; }
      doc.font('Helvetica-Bold').fontSize(9).fillColor(C.gray)
        .text(label, doc.page.margins.left + 8, y, { width: 180, continued: false });
      doc.font('Helvetica').fontSize(9).fillColor(C.black)
        .text(value ?? '—', doc.page.margins.left + 190, y, { width: W - 198 });
      y += 16;
    }

    // ── Load & Carrier ────────────────────────────────────────────────
    sectionHeader('Load & Carrier Information');
    dataRow('Load Reference', v.load_ref);
    dataRow('DOT Number', v.dot_number);
    dataRow('Carrier Name', v.carrier_name);
    dataRow('Pickup Address', v.pickup_address);
    if (v.pickup_lat != null) dataRow('Pickup Coordinates', `${v.pickup_lat}, ${v.pickup_lng}`);
    // Show pickup number on the record when check-in passed
    if (v.pickup_number && v.checkin_status === 'passed') {
      dataRow('Pickup Number', v.pickup_number);
    }

    // ── Linked Vetting Certificate ──────────────────────────────────
    sectionHeader('Linked Vetting Certificate');
    if (vettingSnapshot) {
      dataRow('Vetting Record ID', vettingSnapshot.id);
      dataRow('Verdict', vettingSnapshot.verdict);
      dataRow('Vetting Date', fmtTs(vettingSnapshot.created_at, tz));
      if (vettingSnapshot.pdf_sha256) {
        dataRow('Certificate SHA-256', vettingSnapshot.pdf_sha256);
      }
    } else {
      dataRow('Status', 'No vetting record linked to this load');
    }

    // ── Driver & Equipment ────────────────────────────────────────────
    sectionHeader('Driver & Equipment');
    dataRow('Driver Name', v.driver_name);
    dataRow('Driver Cell', v.driver_cell);
    dataRow('Phone Line Type', v.driver_cell_line_type);
    dataRow('Tractor VIN', v.tractor_vin);
    if (v.tractor_unit) dataRow('Tractor Unit', v.tractor_unit);
    if (v.trailer_number) dataRow('Trailer Number', v.trailer_number);

    // VIN decode
    if (v.vin_decode) {
      const vd = v.vin_decode;
      dataRow('VIN Valid', v.vin_valid ? 'Yes' : 'No');
      if (vd.make) dataRow('Vehicle Make', vd.make);
      if (vd.model) dataRow('Vehicle Model', vd.model);
      if (vd.year) dataRow('Vehicle Year', String(vd.year));
      if (vd.bodyClass) dataRow('Body Class', vd.bodyClass);
    }

    // ── Check-in Results ──────────────────────────────────────────────
    sectionHeader('Check-in Results');
    dataRow('Status', statusLabel(v.checkin_status));
    dataRow('Location Confirmed', fmtTs(v.location_confirmed_at, tz));
    dataRow('Completed At', fmtTs(v.checkin_completed_at, tz));
    if (v.checkin_name_confirmed) dataRow('Driver Confirmed Name', v.checkin_name_confirmed);
    if (v.checkin_lat != null) dataRow('Driver Location', `${v.checkin_lat}, ${v.checkin_lng}`);
    if (v.checkin_distance_mi != null) dataRow('Distance from Pickup', `${v.checkin_distance_mi} miles`);
    dataRow('Token Expires', fmtTs(v.checkin_expires_at, tz));
    dataRow('Created', fmtTs(v.created_at, tz));

    // ── Check-in Attempts ─────────────────────────────────────────────
    if (attempts && attempts.length > 0) {
      sectionHeader(`Check-in Attempts (${attempts.length})`);
      for (const a of attempts) {
        if (y > doc.page.height - 50) { doc.addPage(); y = doc.page.margins.top; }
        const dist = a.distance_mi != null ? `${a.distance_mi} mi` : 'N/A';
        const line = `${fmtTs(a.attempted_at, tz)} | Name: ${a.name_entered || '—'} | Dist: ${dist} | Result: ${a.result}`;
        const mismatch = a.name_mismatch ? ' [NAME MISMATCH]' : '';
        doc.font('Helvetica').fontSize(8).fillColor(a.result === 'passed' ? C.green : C.red)
          .text(`${line}${mismatch}`, doc.page.margins.left + 8, y, { width: W - 16 });
        y += 14;
      }
    }

    // ── Photos ────────────────────────────────────────────────────────
    if (photos && photos.length > 0) {
      sectionHeader(`Verification Photos (${photos.length})`);
      for (let i = 0; i < photos.length; i++) {
        const p = photos[i];
        const buf = photoBuffers?.[i];
        const photoLabel = PHOTO_LABELS[p.photo_type] || p.photo_type;

        if (y > doc.page.height - 220) { doc.addPage(); y = doc.page.margins.top; }

        doc.font('Helvetica-Bold').fontSize(10).fillColor(C.black)
          .text(photoLabel, doc.page.margins.left + 8, y, { width: W - 16 });
        y += 14;

        doc.font('Helvetica').fontSize(7).fillColor(C.gray)
          .text(`Uploaded: ${fmtTs(p.uploaded_at, tz)}`, doc.page.margins.left + 8, y, { width: W - 16 });
        if (p.original_sha256) {
          y += 10;
          doc.text(`Original SHA-256: ${p.original_sha256}`, doc.page.margins.left + 8, y, { width: W - 16 });
        }
        y += 12;

        if (buf && buf.length > 0) {
          try {
            const imgW = Math.min(W - 16, 300);
            doc.image(buf, doc.page.margins.left + 8, y, { width: imgW });
            y += 180;
          } catch {
            doc.font('Helvetica').fontSize(8).fillColor(C.red)
              .text('[Photo could not be embedded]', doc.page.margins.left + 8, y);
            y += 14;
          }
        } else {
          doc.font('Helvetica').fontSize(8).fillColor(C.gray)
            .text('[Photo not available]', doc.page.margins.left + 8, y);
          y += 14;
        }
        y += 10;
      }
    }

    // ── Footer ────────────────────────────────────────────────────────
    if (y > doc.page.height - 80) { doc.addPage(); y = doc.page.margins.top; }
    y += 10;
    doc.moveTo(doc.page.margins.left, y).lineTo(doc.page.margins.left + W, y).stroke(C.border);
    y += 10;
    doc.font('Helvetica').fontSize(7).fillColor(C.gray)
      .text(`Record ID: ${recordId}`, doc.page.margins.left, y, { width: W });
    y += 10;
    doc.text(`Generated: ${fmtTs(generatedAt, tz)}`, doc.page.margins.left, y, { width: W });
    y += 10;
    doc.text(
      'This document is an immutable record. The SHA-256 hash stored in the database can verify its integrity.',
      doc.page.margins.left, y, { width: W },
    );

    doc.end();
  });
}
