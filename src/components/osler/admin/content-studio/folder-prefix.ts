/**
 * Client-side parsing for `content-files/` folder prefixes.
 *
 * The worker owns the authoritative validation (parseBackfillScope /
 * parseCopyPrefix in cloudflare/worker/src/backfill-scope.ts) — this mirrors it
 * so the dialogs can give instant feedback on a typo instead of waiting for a
 * round trip to say "prefix must be under a content category".
 *
 * Mirrored, not shared: the worker and the Next app are separate deployables
 * with no shared build, so the rules are written down in both places and the
 * audit script pins the worker's copy. Anything this accepts, the worker may
 * still refuse — never treat a clean result here as permission.
 */

/** Mirrors BACKFILL_CATEGORIES in the worker. */
export const CONTENT_CATEGORIES = ["qbank", "flashcard", "osce", "library", "videos"] as const;
export type ContentCategory = (typeof CONTENT_CATEGORIES)[number];

export interface ParsedPrefix {
  /** Normalized, trailing-slash R2 prefix. */
  prefix: string;
  category: ContentCategory;
  /** Folder path under the category, "" for the category root. */
  folder: string;
}

export type PrefixResult = { ok: true; value: ParsedPrefix } | { ok: false; error: "empty" | "invalid" | "keyspace" | "category" };

export function parseContentPrefix(raw: unknown): PrefixResult {
  // Typed `unknown` on purpose: the worker's parseBackfillScope guards the same
  // way, and a body-supplied value must come back as a rejection rather than a
  // TypeError from `.trim()`.
  if (typeof raw !== "string") return { ok: false, error: "invalid" };
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed) return { ok: false, error: "empty" };
  if (trimmed.includes("..") || trimmed.includes("\\")) return { ok: false, error: "invalid" };
  const norm = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  if (!norm.startsWith("content-files/")) return { ok: false, error: "keyspace" };
  const rest = norm.slice("content-files/".length);
  const [head, ...tail] = rest.split("/");
  if (!(CONTENT_CATEGORIES as readonly string[]).includes(head)) return { ok: false, error: "category" };
  return { ok: true, value: { prefix: norm, category: head as ContentCategory, folder: tail.join("/").replace(/\/+$/, "") } };
}

/**
 * Why a copy is refused, before the round trip. `rclone copy` semantics: a
 * folder cannot be copied into itself or into its own descendant, because the
 * destination would then also be a source and the copy would never terminate.
 */
export function copyConflict(from: string, to: string): "same" | "nested" | null {
  if (from === to) return "same";
  if (to.startsWith(from) || from.startsWith(to)) return "nested";
  return null;
}

/** Build a prefix from a category and folder, for prefill. */
export function buildPrefix(category: ContentCategory, folder = ""): string {
  return `content-files/${category}/${folder}`.replace(/\/+$/, "/");
}
