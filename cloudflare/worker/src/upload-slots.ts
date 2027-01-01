// In-flight upload slot accounting.
//
// `init` must not mint more R2 multipart uploads than one admin can hold open
// at a time: every open upload bills whatever parts are staged into it until
// it is completed or aborted, and the 24h sweep is the only other thing that
// reclaims them.
//
// The count and the insert therefore have to be ONE statement. The original
// read-then-insert ran a COUNT, awaited it, and then inserted: two init calls
// racing for the last slot both read MAX-1 and both went on to mint an upload,
// so a looping client could hold an unbounded number of billable uploads open
// while each request saw a count inside the cap. A conditional insert is a
// single write, so SQLite's writer serializes it and the loser matches no row
// (changes === 0) instead of adding an eleventh upload.
//
// The row also carries the (cohort, semester) scope the upload was minted
// in (migration 0080). The bucket view a request holds is scoped to its
// workspace, so completing or aborting from a different workspace aimed
// resumeMultipartUpload at a prefix where the upload does not exist: the
// call failed, the tracking row was deleted anyway, and the real staged
// parts billed forever with nothing left naming them. The scope on the row
// lets a wrong-workspace call refuse (tracking intact, retry where the
// upload lives) and lets the cron sweep rebind to the row's own prefix.

import { MAX_INFLIGHT_UPLOADS, MAX_UPLOAD_BYTES } from "./upload-multipart";

export interface UploadSlotClaim {
  /** R2 multipart upload id, the row's primary key. */
  uploadId: string;
  /** The object key the upload will assemble into. */
  key: string;
  /** The admin who owns the slot; the cap is per admin. */
  adminUserId: string;
  /** Client-declared size, advisory (bound to the row for the sweep). */
  declaredSize: number;
  /** Cohort the upload was minted in; its parts live under that prefix. */
  cohortId: string;
  /** Semester slice, or null for the batch-wide prefix. */
  semesterId: string | null;
  /** Epoch ms for created_at/touched_at. */
  now: number;
}

/**
 * Claim one in-flight upload slot for `claim.adminUserId`.
 *
 * Returns true when the row was inserted, false when the admin already holds
 * `max` (or more) uploads and nothing was written. Throws when D1 itself
 * fails, which the caller treats as "tracking unavailable" and fails closed.
 */
export async function claimUploadSlot(
  db: D1Database,
  claim: UploadSlotClaim,
  max: number = MAX_INFLIGHT_UPLOADS,
): Promise<boolean> {
  const res = await db.prepare(
    `INSERT INTO content_uploads (upload_id, r2_key, admin_user_id, declared_size, cohort_id, semester_id, created_at, touched_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM content_uploads WHERE admin_user_id = ?) < ?`,
  ).bind(
    claim.uploadId,
    claim.key,
    claim.adminUserId,
    claim.declaredSize,
    claim.cohortId,
    claim.semesterId,
    claim.now,
    claim.now,
    claim.adminUserId,
    max,
  ).run();
  return Number(res?.meta?.changes ?? 0) === 1;
}

/** One tracked in-flight upload, as stored in content_uploads. cohort_id is
 *  null only on rows minted before migration 0080; those age out within
 *  UPLOAD_EXPIRY_MS and are treated as scope-unknown, never scope-matched. */
export interface TrackedUpload {
  upload_id: string;
  r2_key: string;
  admin_user_id: string;
  declared_size: number;
  cohort_id: string | null;
  semester_id: string | null;
  touched_at: number;
}

/**
 * Look up an in-flight upload that belongs to `adminUserId`.
 *
 * Ownership is part of the predicate rather than a follow-up check, so a row
 * minted by another admin is indistinguishable from one that does not exist:
 * no admin can stage a part into, inspect, complete or abort another admin's
 * upload, and the per-admin slot accounting cannot be driven by rows someone
 * else minted. Upload ids travel in a query parameter and are not treated as
 * secrets (see the part route), so "you must hold the id" was never a
 * sufficient check on its own.
 */
export async function findUploadForAdmin(
  db: D1Database,
  uploadId: string,
  adminUserId: string,
): Promise<TrackedUpload | null> {
  const row = await db.prepare(
    `SELECT upload_id, r2_key, admin_user_id, declared_size, cohort_id, semester_id, touched_at
     FROM content_uploads WHERE upload_id = ? AND admin_user_id = ?`,
  ).bind(uploadId, adminUserId).first<TrackedUpload>();
  return row ?? null;
}

/** True when the tracked upload lives in a different (cohort, semester)
 *  scope than the caller's workspace. A pre-0080 row (cohort unknown)
 *  never mismatches: it has at most a day to live and the keep-tracking-
 *  on-abort-failure rule still protects its parts. */
export function uploadScopeMismatch(
  tracked: Pick<TrackedUpload, "cohort_id" | "semester_id">,
  cohortId: string,
  semesterId: string | null,
): boolean {
  if (!tracked.cohort_id) return false;
  return tracked.cohort_id !== cohortId || (tracked.semester_id ?? null) !== (semesterId ?? null);
}

/**
 * Record one staged part's server-observed size, refusing the record when
 * the staged total would pass the upload ceiling.
 *
 * The check lives inside the write for the same reason claimUploadSlot's
 * does: the part route used to SUM, await, upload to R2, then upsert, so
 * concurrent parts each read a total inside the cap and together staged
 * past MAX_UPLOAD_BYTES — the complete leg would refuse the assembly, but
 * the bytes were already billing. Now the upsert only lands when the sum
 * of the OTHER parts plus this one fits; the caller aborts the upload
 * when it does not, so the over-cap staging is released instead of held.
 * A retried part number replaces its own row and is not double-counted.
 *
 * Returns true when the size was recorded. Throws when D1 itself fails.
 */
export async function recordStagedPart(
  db: D1Database,
  uploadId: string,
  partNumber: number,
  sizeBytes: number,
  nowMs: number,
  maxBytes: number = MAX_UPLOAD_BYTES,
): Promise<boolean> {
  const res = await db.prepare(
    `INSERT INTO content_upload_parts (upload_id, part_number, size_bytes, touched_at)
     SELECT ?, ?, ?, ?
     WHERE (SELECT COALESCE(SUM(size_bytes), 0) FROM content_upload_parts
             WHERE upload_id = ? AND part_number != ?) + ? <= ?
     ON CONFLICT(upload_id, part_number)
     DO UPDATE SET size_bytes = excluded.size_bytes, touched_at = excluded.touched_at`,
  ).bind(uploadId, partNumber, sizeBytes, nowMs, uploadId, partNumber, sizeBytes, maxBytes).run();
  return Number(res?.meta?.changes ?? 0) === 1;
}

/** Forget an upload's tracking rows. Callers delete tracking ONLY after
 *  the R2 side is settled (completed, or abort confirmed): the row is the
 *  only record naming staged parts, so deleting it first — or after a
 *  failed abort — orphans bytes nothing can find or sweep. */
export async function deleteUploadTracking(
  db: D1Database,
  uploadId: string,
  adminUserId?: string,
): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM content_upload_parts WHERE upload_id = ?").bind(uploadId),
    adminUserId
      ? db.prepare("DELETE FROM content_uploads WHERE upload_id = ? AND admin_user_id = ?").bind(uploadId, adminUserId)
      : db.prepare("DELETE FROM content_uploads WHERE upload_id = ?").bind(uploadId),
  ]);
}
