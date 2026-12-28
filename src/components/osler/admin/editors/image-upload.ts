/**
 * Shared image-upload helpers for the admin content editors.
 *
 * Used by:
 *   · src/components/osler/admin/editors/structured-editors.tsx (ImageListField)
 *
 * End-to-end workflow:
 *   1. Admin picks / drops / pastes an image into an editor.
 *   2. The browser hands us a `File`.
 *   3. We sanitise the filename and (if requested) add a short uniqueness
 *      suffix so re-uploads don't clobber each other.
 *   4. We compute the R2 key the image should land at:
 *        · Managed mode (r2_key_base = "content/<type>/<id>"):
 *            → `${r2_key_base}/images/<name>`
 *          These get copied to the published keyspace at publish time by
 *          hybridPublish() in cloudflare/worker/src/index.ts.
 *        · Raw mode (rawR2Key = "content-files/<category>/<dir>/<file>.md"):
 *            → strip the filename, then append `images/<name>`:
 *              "content-files/library/cardiology/asthma.md"
 *              → "content-files/library/cardiology/asthma/images/<name>"
 *          Wait — that's NOT what the student-side resolver expects. The
 *          student resolver (resolveArticleAsset in src/lib/osler/articles.ts)
 *          uses `articleDir = parent dir of the .md file`. So for
 *          `library/cardiology/asthma.md`, articleDir = "cardiology/" and
 *          images resolve to `library/cardiology/images/<name>`.
 *          For `library/demos/image-support-demo/image-support-demo.md`,
 *          articleDir = "demos/image-support-demo/" and images resolve to
 *          `library/demos/image-support-demo/images/<name>`.
 *          So in raw mode the image must be uploaded to
 *          `content-files/<category>/<articleDir>images/<name>`, i.e. drop
 *          the .md filename and append `images/<name>`.
 *   5. We POST `{ key, body: dataUri }` to /v1/admin/content/upload-file.
 *   6. We return the relative reference (`images/<name>`) that should be
 *      inserted into the markdown / image-list src field — this matches
 *      what the student-side resolver expects.
 */

import { adminApi, } from "@/components/osler/admin/admin-api";
import { MULTIPART_THRESHOLD_BYTES } from "@/components/osler/admin/admin-api/transport";
import { activeWorkspaceSelection, withWorkspaceScope } from "@/components/osler/admin/admin-api/cohort";
import { resolvedCloudApiUrlSync } from "@/lib/osler/cloud";
import { withMediaToken } from "@/lib/osler/media-token";

/** Asset bytes belong to the workspace batch: carry the seam so a preview
 *  in batch B never reads batch A's object under B's label. */
function scopedAssetUrl(apiUrl: string, path: string): string {
  const selection = typeof window === "undefined" ? null : activeWorkspaceSelection(window.location.search);
  return `${apiUrl}${withWorkspaceScope(path, selection)}`;
}

/** Sanitise a filename for safe R2 storage.
 *  - lower-case
 *  - replace runs of whitespace with a single hyphen
 *  - drop any character that isn't a-z, 0-9, hyphen, underscore, or dot
 *  - collapse multiple consecutive hyphens/dots
 *  - if the result is empty, fall back to "image"
 *  - preserve the original extension if recognisable
 */
export function sanitizeImageFilename(name: string): string {
  const lower = name.toLowerCase();
  // Pull the extension off before sanitising so we don't lose it.
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot).replace(/[^a-z0-9.]/g, "") : "";
  const base = dot >= 0 ? lower.slice(0, dot) : lower;
  const cleanBase = base
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "image";
  return ext ? `${cleanBase}${ext}` : cleanBase;
}

/** Add a short uniqueness suffix to `name` so concurrent uploads of the same
 *  file don't clobber each other. Format: `<base>-<8hex>.<ext>`. */
export function uniqueImageFilename(name: string): string {
  const safe = sanitizeImageFilename(name);
  const dot = safe.lastIndexOf(".");
  const ext = dot >= 0 ? safe.slice(dot) : "";
  const base = dot >= 0 ? safe.slice(0, dot) : safe;
  const suffix = Math.random().toString(36).slice(2, 10);
  return `${base}-${suffix}${ext}`;
}

/** Read a File (or Blob) as a base64 data URI. */
export function fileToDataUri(file: File | Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("FileReader error"));
    reader.readAsDataURL(file);
  });
}

/** True when an R2 key points at an EPUB book (preview with the book reader). */
const EPUB_KEY_EXT = /\.epub$/i;
export function isEpubR2Key(key: string): boolean {
  return EPUB_KEY_EXT.test(key);
}

/** Human-readable byte size (e.g. "1.2 MB"). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** True when an R2 key points at an image (used to pick image preview over
 *  raw text in the admin content browser). */
const IMAGE_KEY_EXT = /\.(png|jpe?g|webp|avif|gif|bmp|svg|ico)$/i;
export function isImageR2Key(key: string): boolean {
  return IMAGE_KEY_EXT.test(key);
}

// ── Client-side WebP optimization ───────────────────────────────────────────
//
// Raster uploads (png/jpg/jpeg/bmp/ico) are re-encoded to WebP in the browser
// before they leave for R2. WebP is the current best-supported lossy/lossless
// image format and the browser Canvas API can encode it natively, so no
// server-side image processing dependency is needed. We target quality 0.92 —
// visually indistinguishable from the source for photography and preserves
// alpha — which typically cuts a PNG/BMP by 50-75% and a JPEG by ~30%.
//
// We deliberately SKIP:
//   · SVG — vector, must stay SVG (the student renderer treats it specially)
//   · GIF / APNG — animation would be flattened into a static frame
//   · WebP / AVIF — already compressed modern formats
//
// We also keep the original whenever the re-encode isn't actually smaller, so
// the user never ends up with a *larger* file after "optimization".

export interface OptimizedImage {
  /** The file to upload — either the re-encoded WebP or the original. */
  file: File;
  /** True when the image was re-encoded to WebP. */
  converted: boolean;
  originalBytes: number;
  optimizedBytes: number;
  width: number;
  height: number;
}

/** True when a File should be considered for WebP re-encoding. */
export function shouldOptimizeImage(file: File): boolean {
  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  return ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "bmp" || ext === "ico";
}

/** Re-encode a raster image to WebP in the browser. Never throws — on any
 *  failure (unsupported API, oversized canvas, decode error) it returns the
 *  original file untouched so uploads never break because of optimization. */
export async function optimizeImageFile(file: File): Promise<OptimizedImage> {
  const originalBytes = file.size;
  const fallback: OptimizedImage = {
    file,
    converted: false,
    originalBytes,
    optimizedBytes: originalBytes,
    width: 0,
    height: 0,
  };
  if (!shouldOptimizeImage(file) || typeof document === "undefined") return fallback;
  if (typeof createImageBitmap !== "function") return fallback;

  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const { width, height } = bitmap;
    // Guard against dimensions a canvas can't handle (some engines cap around
    // 16384px per side). Oversized medical images are rare; keep the original.
    if (width > 16384 || height > 16384) { bitmap.close(); return fallback; }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) { bitmap.close(); return fallback; }
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/webp", 0.92),
    );
    if (!blob || blob.size >= originalBytes) return fallback;

    const base = file.name.replace(/\.[^.]+$/, "");
    const optimized = new File([blob], `${base}.webp`, { type: "image/webp" });
    return {
      file: optimized,
      converted: true,
      originalBytes,
      optimizedBytes: blob.size,
      width,
      height,
    };
  } catch {
    return fallback;
  }
}

/** Determine whether the given File is an image we accept. */
export function isImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  // Some browsers don't set `type` for svg/avif — fall back to extension.
  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  return ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "ico"].includes(ext);
}

/** Compute the R2 key an image should be uploaded to, given the editor's
 *  context (either a managed `r2KeyBase` or a raw `rawR2Key`).
 *
 *  Returns `null` if neither is provided (caller should fall back to a
 *  relative reference only — no upload). */
export function computeImageR2Key(
  imageName: string,
  opts: { r2KeyBase?: string; rawR2Key?: string },
): string | null {
  const { r2KeyBase, rawR2Key } = opts;
  if (r2KeyBase) {
    // Managed mode — draft storage under the content_object's R2 folder.
    // hybridPublish() will copy these to the student keyspace at publish.
    return `${r2KeyBase}/images/${imageName}`;
  }
  if (rawR2Key) {
    // Raw mode — the .md/.json file is already in content-files/. Strip the
    // filename and append `images/<name>`. The student-side resolver will
    // look for the image at exactly this location.
    const slash = rawR2Key.lastIndexOf("/");
    if (slash < 0) return null;
    const dir = rawR2Key.slice(0, slash + 1); // includes trailing slash
    return `${dir}images/${imageName}`;
  }
  return null;
}

/** Result of an editor image upload. `converted`/`originalBytes`/
 *  `optimizedBytes`/`width`/`height` let the UI report the WebP compression.
 *  `key` is empty when there was no R2 destination (caller should fall back
 *  to a relative reference only). */
export interface UploadImageResult {
  /** Relative reference to insert into markdown / image-list (`images/<name>`). */
  ref: string;
  /** Full R2 key the file was written to ("" when not uploaded). */
  key: string;
  /** Base64 data URI of the actual uploaded bytes (WebP when converted). */
  dataUri: string;
  converted: boolean;
  originalBytes: number;
  optimizedBytes: number;
  width: number;
  height: number;
}

/** Upload a single image to R2 and return the relative reference (`images/<name>`)
 *  that should be inserted into the markdown body or the image-list `src` field.
 *
 *  - If neither `r2KeyBase` nor `rawR2Key` is provided, the file is NOT
 *    uploaded — we return `images/<name>` so the user can still see the
 *    reference; they'll need to upload the file via another channel.
 *  - If `unique` is true (default), a short random suffix is appended to the
 *    filename so concurrent uploads don't overwrite each other.
 *  - The filename is always sanitised (lowercase, hyphenated, ASCII-only).
 *  - Raster formats (png/jpg/jpeg/bmp/ico) are re-encoded to WebP first when
 *    `optimize` is true (default) — see `optimizeImageFile`. The returned
 *    `ref`/`key` point at the optimized `.webp` file. */
export async function uploadImageForEditor(
  file: File,
  opts: { contentId?: string; r2KeyBase?: string; rawR2Key?: string; unique?: boolean; optimize?: boolean },
): Promise<UploadImageResult> {
  const optimize = opts.optimize !== false;
  const optimized = optimize ? await optimizeImageFile(file) : null;
  const active = optimized?.converted ? optimized.file : file;
  const unique = opts.unique !== false;
  const name = unique ? uniqueImageFilename(active.name) : sanitizeImageFilename(active.name);
  const ref = `images/${name}`;
  const key = computeImageR2Key(name, opts);
  const targetId = opts.contentId || (opts.r2KeyBase ? opts.r2KeyBase.split("/").pop() : null);
  // Built on demand. A large image is sent as raw parts, and materialising a
  // base64 data URI for it would cost a third more heap than the file itself
  // for a string nobody ends up reading.
  let dataUri: string | undefined;
  const dataUriFor = async () => (dataUri ??= await fileToDataUri(active));
  if (targetId) {
    try {
      await adminApi.uploadAsset(targetId, ref, active);
    } catch {
      // Fall back to dataUri upload if needed
      await adminApi.uploadAsset(targetId, ref, await dataUriFor(), active.type);
    }
  } else if (key) {
    // Smart transport: anything past the single-request ceiling goes out as
    // raw parts rather than a base64 data URI, which would inflate the body
    // past what that endpoint can accept. `smallBody` keeps the existing
    // data-URI form for ordinary images.
    const small = active.size <= MULTIPART_THRESHOLD_BYTES ? await dataUriFor() : undefined;
    await adminApi.uploadFileSmart(key, active, { smallBody: small });
  }

  return {
    ref,
    key: key ?? "",
    // Empty for an image too large to inline — it was uploaded as parts and is
    // referenced by key, not embedded in markdown.
    dataUri: dataUri ?? "",
    converted: optimized?.converted ?? false,
    originalBytes: optimized?.originalBytes ?? file.size,
    optimizedBytes: optimized?.optimizedBytes ?? file.size,
    width: optimized?.width ?? 0,
    height: optimized?.height ?? 0,
  };
}

/**
 * Map an R2 key (e.g. "content-files/library/asthma.md" or
 * "content/library/abc123/draft.json") to a URL the browser can fetch
 * directly from the Worker's public content endpoint.
 *
 * The old /api/r2-fetch Pages route is gone (static export has no server).
 * The Worker's `/v1/content/<category>/<path>` and
 * `/v1/content-manifests/<category>/manifest.json` endpoints are public
 * and set `Cross-Origin-Resource-Policy: cross-origin` so the Pages site
 * can read them directly.
 *
 * Returns `null` if the Worker URL is not configured (cloud disabled) or
 * if the key isn't under `content-files/` or `content-manifests/`.
 */
export function r2KeyToWorkerUrl(r2Key: string): string | null {
  const apiUrl = resolvedCloudApiUrlSync();
  if (!apiUrl) return null;
  // Content is students-only now, and an `<img src>` or a bare fetch() from
  // the admin panel cannot send a bearer — so the URL carries the short media
  // token when this tab has one (useAssetUrl falls back to an authenticated
  // fetch when it does not).
  if (r2Key.startsWith("content-files/")) {
    const rel = r2Key.slice("content-files/".length);
    const encoded = rel.split("/").map(encodeURIComponent).join("/");
    return withMediaToken(scopedAssetUrl(apiUrl, `/v1/content/${encoded}`));
  }
  if (r2Key.startsWith("content-manifests/")) {
    const rel = r2Key.slice("content-manifests/".length);
    const encoded = rel.split("/").map(encodeURIComponent).join("/");
    return withMediaToken(scopedAssetUrl(apiUrl, `/v1/content-manifests/${encoded}`));
  }
  return null;
}

/** Resolve a relative `images/foo.png` (or bare `foo.png`) reference to a
 *  URL the admin can preview. In managed mode we fetch via the Worker's asset
 *  preview endpoint. In raw mode it resolves to the public CDN endpoint.
 *
 *  Absolute URLs, `data:` URIs, and `/`-rooted paths pass through unchanged. */
export function resolveImageForPreview(
  src: string,
  opts: { contentId?: string; r2KeyBase?: string; rawR2Key?: string },
): string {
  if (!src) return src;
  if (/^(https?:)?\/\//i.test(src) || src.startsWith("data:") || src.startsWith("/")) {
    return src;
  }
  const base = src.includes("/") ? src : `images/${src}`;
  const apiUrl = resolvedCloudApiUrlSync();
  const targetId = opts.contentId || (opts.r2KeyBase ? opts.r2KeyBase.split("/").pop() : null);

  if (targetId && apiUrl) {
    return scopedAssetUrl(apiUrl, `/v1/admin/content/${targetId}/asset?path=${encodeURIComponent(base)}`);
  }

  let r2Key: string | null = null;
  if (opts.r2KeyBase) {
    r2Key = `${opts.r2KeyBase}/${base}`;
  } else if (opts.rawR2Key) {
    const slash = opts.rawR2Key.lastIndexOf("/");
    if (slash >= 0) r2Key = `${opts.rawR2Key.slice(0, slash + 1)}${base}`;
  }
  if (!r2Key) return src;
  // Staged files are private: /v1/content only reads content-files/. Route
  // their bytes through the authenticated admin endpoint so AdminAssetImage
  // can object-URL them instead of 404ing on a relative `images/foo.png`.
  if (r2Key.startsWith("content-staging/") && apiUrl) {
    return scopedAssetUrl(apiUrl, `/v1/admin/content/r2-content?key=${encodeURIComponent(r2Key)}&raw=1`);
  }
  const workerUrl = r2KeyToWorkerUrl(r2Key);
  return workerUrl ?? src;
}
