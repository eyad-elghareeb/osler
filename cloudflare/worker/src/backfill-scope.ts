// Folder-scoped legacy backfill: prefix parsing + validation.
//
// The backfill endpoint adopts raw `content-files/` packs into managed
// content_objects. The library outgrew whole-bucket sweeps, so the endpoint
// accepts an optional folder prefix and walks only that subtree. This module
// holds the pure parsing so it can be unit-tested without the Worker runtime.

import { workerOpBudget, type PlanEnv } from "./worker-plan";
import { planLimits } from "./plan-limits";

/** Categories the backfill is allowed to walk. */
export const BACKFILL_CATEGORIES = ["qbank", "flashcard", "osce", "library", "pdf", "videos"] as const;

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
  if (hasControlChars(trimmed)) {
    throw new Error("Invalid prefix");
  }

  // R2 caps a key at 1024 bytes and copy-prefix APPENDS the source's relative
  // path to this prefix, so an over-long prefix produced keys R2 rejected at PUT
  // time — the copy failed at the very end, after every key had been read.
  // Refusing up front turns that into a clear 400.
  if (trimmed.length > MAX_PREFIX_CHARS) {
    throw new Error("Prefix is too long");
  }
  const norm = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  if (!norm.startsWith("content-files/")) {
    throw new Error("Prefix must start with content-files/");
  }
  const seg = norm.slice("content-files/".length).split("/")[0] ?? "";
  if (!isBackfillCategory(seg)) {
    throw new Error("Prefix must be under a content category");
  }
  return { scope: norm, cat: seg };
}

/**
 * The canonical membership test for a category segment.
 *
 * This list was duplicated verbatim in nine places across the HTTP routes and
 * the MCP tools, which is how a category ends up accepted by the verify tool
 * and rejected by the adopt tool. Every check goes through here.
 */
export function isBackfillCategory(seg: unknown): seg is (typeof BACKFILL_CATEGORIES)[number] {
  return typeof seg === "string" && (BACKFILL_CATEGORIES as readonly string[]).includes(seg);
}

/**
 * Longest accepted prefix. R2 caps a key at 1024 bytes and copy-prefix appends a
 * relative path to the prefix, so this leaves ample room for real folder paths
 * while keeping every key the worker can produce valid.
 */
export const MAX_PREFIX_CHARS = 512;

/**
 * True when the string holds an ASCII control character (U+0000–U+001F, U+007F).
 *
 * These are never legitimate in a folder name, and every one of them used to
 * survive prefix normalisation — landing inside the R2 keys copy-prefix writes
 * and inside the manifest entries served to every student's client. A CR or LF
 * in an audit detail additionally makes log lines forgeable. Spaces are fine:
 * real content folders have them.
 *
 * Written as a char-code loop rather than a regex on purpose — a hex-escape
 * character class is easy to corrupt in transit, and a silent no-op guard is
 * worse than no guard.
 */
export function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

/** Escape `%`, `_` and `\` so a folder prefix with wildcard characters only
 *  ever matches itself in a `LIKE … ESCAPE '\'` registry query. */
export function escapeLike(value: string): string {
  return String(value).replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

/**
 * Per-invocation subrequest budget for bulk work.
 *
 * Workers Free allows ~50 subrequests per invocation (each R2/D1 call counts
 * about one); paid plans allow ~1000. Every bounded loop in the bulk surface
 * sizes itself from ONE ledger per invocation and stops while headroom is
 * left, so the same code converges slowly on free and fast on paid instead
 * of dying mid-loop on the cap. Set BULK_OP_BUDGET in wrangler `[vars]`
 * (or dashboard) for paid instances; the default (40) is free-safe.
 */
export const FREE_SAFE_BUDGET = 40;

export function opBudget(env: unknown): number {
  // Explicit wrangler var wins, clamped to 900; otherwise the cached
  // `worker.paidPlan` flag from admin config sizes 900 vs 40.
  return workerOpBudget(env as PlanEnv);
}

/** Shared spend ledger: `used` counts logical R2/D1 ops, `cap` is the wall.
 *  Loops check `used >= cap - reserve()` before spending, never after.
 *
 *  `rowsWritten` / `rowsWriteCap` are the second dimension: billed D1 rows
 *  written. They exist because the op count alone did not bound the search
 *  refresh — one R2 pack read could fan out into thousands of document
 *  writes (each billing ~5 rows with indexes and the FTS row), so an hourly
 *  pass burned ~50K rows, threw part-way, and repeated the same rebuild the
 *  next hour. A loop that writes D1 rows charges the real
 *  `meta.rows_written` here and stops before the cap; what it did not reach
 *  stays dirty and the next pass resumes from the delta. */
export interface OpLedger {
  used: number;
  cap: number;
  /** Billed D1 rows written so far in this invocation. */
  rowsWritten?: number;
  /** Billed D1 rows this invocation may write in total. */
  rowsWriteCap?: number;
}

export function opReserve(cap: number): number {
  return Math.min(32, Math.max(8, Math.floor(cap / 8)));
}

/** Billed rows one search refresh pass may write: the plan limit, unless the
 *  operator set `SEARCH_ROWS_WRITTEN_PER_PASS` (clamped so a typo cannot
 *  re-open the unbounded rebuild, and never zero — a pass must make
 *  progress or the index never completes). */
export function searchRowsWriteCap(env: unknown): number {
  const raw = (env as { SEARCH_ROWS_WRITTEN_PER_PASS?: string | number } | null)?.SEARCH_ROWS_WRITTEN_PER_PASS;
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (Number.isFinite(n)) return Math.min(100_000, Math.max(100, Math.floor(n)));
  return planLimits().searchRowsWrittenPerPass;
}

export function ledgerFrom(env: unknown): OpLedger {
  return { used: 0, cap: opBudget(env), rowsWritten: 0, rowsWriteCap: searchRowsWriteCap(env) };
}

/** Fill in the write dimension on a caller-built ledger, so a hand-made
 *  `{ used, cap }` cannot accidentally opt out of the write bound. */
export function ensureWriteLedger(ledger: OpLedger, env: unknown): OpLedger {
  if (ledger.rowsWritten == null) ledger.rowsWritten = 0;
  if (ledger.rowsWriteCap == null) ledger.rowsWriteCap = searchRowsWriteCap(env);
  return ledger;
}

/**
 * Charge D1 write results to the ledger at their billed cost.
 *
 * `meta.rows_written` is what D1 actually billed (index maintenance
 * included). A result without it — a stub in a unit test, an older runtime —
 * is charged `fallbackPerStatement` instead of zero: undercounting is how
 * the unbounded rebuild happened, so the ledger errs on the high side.
 */
export function chargeRowsWritten(
  ledger: OpLedger,
  results: Array<{ meta?: { rows_written?: number } } | null | undefined>,
  fallbackPerStatement = 1,
): number {
  let charged = 0;
  for (const result of results) {
    const billed = result?.meta?.rows_written;
    charged += typeof billed === "number" && Number.isFinite(billed) ? billed : fallbackPerStatement;
  }
  ledger.rowsWritten = (ledger.rowsWritten ?? 0) + charged;
  return charged;
}

/**
 * How many list() pages a keyspace walk may spend from a ledger.
 *
 * Listing at the full budget livelocks a cursor-resumed import: the walk
 * advances its cursor past keys it never had budget to adopt, the next run
 * rescans from the top, and the import never converges. Capping the listing
 * at a quarter of what is left guarantees each run can still do real work —
 * and still advances the cursor, because keys seen in a page are processed
 * (the registry skips already-adopted ones).
 */
export function listingPageCap(ledger: OpLedger, reserve: number): number {
  const avail = ledger.cap - reserve - ledger.used;
  // Floor of 1 is deliberate: every caller MUST pre-check
  // `used >= cap - reserve` before spending a list() inside the loop, so an
  // exhausted ledger enters the loop once, hits the guard, marks truncated and
  // breaks without spending. Returning 0 instead would skip the loop entirely
  // and report a complete scan of nothing — a false-complete that can rewrite
  // a manifest from an empty listing.
  return Math.max(1, Math.min(40, Math.floor(avail / 4)));
}

/**
 * Minimum viable `copy-prefix` page: one `list()` plus one key's `get` + `put`.
 */
export const COPY_PAGE_MIN_COST = 3;

/**
 * How many keys a single `copy-prefix` listing page may take.
 *
 * A page costs ONE subrequest to list plus TWO per key (get + put), so the page
 * must satisfy `1 + 2 * pageSize <= available`. Dividing the availability by 2
 * alone overspends by the listing call itself: on the free-safe default budget
 * (cap 40, reserve 8 → 32 available) the first page took 16 keys and spent 33,
 * one over budget. `max(1, …)` made the tail worse — with 1–2 available it
 * forced a 3-cost page, overspending by up to 2.
 *
 * Returns 0 when not even one key fits, so the caller stops cleanly instead of
 * committing to a page it cannot afford. The invariant callers rely on: after
 * this call, `1 + 2 * pageSize` never exceeds `cap - reserve - used`.
 */
export function copyPageSize(ledger: OpLedger, reserve: number, maxPage: number = 50): number {
  const avail = ledger.cap - reserve - ledger.used;
  if (avail < COPY_PAGE_MIN_COST) return 0;
  return Math.min(maxPage, Math.max(1, Math.floor((avail - 1) / 2)));
}

export interface CopyPrefix {
  /** Normalized source prefix, always ending in "/". */
  from: string;
  /** Normalized destination prefix, always ending in "/". */
  to: string;
  fromCat: string;
  toCat: string;
}

/**
 * Parse a server-side folder copy (`rclone copy` equivalent) into normalized
 * prefixes. Both sides must live under `content-files/` (never staging or
 * manifests), must differ, and must be valid category subtrees. Categories
 * MAY differ — reorganizing across categories is legitimate; manifests for
 * both regenerate on completion and the copies are adopted via backfill.
 */
export function parseCopyPrefix(fromRaw: unknown, toRaw: unknown): CopyPrefix {
  const norm = (raw: unknown, label: string): string => {
    if (typeof raw !== "string" || !raw.trim()) throw new Error(`${label} prefix required`);
    const trimmed = raw.trim().replace(/^\/+/, "");
    if (trimmed.includes("..") || trimmed.includes("\\")) throw new Error(`Invalid ${label} prefix`);
    // Same two rules as parseBackfillScope, for the same reasons: control
    // characters would land in written keys and manifests, and an over-long
    // destination produces keys R2 rejects at PUT.
    if (hasControlChars(trimmed)) throw new Error(`Invalid ${label} prefix`);
    if (trimmed.length > MAX_PREFIX_CHARS) throw new Error(`${label} prefix is too long`);
    const n = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
    if (!n.startsWith("content-files/")) throw new Error(`${label} prefix must start with content-files/`);
    const seg = n.slice("content-files/".length).split("/")[0] ?? "";
    if (!isBackfillCategory(seg)) {
      throw new Error(`${label} prefix must be under a content category`);
    }
    return n;
  };
  const from = norm(fromRaw, "from");
  const to = norm(toRaw, "to");
  if (from === to) throw new Error("from and to must differ");
  if (to.startsWith(from) || from.startsWith(to)) {
    throw new Error("from and to must not nest (would copy a folder into itself)");
  }
  const catOf = (p: string) => p.slice("content-files/".length).split("/")[0] ?? "";
  return { from, to, fromCat: catOf(from), toCat: catOf(to) };
}
