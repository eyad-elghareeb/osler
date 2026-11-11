// Folder-scoped legacy backfill: prefix parsing + validation.
//
// The backfill endpoint adopts raw `content-files/` packs into managed
// content_objects. The library outgrew whole-bucket sweeps, so the endpoint
// accepts an optional folder prefix and walks only that subtree. This module
// holds the pure parsing so it can be unit-tested without the Worker runtime.

import { currentPlan, refreshPlan, type WorkerPlan } from "./worker-plan";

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
 * of dying mid-loop on the cap.
 *
 * The budget follows the plan the instance declares (`worker.paidPlan` in
 * the osler config — see worker-plan.ts). `BULK_OP_BUDGET` in wrangler
 * `[vars]` still overrides the number for an operator who wants a different
 * figure, but it can never exceed the paid ceiling: a budget above the
 * subrequest cap would die mid-loop instead of converging.
 */
export const FREE_SAFE_BUDGET = 40;

/** Paid plans allow ~1000 subrequests per invocation; stay under it. */
export const PAID_SAFE_BUDGET = 900;

/** Pages one walk may list on Workers Free. */
export const FREE_LIST_PAGE_CAP = 40;

/** Pages one walk may list on a paid plan (each page is one subrequest). */
export const PAID_LIST_PAGE_CAP = 250;

/** Keys one copy page may take on Workers Free. */
export const FREE_COPY_PAGE_CAP = 50;

/** Keys one copy page may take on a paid plan. */
export const PAID_COPY_PAGE_CAP = 250;

/** Files one run may touch on Workers Free. */
export const FREE_FILES_PER_RUN = 40;

/** Files one run may touch on a paid plan. */
export const PAID_FILES_PER_RUN = 300;

/**
 * The per-invocation budget for `env` under `plan`.
 *
 * An explicit `BULK_OP_BUDGET` wins over the plan (it is the operator's
 * escape hatch), clamped to a sane band and to the paid ceiling.
 */
export function opBudget(env: unknown, plan: WorkerPlan = "free"): number {
  const raw = (env as Record<string, unknown> | null | undefined)?.BULK_OP_BUDGET;
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (Number.isFinite(n)) return Math.min(PAID_SAFE_BUDGET, Math.max(20, Math.floor(n)));
  return plan === "paid" ? PAID_SAFE_BUDGET : FREE_SAFE_BUDGET;
}

/** Shared spend ledger: `used` counts logical R2/D1 ops, `cap` is the wall.
 *  Loops check `used >= cap - reserve()` before spending, never after. */
export interface OpLedger {
  used: number;
  cap: number;
  /** Which per-invocation limits the cap was sized for. Absent = free. */
  plan?: WorkerPlan;
}

export function opReserve(cap: number): number {
  return Math.min(32, Math.max(8, Math.floor(cap / 8)));
}

/**
 * A fresh ledger for `env` under the given plan.
 *
 * Defaults to the plan this isolate last resolved, so a caller that already
 * refreshed it does not have to pass it again.
 */
export function ledgerFrom(env: unknown, plan: WorkerPlan = currentPlan()): OpLedger {
  return { used: 0, cap: opBudget(env, plan), plan };
}

/**
 * Resolve the instance's plan, then build its ledger.
 *
 * The plan comes from the osler config (`worker.paidPlan`); the read is
 * cached for a minute, so this is cheap after the first call.
 */
export async function planLedger(env: unknown): Promise<OpLedger> {
  const plan = await refreshPlan(env as { CONTENT?: R2Bucket });
  return ledgerFrom(env, plan);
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
  const ceiling = ledger.plan === "paid" ? PAID_LIST_PAGE_CAP : FREE_LIST_PAGE_CAP;
  return Math.max(1, Math.min(ceiling, Math.floor(avail / 4)));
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
export function copyPageSize(ledger: OpLedger, reserve: number, maxPage?: number): number {
  const avail = ledger.cap - reserve - ledger.used;
  if (avail < COPY_PAGE_MIN_COST) return 0;
  const ceiling = maxPage ?? (ledger.plan === "paid" ? PAID_COPY_PAGE_CAP : FREE_COPY_PAGE_CAP);
  return Math.min(ceiling, Math.max(1, Math.floor((avail - 1) / 2)));
}

/**
 * How many files one run may touch.
 *
 * The per-run ceiling is what makes a free instance converge in small steps;
 * a paid instance can afford many more files in one invocation.
 */
export function filesPerRun(ledger: OpLedger, requested: number): number {
  return Math.min(filesPerRunCeiling(ledger), Math.max(1, Math.floor(requested)));
}

/** The most files one run may touch on this plan. */
export function filesPerRunCeiling(ledger: OpLedger): number {
  return ledger.plan === "paid" ? PAID_FILES_PER_RUN : FREE_FILES_PER_RUN;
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
