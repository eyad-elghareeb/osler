// src/lib/osler/upload-limits.generated.ts
var MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;
var MULTIPART_MIN_PART_BYTES = 5 * 1024 * 1024;
var MULTIPART_MAX_PART_BYTES = 64 * 1024 * 1024;
var MULTIPART_DEFAULT_PART_BYTES = 8 * 1024 * 1024;
var MULTIPART_MAX_PARTS = 1e4;

// src/lib/osler/upload-limits.ts
var UploadTooLargeError = class extends Error {
  constructor(bytes, limit = MAX_UPLOAD_BYTES) {
    super(`That file is ${formatBytes(bytes)}. This instance accepts uploads up to ${formatBytes(limit)}.`);
    this.bytes = bytes;
    this.limit = limit;
    this.name = "UploadTooLargeError";
  }
};
function planUpload(bytes, { threshold, partSize }) {
  const size = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (size > MAX_UPLOAD_BYTES) throw new UploadTooLargeError(size);
  if (size <= threshold) return { path: "single", bytes: size };
  let size_per_part = clampPart(partSize ?? MULTIPART_DEFAULT_PART_BYTES);
  const parts = Math.ceil(size / size_per_part);
  if (parts > MULTIPART_MAX_PARTS) {
    size_per_part = clampPart(Math.ceil(size / MULTIPART_MAX_PARTS));
  }
  const finalParts = Math.ceil(size / size_per_part);
  if (finalParts > MULTIPART_MAX_PARTS) {
    throw new Error(
      `cannot split ${size} bytes into ${MULTIPART_MAX_PARTS} parts of at most ${MULTIPART_MAX_PART_BYTES} bytes`
    );
  }
  return { path: "multipart", bytes: size, partSize: size_per_part, parts: finalParts };
}
function clampPart(value) {
  const n = Number.isFinite(value) && value > 0 ? Math.trunc(value) : MULTIPART_DEFAULT_PART_BYTES;
  return Math.min(MULTIPART_MAX_PART_BYTES, Math.max(MULTIPART_MIN_PART_BYTES, n));
}
function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}
export {
  UploadTooLargeError,
  formatBytes,
  planUpload
};
