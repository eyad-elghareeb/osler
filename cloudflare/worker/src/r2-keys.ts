// Shared R2 key helpers: pure functions with no worker imports, so the HTTP
// handlers (index.ts), the backfill adopt core (backfill-adopt.ts) and unit
// tests all exercise the same implementation.

/** Last-resort fallback when adopt() can't infer contentType from the file
 *  extension or body shape — pick a sensible default per category. */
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
