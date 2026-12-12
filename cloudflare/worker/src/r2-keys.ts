// Shared R2 key helpers: pure functions with no worker imports, so the HTTP
// handlers (index.ts), the backfill adopt core (backfill-adopt.ts) and unit
// tests all exercise the same implementation.

import { BACKFILL_CATEGORIES } from "./backfill-scope";

/**
 * The one true category table: the categories a `content-files/<cat>/` tree
 * can live under, and the parent engine type each resolves to (qbank is
 * content-type-inferred per pack, so it has no single parent type).
 *
 * This table, CATEGORY_TO_DEFAULT_TYPE below and BACKFILL_CATEGORIES were three
 * independent lists of the same five names — which is how a category ends up
 * accepted by `verify-prefix` and rejected by `adopt-folder`, or listed in an
 * MCP enum but not walked by a route. The type assertion below makes a
 * mismatch a compile error rather than a support ticket.
 */
const CATEGORY_TABLE = {
  qbank: null,
  flashcard: "flashcard",
  osce: "osce",
  library: "library",
  pdf: "library",
  videos: "video",
} as const;

// Compile-time: both directions, so adding a category to one table and not the
// other fails `tsc`. A bare unused conditional type would NOT — TypeScript
// never checks it, which is exactly how this drifted the first time. The
// `Assert<T extends true>` wrapper is what turns the check into an error.
type Assert<T extends true> = T;
type _NoExtra = Assert<Exclude<keyof typeof CATEGORY_TABLE, (typeof BACKFILL_CATEGORIES)[number]> extends never ? true : false>;
type _NoMissing = Assert<Exclude<(typeof BACKFILL_CATEGORIES)[number], keyof typeof CATEGORY_TABLE> extends never ? true : false>;

/** The exported view keeps a string index signature: route handlers look up a
 *  `cat` parsed from a URL or body, which is `string` until validated. */
export const CATEGORY_TYPE_MAP: Readonly<Record<string, string | null>> = CATEGORY_TABLE;

/** Last-resort fallback when adopt() can't infer contentType from the file
 *  extension or body shape — pick a sensible default per category. Note this
 *  deliberately differs from CATEGORY_TYPE_MAP for qbank: adoption falls back
 *  to "quiz", while a manifest parent has no single type. */
export const CATEGORY_TO_DEFAULT_TYPE: Record<string, string | undefined> = {
  qbank: "quiz",
  flashcard: "flashcard",
  osce: "osce",
  library: "library",
  pdf: "library",
  videos: "video",
};

/** Canonical student-facing filename per engine type when publishing into
 *  an explicit or stored target folder. */
export const TYPE_CANONICAL_FILE: Record<string, string> = {
  quiz: "questions.json",
  bank: "passages.json",
  written: "prompts.json",
  mixed: "questions.json",
  flashcard: "cards.json",
  osce: "stations.json",
  video: "videos.json",
  library: "index.md",
};

/**
 * Display names that must not be derived from the folder name.
 *
 * A node's title IS its folder name — that is the whole content convention — but
 * a folder can be misspelled (`qbank/Opthalmo`, missing the `h`) or use an
 * abbreviation students would not recognise. Correcting it means renaming the
 * FOLDER, which moves 1,357 keys, changes every `uid`, and resets each student's
 * saved sessions, SM-2 state and bookmarks, because those are keyed by
 * path/uid. So the spelling is corrected in the DISPLAY name only and the
 * storage path is left exactly where it is.
 *
 * Keyed by category + category-relative folder path, NOT by uid or uid prefix:
 * a rename must not be able to invalidate the very state it is protecting.
 *
 * MUST stay identical to `scripts/content-title-overrides.mjs` in the repo root
 * (the local generator runs outside the Worker), and to the same table in
 * `tauri-admin/src/manifest.rs`. Regeneration reads this, which is what makes
 * the correction survive the next `regenerate_manifest_folder` instead of
 * silently reverting to the typo.
 *
 * Removing an entry when it is no longer needed is a 3-step recipe with an
 * ordering constraint that matters: see
 * `docs/rclone-direct-upload.md` § "Removing an override when it is no longer
 * needed". Deleting it before the folder itself is fixed makes the typo the
 * display name again.
 */
export const CONTENT_TITLE_OVERRIDES: Readonly<Record<string, string>> = {
  // ── Instance-specific overrides ────────────────────────────────────────────
  // Entries here are DATA for one live instance, not behaviour for the product,
  // and each one should be commented out in `osler` so a self-hosted or template
  // instance never carries a folder name it does not have. Add yours on the
  // instance, and comment it out here.
  //
  // qbank/Opthalmo: "Ophthalmology", // osler-mu61 only — folder is misspelled in storage
};

export function slugifyTitle(input: string): string {
  const s = input.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return s || "untitled";
}

/**
 * Title for a folder node: the override when one is registered for this exact
 * folder, otherwise the folder name title-cased the usual way.
 *
 * Takes the category so an override can never leak across categories, and the
 * category-relative `folderPath` WITHOUT a trailing slash — the same shape the
 * manifest stores in `node.path`, so the key is checkable directly.
 */
export function folderNodeTitle(category: string, folderPath: string, fallback: string): string {
  const normalized = folderPath.replace(/^\/+|\/+$/g, "");
  return CONTENT_TITLE_OVERRIDES[`${category}/${normalized}`] ?? fallback;
}

export interface PublishDestination {
  /** Full student-facing key, e.g. content-files/qbank/cardio/questions.json */
  r2Key: string;
  /** Category-relative segment the key was built from. */
  fileSegment: string;
  /** True when the location fell back to the title-derived slug (no target). */
  derived: boolean;
}

/**
 * Single source of truth for publish location: explicit targetPath >
 * stored target_path > derived "<slug>/<canonical-file>" (subfolder, never
 * root). Pure — hybridPublish, the move/ownership guards, and unit tests all
 * resolve through this, so the key a guard checks is always the key the
 * publish writes.
 */
export function resolvePublishDestination(
  obj: { content_type: string; title?: unknown; r2_key_base: string; target_path?: unknown },
  category: string,
  targetPath?: string | null,
): PublishDestination {
  const clean = (v: unknown) => (typeof v === "string" ? v.trim().replace(/^\/+|\/+$/g, "") : "");
  const explicit = clean(targetPath);
  const stored = clean(obj.target_path);
  const rawTarget = explicit || stored || "";
  const safePath = rawTarget.replace(/^\/+|\/+$/g, "");
  if (safePath.includes("..") || safePath.includes("\\")) throw new Error("Invalid targetPath");
  let fileSegment: string;
  let derived = false;
  if (safePath && /\.[a-z0-9]+$/i.test(safePath)) {
    fileSegment = safePath;
  } else if (safePath) {
    const fileName = TYPE_CANONICAL_FILE[obj.content_type] ?? (obj.content_type === "library" ? "index.md" : "content.json");
    fileSegment = safePath.replace(/\/+$/g, "") + "/" + fileName;
  } else {
    derived = true;
    const tail = obj.r2_key_base.split("/").pop() || "untitled";
    const rawTitle = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : tail;
    let slug = slugifyTitle(rawTitle);
    if (slug === "untitled") slug = `untitled-${tail.slice(0, 8).toLowerCase()}`;
    if (obj.content_type === "library") {
      fileSegment = `${slug}.md`;
    } else {
      const fileName = TYPE_CANONICAL_FILE[obj.content_type] ?? "content.json";
      fileSegment = `${slug}/${fileName}`;
    }
  }
  return { r2Key: `content-files/${category}/${fileSegment}`, fileSegment, derived };
}

/**
 * Refuse a publish that would silently MOVE a live pack. Publishing follows
 * the target path, so a stale stored target (e.g. a root slug from before a
 * folder move) relocates the student-facing file without anyone asking for a
 * move. Pass allowMove only when the relocation is deliberate.
 */
export function assertNoSilentMove(
  publishedKey: string | null | undefined,
  destKey: string,
  allowMove: boolean,
): { moved: boolean; previousKey: string | null } {
  const moved = !!publishedKey && publishedKey !== destKey;
  if (moved && !allowMove) {
    throw new Error(
      `Refusing to move this pack: it currently serves students from "${publishedKey}" but this publish would write "${destKey}". ` +
      `Move it deliberately instead — unpublish, set the target path, then publish — or re-issue this call with explicit relocation consent.`,
    );
  }
  return { moved, previousKey: publishedKey ?? null };
}

/** Split a `data:<mime>;base64,<payload>` (or bare base64) URI into bytes.
 *  Pure — shared by the MCP import path and the HTTP import route so both
 *  accept the same asset shape the exporters emit. */
export function dataUriToBytes(input: string): { bytes: Uint8Array; mediaType: string } {
  let meta = "";
  let b64 = input;
  if (input.startsWith("data:")) {
    const comma = input.indexOf(",");
    meta = comma === -1 ? input.slice(5) : input.slice(5, comma);
    b64 = comma === -1 ? "" : input.slice(comma + 1);
  }
  const clean = b64.replace(/\s+/g, "");
  if (!clean) throw new Error("Empty asset payload");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, mediaType: meta.split(";")[0] || "application/octet-stream" };
}

/** Chunked bytes → base64 (a single btoa spread overflows past ~100k args). */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let out = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)) as number[]);
  }
  return btoa(out);
}

export function bytesToDataUri(bytes: Uint8Array, mediaType: string): string {
  return `data:${mediaType || "application/octet-stream"};base64,${bytesToBase64(bytes)}`;
}

/** Draft body ceiling shared by draft writes and the bundle round-trip. */
export const MAX_DRAFT_BODY_BYTES = 2_000_000;
/** Caps for the offline round-trip's asset legs, shared by the MCP and HTTP
 *  import paths so both refuse the same oversized input. */
export const ROUNDTRIP_MAX_ASSETS = 50;
export const ROUNDTRIP_ASSET_FILE_BYTES = 5_000_000;

/** Validate one bundle asset's shape, returning its normalized rel path.
 *  Used by dry-runs (which must catch malformed assets before apply-time)
 *  and by the write loops. Decoding/size checks stay with the writers.
 *  Three payload forms are accepted: an inline data URI, inline text, or the
 *  id of a staged upload (the MCP's direct-file-upload path). */
export function assertImportAssetShape(asset: unknown): string {
  const rel = typeof (asset as any)?.path === "string" ? String((asset as any).path).trim().replace(/^\/+|\/+$/g, "") : "";
  if (!rel || rel.includes("..") || rel.includes("\\")) throw new Error("Invalid asset path");
  const full = rel.includes("/") ? rel : `images/${rel}`;
  const a = asset as Record<string, unknown>;
  const hasPayload = typeof a?.dataUri === "string" || typeof a?.text === "string" || (typeof a?.uploadId === "string" && a.uploadId.trim().length > 0);
  if (!hasPayload) throw new Error("asset needs dataUri, text, or uploadId");
  return full;
}

/** Map a file extension to a Content-Type for binary assets. Mirrors the
 *  table in the `upload-file` admin route. */
export function guessImageContentType(filename: string): string {
  const ext = (filename.split(".").pop() ?? "").toLowerCase();
  switch (ext) {
    case "json": return "application/json";
    case "md": return "text/markdown; charset=utf-8";
    case "html":
    case "htm": return "text/html; charset=utf-8";
    case "svg": return "image/svg+xml";
    case "png": return "image/png";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "avif": return "image/avif";
    case "bmp": return "image/bmp";
    case "ico": return "image/x-icon";
    case "pdf": return "application/pdf";
    case "epub": return "application/epub+zip";
    case "mp3":
    case "m4a": return "audio/mpeg";
    case "mp4": return "video/mp4";
    case "webm": return "video/webm";
    case "m4v": return "video/x-m4v";
    case "mov": return "video/quicktime";
    case "m3u8": return "application/vnd.apple.mpegurl";
    default: return "application/octet-stream";
  }
}

/** Library article sidecar metadata (`<article>.meta.json`) — client-merged
 *  over frontmatter; excluded from manifests and the backfill walk. */
export function isArticleMetaFileName(name: string): boolean {
  return /\.meta\.json$/i.test(name);
}

/** R2 caps an object key at 1024 bytes. copy-prefix APPENDS the source's
 *  relative path to the destination prefix, so a prefix-length bound alone
 *  cannot guarantee the result fits — each destination key must be checked.
 *  Measured in UTF-8 bytes, not characters: Arabic folder names are multi-byte. */
export const R2_MAX_KEY_BYTES = 1024;

export function r2KeyTooLong(key: string): boolean {
  return new TextEncoder().encode(key).length > R2_MAX_KEY_BYTES;
}

/**
 * Clamp a caller-supplied page/limit to `[1, max]`, falling back to `def`.
 *
 * This replaces fourteen copies of `Math.min(max, Math.max(1, Number(x || def)))`
 * across the routes and MCP tools, and that expression was wrong twice:
 *
 *  - `?limit=abc` → `Number("abc")` is NaN, and NaN propagates through
 *    Math.max/Math.min untouched, so the handler queried with LIMIT NaN and
 *    returned ZERO ROWS instead of the default. A typo'd query parameter read as
 *    "this category has no content".
 *  - `?limit=3.7` → 3.7 survived, and a fractional LIMIT is not a number any
 *    caller meant.
 *
 * Non-finite input falls back to the default rather than clamping to 1: `abc` is
 * a mistake worth defaulting, whereas `0` and `-5` are deliberate attempts to
 * ask for less, and clamping those to 1 is the friendlier reading.
 */
export function clampInt(raw: unknown, def: number, max: number): number {
  // The default itself must be sane: a NaN def would otherwise propagate NaN
  // through Math.min/Math.max untouched and return NaN to the caller.
  const safeDef = Number.isFinite(def) ? Math.min(max, Math.max(1, Math.trunc(def))) : 1;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.min(max, Math.max(1, Math.trunc(raw))) : safeDef;
  }
  // A blank or whitespace-only value is MISSING, not zero. `Number("  ")` is 0,
  // which would otherwise clamp a `?limit=%20%20` down to a single row instead
  // of honouring the default.
  const text = String(raw ?? "").trim();
  if (!text) return safeDef;
  const n = Number(text);
  if (!Number.isFinite(n)) return safeDef;
  return Math.min(max, Math.max(1, Math.trunc(n)));
}
