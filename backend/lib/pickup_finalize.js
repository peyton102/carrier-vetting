// Shared logic for generating the immutable pickup record PDF.
// Called from both the manual finalize route and auto-pass in checkin.js.

import { createHash } from 'crypto';
import { generatePickupRecordPDF } from './pickup_record_pdf.js';
import { fetchSettings } from './settings.js';

const PHOTO_BUCKET  = 'pickup-verification-photos';
const RECORD_BUCKET = 'pickup-verification-photos';

/**
 * Generate and store the immutable pickup record PDF.
 * Returns { recordHash, recordPdfPath } on success, null if already finalized.
 * Throws on unexpected errors.
 */
export async function finalizeRecord(supabase, pv) {
  if (pv.record_hash) return null; // already finalized

  // Load photos, attempts, vetting log, and settings in parallel
  const vettingLogQuery = pv.vetting_log_id
    ? supabase.from('vetting_logs').select('id, verdict, created_at, pdf_sha256')
        .eq('id', pv.vetting_log_id).single()
    : Promise.resolve({ data: null });

  const [photosResult, attemptsResult, vettingResult, settings] = await Promise.all([
    supabase
      .from('pickup_verification_photos')
      .select('id, photo_type, storage_path, uploaded_at, original_sha256')
      .eq('verification_id', pv.id)
      .order('uploaded_at', { ascending: true }),
    supabase
      .from('pickup_checkin_attempts')
      .select('*')
      .eq('verification_id', pv.id)
      .order('attempted_at', { ascending: true }),
    vettingLogQuery,
    fetchSettings(pv.tenant_slug),
  ]);

  const photos = photosResult.data ?? [];
  const attempts = attemptsResult.data ?? [];
  const vettingSnapshot = vettingResult.data ?? null;

  // Download photo buffers
  const photoBuffers = await Promise.all(
    photos.map(async (p) => {
      try {
        const { data: blob, error: dlErr } = await supabase.storage
          .from(PHOTO_BUCKET)
          .download(p.storage_path);
        if (dlErr || !blob) return Buffer.alloc(0);
        return Buffer.from(await blob.arrayBuffer());
      } catch {
        return Buffer.alloc(0);
      }
    })
  );

  const generatedAt = new Date();
  const pdfBuffer = await generatePickupRecordPDF({
    verification: pv,
    photos,
    photoBuffers,
    attempts,
    vettingSnapshot,
    recordId: pv.id,
    generatedAt,
    timezone: settings.timezone,
  });

  // Composite hash: PDF + vetting cert fingerprint
  const hashInput = vettingSnapshot?.pdf_sha256
    ? Buffer.concat([pdfBuffer, Buffer.from(vettingSnapshot.pdf_sha256)])
    : pdfBuffer;
  const recordHash = createHash('sha256').update(hashInput).digest('hex');

  // Upload PDF
  const loadRef = (pv.load_ref || 'NOREF').replace(/\W/g, '');
  const dateStr = generatedAt.toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  const storagePath = `${pv.tenant_slug}/${pv.id}/record_${loadRef}_${dateStr}.pdf`;

  const { error: upErr } = await supabase.storage
    .from(RECORD_BUCKET)
    .upload(storagePath, pdfBuffer, { contentType: 'application/pdf', upsert: false });

  if (upErr) throw upErr;

  // Write record_hash + record_pdf_path (one-time via immutability trigger)
  const { error: dbErr } = await supabase
    .from('pickup_verifications')
    .update({ record_hash: recordHash, record_pdf_path: storagePath })
    .eq('id', pv.id);

  if (dbErr) throw dbErr;

  return { recordHash, recordPdfPath: storagePath, generatedAt: generatedAt.toISOString() };
}
