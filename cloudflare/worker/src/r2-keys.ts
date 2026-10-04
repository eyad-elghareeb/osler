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
