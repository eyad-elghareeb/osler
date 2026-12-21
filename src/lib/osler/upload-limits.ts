/**
 * What the client may upload, decided before the first byte leaves.
 *
 * The numbers are the Worker's (the generated copy next door carries them).
 * The question is the client's: which path, how many parts, and - the one this
 * module exists for - is this file already too big to be accepted at the end?
 *
 * The defect it closes: the client knew the part size and the point at which a
 * single request stops making sense, but not the assembled ceiling. A file over
 * that ceiling was split, uploaded part by part, and refused by `complete` -
 * after the whole wait, with a message about a limit nobody had mentioned. The
 * refusal belongs here, before the upload starts, with both numbers in it.
 */
import {
  MAX_UPLOAD_BYTES,
  MULTIPART_DEFAULT_PART_BYTES,
  MULTIPART_MAX_PARTS,
  MULTIPART_MAX_PART_BYTES,
  MULTIPART_MIN_PART_BYTES,
} from "./upload-limits.generated";

/** A file this instance will not accept, carrying the two numbers a person
 *  needs: what they picked and what the instance takes. */
export class UploadTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number = MAX_UPLOAD_BYTES,
  ) {
    super(`That file is ${formatBytes(bytes)}. This instance accepts uploads up to ${formatBytes(limit)}.`);
    this.name = "UploadTooLargeError";
  }
}

export type UploadPlan =
  /** One request with the body inline: below the threshold the round trip and
   *  the part bookkeeping cost more than the base64 inflation does. */
  | { path: "single"; bytes: number }
  | { path: "multipart"; bytes: number; partSize: number; parts: number };

/**
 * Decide the path and the part size for a file of `bytes`.
 *
 * `threshold` is the client's own policy (when a single request stops being the
 * cheaper route) and is passed in rather than imported, because it is not a
 * server number: the server accepts either path.
 */
export function planUpload(bytes: number, { threshold, partSize }: { threshold: number; partSize?: number }): UploadPlan {
  const size = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (size > MAX_UPLOAD_BYTES) throw new UploadTooLargeError(size);
  if (size <= threshold) return { path: "single", bytes: size };

  // Clamp what the server asked for into what it will accept, then widen it if
  // the part count would run past the ceiling. The floor matters more than it
  // looks: a malformed init with partSize 0 makes the part count Infinity.
  let size_per_part = clampPart(partSize ?? MULTIPART_DEFAULT_PART_BYTES);
  const parts = Math.ceil(size / size_per_part);
  if (parts > MULTIPART_MAX_PARTS) {
    size_per_part = clampPart(Math.ceil(size / MULTIPART_MAX_PARTS));
  }
  const finalParts = Math.ceil(size / size_per_part);
  if (finalParts > MULTIPART_MAX_PARTS) {
    // Only reachable if a file that passes the ceiling cannot be split into
    // enough parts at the maximum part size - a contradiction between two
    // server numbers, not something to paper over with a bigger margin.
    throw new Error(
      `cannot split ${size} bytes into ${MULTIPART_MAX_PARTS} parts of at most ${MULTIPART_MAX_PART_BYTES} bytes`,
    );
  }
  return { path: "multipart", bytes: size, partSize: size_per_part, parts: finalParts };
}

function clampPart(value: number): number {
  const n = Number.isFinite(value) && value > 0 ? Math.trunc(value) : MULTIPART_DEFAULT_PART_BYTES;
  return Math.min(MULTIPART_MAX_PART_BYTES, Math.max(MULTIPART_MIN_PART_BYTES, n));
}

/** Bytes as a person reads them: "4.7 MB", "5.0 GB". */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}
