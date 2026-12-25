// ---------------------------------------------------------------------------
// One table for every limit the instance's plan moves.
//
// `worker.paidPlan` in the instance config is the single switch (see
// worker-plan.ts for how it is read and cached). This module is the only place
// that turns that switch into numbers, so the answer to "what changes on paid?"
// is one file, not a grep.
//
// Two rules hold every number here:
//
//   FREE — comfortably inside Cloudflare's free ceilings, because D1 does not
//   degrade politely when a limit is hit, it hard-fails queries. The free tier
//   is 100K rows WRITTEN per day (billed, so index maintenance counts: a row
//   with two secondary indexes is ~4), 5M rows read per day, and 100K Worker
//   invocations per day. The free column below is sized so the write caps sum
//   to well under 100K logical rows even if every one of them is spent, leaving
//   room for login, sync and content, which are the flows people notice.
//
//   PAID — the paid tier is ~1.6M rows written per day (50M/month) and 25B rows
//   read per month, so the same knobs open by roughly an order of magnitude
//   while their SUM stays inside that budget. Nothing here is set to "the
//   platform maximum": a cap that sits above the account budget protects
//   nothing, because the platform limit is the thing that fails, and it fails
//   for every query rather than shedding one feature.
//
// Anything not listed here was left at its free value on purpose — see
// docs/plan-limits.md for the list and the reason for each.
// ---------------------------------------------------------------------------

import { isPaidPlan } from "./worker-plan";

export interface PlanLimits {
  /** Shared backstop for the pre-auth write surface (guest presence, qstats). */
  unauthWriteDailyCap: number;
  /** Choice-stats reports, logical rows/day. */
  qbankStatsDailyWriteCap: number;
  /** Guest presence upserts, one per device per day. */
  guestPresenceDailyWriteCap: number;
  /** One guest credential's own daily write budget. */
  guestWriteDailyCap: number;
  /** Analytics event rows/day. */
  analyticsDailyWriteCap: number;
  /** Analytics presence (ping) rows/day. */
  analyticsPresenceDailyWriteCap: number;
  /** Analytics js_error rows/day. */
  analyticsJsErrorDailyWriteCap: number;
  /** Per-item question-quality counter rows/day (see question-quality.ts). */
  questionStatsDailyWriteCap: number;
  /** Attempt items + accepted reviews + D1 question-bank answers ingested
   *  per day (POST /v1/attempts, POST /v1/reviews,
   *  POST /v1/question-banks/:id/answer). Each writes its own row plus
   *  derived counters,
   *  so this is the authenticated ingest surface's share of the write budget:
   *  without it one account could spend the whole day's D1 writes through two
   *  routes that carried no meter at all. */
  ingestDailyWriteCap: number;
  /** Per-invocation subrequest ledger for bulk tools and pack copies. */
  opBudget: number;
  /** Multiplier applied to every per-IP and per-user rate-limit bucket. */
  rateMultiplier: number;
  /** Abandoned multipart uploads aborted per cron run. Each abort is two
   *  subrequests, so this is bounded by the invocation's subrequest ceiling,
   *  not by rows. */
  staleUploadAbortLimit: number;
  /** Rows each retention sweep deletes per cron run, per table. The window
   *  itself does not move; only how fast a backlog drains. */
  pruneRowsPerRun: number;
  /** Billed D1 rows one search-index refresh pass may write, across every
   *  dirty category in the sweep. The refresh is incremental (unchanged
   *  documents are not rewritten), so this bounds a first build or a mass
   *  publish, not steady state: a pass that hits the cap stops, stays dirty,
   *  and the next hourly pass writes only the remaining delta. Sized so a
   *  backlog draining every hour cannot eat the day: 3,000 billed rows is
   *  roughly 500 documents (a document insert bills ~5 rows with its indexes
   *  and FTS row), so a 7,800-document first build completes in about 16
   *  hourly passes while leaving the rest of the free day's 100K for login,
   *  sync and content. `SEARCH_ROWS_WRITTEN_PER_PASS` overrides it. */
  searchRowsWrittenPerPass: number;
  /** Billed D1 rows search-index refresh may write in one UTC day, across
   *  every cohort, category and caller (hourly cron and admin reindex
   *  alike), counted in `daily_counters` under `search_refresh`. The
   *  per-pass cap alone does not bound a day: 24 hourly passes at the free
   *  per-pass cap is 72,000 rows, and at the paid per-pass cap 600,000 —
   *  before cohorts multiply it. This is the ceiling that keeps a first
   *  build or a mass publish from spending the day's whole D1 write budget
   *  on the index: four full passes a day, then dirty categories wait for
   *  tomorrow and resume from the delta. */
  searchRowsWrittenPerDay: number;
  /** Billed D1 rows one question-bank backfill apply may write. Same
   *  numbers as the search pass, for the same reason: an apply that
   *  inserts a whole 7,800-question pack in one request bills ~5 rows
   *  per question (~39K, over a third of the free day) and dies on the
   *  subrequest wall part-way, leaving the admin a 500 over a half-done
   *  import. A bounded apply stops partial, reports what remains, and
   *  the next preview/apply writes only the delta (dedupe makes the
   *  resume exact). */
  bankBackfillRowsWrittenPerPass: number;
}

/** Today's numbers, unchanged: an instance that never sets the flag must behave
 *  exactly as it did before the flag existed. */
export const FREE_LIMITS: PlanLimits = {
  unauthWriteDailyCap: 25_000,
  qbankStatsDailyWriteCap: 10_000,
  guestPresenceDailyWriteCap: 4_000,
  guestWriteDailyCap: 3_000,
  analyticsDailyWriteCap: 12_000,
  analyticsPresenceDailyWriteCap: 10_000,
  analyticsJsErrorDailyWriteCap: 2_000,
  // One row per answered item per finished session (~40 for a normal quiz).
  // 20K leaves room for ~500 sessions a day, well past what a free instance
  // does, while the account-wide D1 write ceiling stays intact for sync,
  // login and content.
  questionStatsDailyWriteCap: 20_000,
  // ~150 finished 200-item sessions (or the same volume of reviews) a day —
  // past what a free instance's cohort produces, inside the write budget the
  // telemetry caps above leave for core flows.
  ingestDailyWriteCap: 30_000,
  opBudget: 40,
  rateMultiplier: 1,
  staleUploadAbortLimit: 100,
  pruneRowsPerRun: 500,
  searchRowsWrittenPerPass: 3_000,
  searchRowsWrittenPerDay: 12_000,
  bankBackfillRowsWrittenPerPass: 3_000,
};

/** The same knobs where the plan actually carries the budget. Sum of the daily
 *  caps is 1,230K logical rows counting every cap at face value (several
 *  overlap: the unauth backstop contains qstats and guest presence, and
 *  js_error rows are inside the analytics cap), which stays under the
 *  billed budget even at the 2x
 *  index-maintenance factor the busiest tables carry, against a paid budget of
 *  roughly 1.6M written rows a day. */
export const PAID_LIMITS: PlanLimits = {
  unauthWriteDailyCap: 250_000,
  qbankStatsDailyWriteCap: 100_000,
  guestPresenceDailyWriteCap: 40_000,
  guestWriteDailyCap: 30_000,
  analyticsDailyWriteCap: 120_000,
  analyticsPresenceDailyWriteCap: 100_000,
  analyticsJsErrorDailyWriteCap: 20_000,
  questionStatsDailyWriteCap: 200_000,
  ingestDailyWriteCap: 300_000,
  opBudget: 900,
  rateMultiplier: 2,
  staleUploadAbortLimit: 400,
  pruneRowsPerRun: 2_000,
  searchRowsWrittenPerPass: 25_000,
  searchRowsWrittenPerDay: 100_000,
  bankBackfillRowsWrittenPerPass: 25_000,
};

/** The effective limits for this instance. `isPaidPlan()` is a memory read of
 *  the flag cached once a minute per isolate, and it is false unless the config
 *  says exactly `true` — a missing, null, "true"-as-string or malformed value
 *  all read as free, which is the safe direction: free limits work on a paid
 *  instance, and the reverse is what hard-fails. */
export function planLimits(): PlanLimits {
  return isPaidPlan() ? PAID_LIMITS : FREE_LIMITS;
}

/** "free" or "paid", for anything that shows the operator which column applies. */
export function planName(): "free" | "paid" {
  return isPaidPlan() ? "paid" : "free";
}

/** Every limit the flag moves, as free/paid pairs, for the admin panel and the
 *  docs. Kept beside the table so the two cannot drift. */
export const PLAN_LIMIT_NAMES: Array<{ key: keyof PlanLimits; label: string }> = [
  { key: "unauthWriteDailyCap", label: "Unauthenticated write backstop (rows/day)" },
  { key: "qbankStatsDailyWriteCap", label: "Choice-stats rows/day" },
  { key: "guestPresenceDailyWriteCap", label: "Guest presence rows/day" },
  { key: "guestWriteDailyCap", label: "One guest credential's rows/day" },
  { key: "analyticsDailyWriteCap", label: "Analytics events/day" },
  { key: "analyticsPresenceDailyWriteCap", label: "Analytics presence rows/day" },
  { key: "analyticsJsErrorDailyWriteCap", label: "Analytics error rows/day" },
  { key: "questionStatsDailyWriteCap", label: "Question-quality counter rows/day" },
  { key: "ingestDailyWriteCap", label: "Attempt/review ingest rows/day" },
  { key: "opBudget", label: "Subrequests per bulk run" },
  { key: "rateMultiplier", label: "Rate-limit multiplier" },
  { key: "staleUploadAbortLimit", label: "Abandoned uploads aborted per cron run" },
  { key: "pruneRowsPerRun", label: "Rows pruned per cron run, per table" },
  { key: "searchRowsWrittenPerPass", label: "Search-index rows written per refresh pass" },
  { key: "searchRowsWrittenPerDay", label: "Search-index rows written per day" },
  { key: "bankBackfillRowsWrittenPerPass", label: "Question-bank backfill rows written per apply" },
];
