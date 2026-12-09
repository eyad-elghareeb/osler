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

import { MAX_INFLIGHT_UPLOADS } from "./upload-multipart";

export interface UploadSlotClaim {
  /** R2 multipart upload id, the row's primary key. */
  uploadId: string;
  /** The object key the upload will assemble into. */
  key: string;
  /** The admin who owns the slot; the cap is per admin. */
  adminUserId: string;
  /** Client-declared size, advisory (bound to the row for the sweep). */
  declaredSize: number;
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
    `INSERT INTO content_uploads (upload_id, r2_key, admin_user_id, declared_size, created_at, touched_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM content_uploads WHERE admin_user_id = ?) < ?`,
  ).bind(
    claim.uploadId,
    claim.key,
    claim.adminUserId,
    claim.declaredSize,
    claim.now,
    claim.now,
    claim.adminUserId,
    max,
  ).run();
  return Number(res?.meta?.changes ?? 0) === 1;
}

/** One tracked in-flight upload, as stored in content_uploads. */
export interface TrackedUpload {
  upload_id: string;
  r2_key: string;
  admin_user_id: string;
  declared_size: number;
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
    `SELECT upload_id, r2_key, admin_user_id, declared_size, touched_at
     FROM content_uploads WHERE upload_id = ? AND admin_user_id = ?`,
  ).bind(uploadId, adminUserId).first<TrackedUpload>();
  return row ?? null;
}
