// GENERATED FILE — do not edit by hand.
//
// Source of truth: cloudflare/worker/src/upload-multipart.ts, the side that
// actually refuses an upload. Regenerate with `npm run gen:upload-limits`;
// `npm run audit:upload-limits` fails when this file and the Worker disagree.
//
// Data only. The planning that reads it is hand-written in upload-limits.ts.

/** 5,368,709,120 bytes. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

/** 5,242,880 bytes. */
export const MULTIPART_MIN_PART_BYTES = 5 * 1024 * 1024;

/** 67,108,864 bytes. */
export const MULTIPART_MAX_PART_BYTES = 64 * 1024 * 1024;

/** 8,388,608 bytes. */
export const MULTIPART_DEFAULT_PART_BYTES = 8 * 1024 * 1024;

/** 10,000 bytes. */
export const MULTIPART_MAX_PARTS = 10_000;

/** 10 bytes. */
export const MAX_INFLIGHT_UPLOADS = 10;
