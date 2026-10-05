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
  videos: "video",
};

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
