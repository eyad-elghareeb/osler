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
export const CONTENT_CATEGORIES = ["qbank", "flashcard", "osce", "library", "pdf", "videos"] as const;
export type ContentCategory = (typeof CONTENT_CATEGORIES)[number];

/** Mirrors MAX_PREFIX_CHARS in the worker. R2 caps a key at 1024 bytes and a
 *  copy APPENDS a relative path to the prefix, so this leaves ample room while
 *  keeping every key the worker can produce valid. */
export const MAX_PREFIX_CHARS = 512;

/** Mirrors hasControlChars in the worker. See the note there for why this is a
 *  char-code loop and not a hex-escape character class. */
export function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

export interface ParsedPrefix {
  /** Normalized, trailing-slash R2 prefix. */
  prefix: string;
  category: ContentCategory;
  /** Folder path under the category, "" for the category root. */
  folder: string;
}

export type PrefixResult = { ok: true; value: ParsedPrefix } | { ok: false; error: "empty" | "invalid" | "toolong" | "keyspace" | "category" };

export function parseContentPrefix(raw: unknown): PrefixResult {
  // Typed `unknown` on purpose: the worker's parseBackfillScope guards the same
  // way, and a body-supplied value must come back as a rejection rather than a
  // TypeError from `.trim()`.
  if (typeof raw !== "string") return { ok: false, error: "invalid" };
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed) return { ok: false, error: "empty" };
  if (trimmed.includes("..") || trimmed.includes("\\")) return { ok: false, error: "invalid" };
  // Control characters are never a real folder name, and an over-long prefix
  // would produce R2 keys the worker rejects at PUT — failing a copy at the
  // very end. Both mirror the worker's own guards, which use a char-code loop
  // for the same reason: a hex-escape class is easy to corrupt in transit and a
  // silent no-op guard is worse than none.
  if (hasControlChars(trimmed)) return { ok: false, error: "invalid" };
  if (trimmed.length > MAX_PREFIX_CHARS) return { ok: false, error: "toolong" };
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

/** Build a prefix from a category and folder, for prefill. A leading slash in
 *  the folder is a typo, not a path — without stripping it the prefix grows a
 *  double slash (`qbank//cardio`) that verifies as an empty folder and the
 *  operator cannot tell why. */
export function buildPrefix(category: ContentCategory, folder = ""): string {
  return `content-files/${category}/${folder.replace(/^\/+/, "")}`.replace(/\/+$/, "/");
}
