// Folder-scoped legacy backfill: prefix parsing + validation.
//
// The backfill endpoint adopts raw `content-files/` packs into managed
// content_objects. The library outgrew whole-bucket sweeps, so the endpoint
// accepts an optional folder prefix and walks only that subtree. This module
// holds the pure parsing so it can be unit-tested without the Worker runtime.

/** Categories the backfill is allowed to walk. */
export const BACKFILL_CATEGORIES = ["qbank", "flashcard", "osce", "library", "videos"] as const;

export interface BackfillScope {
  /** Normalized R2 prefix, always ending in "/". */
  scope: string;
  /** Category segment of the scope. */
  cat: string;
}

/**
 * Parse an optional backfill prefix into a normalized scope.
 *
 * Returns null when no prefix was given (full-bucket run) and throws on an
 * invalid prefix: path traversal, backslashes, a non-`content-files/`
 * keyspace, a bare keyspace root, or a category the backfill never walks.
 * Normalization appends the trailing slash and strips leading slashes, so
 * `content-files/qbank/cardio` and `/content-files/qbank/cardio/` scope the
 * same subtree.
 */
export function parseBackfillScope(raw: unknown): BackfillScope | null {
  if (raw == null) return null;
  if (typeof raw !== "string") throw new Error("Prefix must be a string");
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed) return null;
  if (trimmed.includes("..") || trimmed.includes("\\")) {
    throw new Error("Invalid prefix");
  }
  const norm = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  if (!norm.startsWith("content-files/")) {
    throw new Error("Prefix must start with content-files/");
  }
  const seg = norm.slice("content-files/".length).split("/")[0] ?? "";
  if (!(BACKFILL_CATEGORIES as readonly string[]).includes(seg)) {
    throw new Error("Prefix must be under a content category");
  }
  return { scope: norm, cat: seg };
}
