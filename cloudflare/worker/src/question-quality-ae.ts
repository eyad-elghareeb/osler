/**
 * Learning Analytics Engine — the optional event stream for per-item learning
 * data (slice 2 of the analytics plan).
 *
 * WHY A SEPARATE DATASET
 * A data point has exactly ONE index, and `osler_telemetry` already spends its
 * index on the session id (the visitor panels count `count(DISTINCT index1)`
 * on it). Learning points need the index for `pack:<uid>` / `exam:<id>` so a
 * pack's items can be grouped in one query, so they go to their own dataset and
 * binding (`LEARNING_AE` → `osler_learning`).
 *
 * WHY EVERY POINT CARRIES `inst`
 * An Analytics Engine dataset is per Cloudflare ACCOUNT, not per instance. Two
 * Osler instances on one account would otherwise pour into the same series and
 * an admin would read another school's numbers. Every point carries the
 * instance tag in blob1 and every read filters on it. A blob filter scans
 * rather than seeks; that is acceptable because AE bills per query, not per row
 * scanned.
 *
 * WHAT THIS IS FOR (and what it is NOT for)
 * D1 stays authoritative for everything state-shaped — per-student records,
 * cohorts, answer keys, and the permanent per-item rollups written by
 * question-quality-ingest.ts. AE adds what D1 cannot afford: the real timing
 * distribution per item (p50/p90), and a 90-day window of per-answer detail
 * that can be sliced by cohort. Difficulty, discrimination and distractor
 * uptake keep working with this whole module absent, which is why the flag is
 * off by default and every read here returns null on ANY problem.
 *
 * LIMITS THIS MODULE ENFORCES (Cloudflare, current docs)
 *   • 250 data points per Worker invocation — hard cap, and the reason no bulk
 *     sweep may ever write here (a deadline sweep grading a hall of attempts
 *     would exceed it). Only explicit session ends and single manual grades.
 *   • 100k data points/day on Workers Free (10M/month paid). A daily counter
 *     switches to deterministic sampling at 70% of the ceiling.
 *   • 1 index ≤96 bytes, ≤20 blobs, ≤16KB of blobs per point.
 */

import { readConfigForRequest } from "./caching";

export interface LearningAeEnv {
  LEARNING_AE?: AnalyticsEngineDataset;
  CONTENT?: R2Bucket;
  CONFIG_CACHE?: KVNamespace;
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  WORKER_URL?: string;
  ALLOWED_ORIGIN?: string;
}

export const LEARNING_DATASET_DEFAULT = "osler_learning";

/** Cloudflare's documented per-invocation ceiling. Writing more in one request
 *  fails the whole call, so the writer stops at this number. */
export const AE_MAX_POINTS_PER_INVOCATION = 250;

/** Share of the daily point budget at which deterministic sampling starts, so
 *  an instance degrades to fewer samples instead of losing writes outright. */
export const AE_SAMPLE_AT_RATIO = 0.7;

const AE_SQL_URL = "https://api.cloudflare.com/client/v4/accounts/{account}/analytics_engine/sql";
const QUERY_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 30_000;

/** One learning event. Field names are the vocabulary, not the storage layout;
 *  `toDataPoint` maps them onto the blob/double columns below. */
export interface LearningPoint {
  kind: "study.answer" | "study.session_end" | "exam.item_settled" | "exam.submit";
  /** Index value: `pack:<uid>` or `exam:<id>`. */
  index: string;
  pack?: string;
  item?: string;
  /** Chosen option index, or the verdict word for written items. */
  chosen?: string;
  /** qbank | exam. */
  source?: string;
  /** tutor | timed. */
  mode?: string;
  /** Free-form small label (verdict, grading path). Never PII. */
  extra?: string;
  correct?: number;
  ms?: number;
  revealed?: number;
}

/* ── Column layout (must stay in step with the read queries below) ──────
 * blobs:   blob1 inst · blob2 pack · blob3 item · blob4 chosen
 *          blob5 source · blob6 mode · blob7 extra
 * doubles: double1 kind code · double2 correct(0/1) · double3 ms
 *          double4 revealed(0/1)
 * index1: the pack/exam key
 * The event kind is a numeric code in double1 rather than a blob so the common
 * filter stays numeric and every query reads the same column.
 */
const KIND_CODES: Record<LearningPoint["kind"], number> = {
  "study.answer": 1,
  "study.session_end": 2,
  "exam.item_settled": 3,
  "exam.submit": 4,
};

/** The instance tag stored in blob1. Derived from the instance's own configured
 *  origin, so two instances never collide and no new config key is required.
 *  Falls back to a stable placeholder rather than an empty string, because an
 *  empty filter would match every instance on the account. */
export function instanceTag(env: LearningAeEnv): string {
  const raw = env.WORKER_URL || env.ALLOWED_ORIGIN || "";
  try {
    const host = new URL(raw).hostname;
    if (host) return host.slice(0, 96);
  } catch { /* not a URL: fall through */ }
  return raw ? raw.slice(0, 96) : "unconfigured";
}

/** Pure flag predicate, so the decision is testable without a Worker env.
 *  Anything but the exact string "ae" is OFF — a boolean true, a typo, or a
 *  missing key must never start writes on an instance that did not opt in. */
export function learningFlagOn(value: unknown): boolean {
  return value === "ae";
}

/** `worker.analytics.learning === "ae"` in the admin config. Anything else —
 *  including a missing key, a boolean true, or a typo — means OFF, so a
 *  misconfiguration can never start writing. */
export async function learningAeEnabled(env: LearningAeEnv): Promise<boolean> {
  if (!env.LEARNING_AE) return false;
  try {
    const cfg = await readConfigForRequest<{ worker?: { analytics?: { learning?: unknown } } }>(env);
    return learningFlagOn(cfg?.worker?.analytics?.learning);
  } catch {
    return false;
  }
}

/** True when reads are possible: the binding, an account id and a read token.
 *  Deliberately independent of the write flag — an operator may want to stop
 *  writing while still reading what is already there. */
async function aeReadable(env: LearningAeEnv): Promise<boolean> {
  if (!env.LEARNING_AE || !env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) return false;
  return learningAeEnabled(env);
}

/* ── Write path ──────────────────────────────────────────────────────── */

export interface WriteResult {
  written: number;
  /** Points dropped because the invocation ceiling or the sampling cut hit. */
  dropped: number;
  reason?: "flag_off" | "no_binding" | "over_ceiling" | "sampled" | "error";
}

/**
 * Write learning points. NEVER throws and never blocks a student's request:
 * telemetry must not be able to fail a session end or an exam submit.
 *
 * `sampleInterval` > 1 marks the points as sampled, so reads multiply by
 * `_sample_interval` and counts stay unbiased.
 */
export function writeLearningPoints(
  env: LearningAeEnv,
  inst: string,
  points: readonly LearningPoint[],
  opts: { sampleInterval?: number } = {},
): WriteResult {
  const ds = env.LEARNING_AE;
  if (!ds) return { written: 0, dropped: points.length, reason: "no_binding" };
  if (!points.length) return { written: 0, dropped: 0 };
  const sampleInterval = Math.max(1, Math.round(opts.sampleInterval ?? 1));
  const take = points.slice(0, AE_MAX_POINTS_PER_INVOCATION);
  let written = 0;
  try {
    for (const p of take) {
      ds.writeDataPoint({
        blobs: [
          inst,
          p.pack ?? "",
          p.item ?? "",
          p.chosen ?? "",
          p.source ?? "",
          p.mode ?? "",
          p.extra ?? "",
        ],
        doubles: [KIND_CODES[p.kind] ?? 0, p.correct ?? 0, p.ms ?? 0, p.revealed ?? 0],
        indexes: [p.index],
      });
      written += 1;
    }
  } catch {
    // A malformed point or a binding failure: report what landed, drop the rest.
    return { written, dropped: take.length - written, reason: "error" };
  }
  const dropped = points.length - written;
  return { written, dropped, reason: dropped > 0 ? "over_ceiling" : undefined };
}

/** Deterministic sampling: keep every Nth point. Used once the daily point
 *  budget is 70% spent, so an instance loses resolution instead of losing
 *  writes. Reads weight by _sample_interval, so totals stay unbiased. */
export function samplePoints<T>(points: readonly T[], interval: number): T[] {
  const n = Math.max(1, Math.round(interval));
  if (n <= 1) return [...points];
  return points.filter((_, i) => i % n === 0);
}

/** Points for one finished session's items. Server-side only: the ingest path
 *  already has per-item correctness from the answer key, so slice 2 needs no
 *  client change at all. */
export function sessionPoints(
  packUid: string,
  items: ReadonlyArray<{ itemId: string; correct: boolean; answered: boolean; choice: number | null; ms: number | null; revealed: boolean; flagged: boolean }>,
  opts: { mode?: string; source?: string } = {},
): LearningPoint[] {
  if (!packUid) return [];
  const index = `pack:${packUid}`.slice(0, 96);
  return items.map((item) => ({
    kind: "study.answer" as const,
    index,
    pack: packUid,
    item: item.itemId,
    chosen: item.choice != null ? String(item.choice) : "",
    source: opts.source ?? "qbank",
    mode: opts.mode ?? "",
    extra: item.flagged ? "flagged" : "",
    correct: item.answered && item.correct ? 1 : 0,
    ms: item.ms ?? 0,
    revealed: item.revealed ? 1 : 0,
  }));
}

/* ── Read path ───────────────────────────────────────────────────────── */

type Row = Record<string, unknown>;
const queryCache = new Map<string, { at: number; rows: Row[] | null }>();

async function aeQuery(env: LearningAeEnv, sql: string): Promise<Row[] | null> {
  if (!(await aeReadable(env))) return null;
  const cached = queryCache.get(sql);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.rows;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), QUERY_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(AE_SQL_URL.replace("{account}", env.CF_ACCOUNT_ID!), {
        method: "POST",
        headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, "content-type": "text/plain" },
        body: sql,
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      queryCache.set(sql, { at: Date.now(), rows: null });
      return null;
    }
    const body = (await res.json()) as { data?: Row[] };
    const rows = Array.isArray(body?.data) ? body.data : [];
    queryCache.set(sql, { at: Date.now(), rows });
    return rows;
  } catch {
    queryCache.set(sql, { at: Date.now(), rows: null });
    return null;
  }
}

/** Test seam. */
export function resetLearningAeCache(): void {
  queryCache.clear();
}

const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;
const DATASET = LEARNING_DATASET_DEFAULT;

export interface ItemTiming {
  p50Ms: number | null;
  p90Ms: number | null;
  /** Weighted sample count behind the quantiles. */
  samples: number;
}

/**
 * Real timing distribution per item for one pack, from the last `days`.
 * Returns null when AE cannot answer (flag off, no binding, no token, HTTP
 * error, timeout) so the caller falls back to the D1 mean.
 *
 * ONE query for the whole pack — grouping by item in AE costs the same as one
 * item, and a per-item query would burn the free 10k/day query budget.
 */
export async function aeItemTiming(
  env: LearningAeEnv,
  opts: { inst: string; pack: string; days?: number },
): Promise<Map<string, ItemTiming> | null> {
  const days = Math.max(1, Math.min(90, opts.days ?? 30));
  const since = Math.floor((Date.now() - days * 86_400_000) / 1000);
  const rows = await aeQuery(
    env,
    `SELECT blob3 AS item,
        quantileExactWeighted(0.5)(double3, _sample_interval) AS p50,
        quantileExactWeighted(0.9)(double3, _sample_interval) AS p90,
        SUM(_sample_interval) AS n
      FROM ${DATASET}
      WHERE timestamp >= toDateTime(${since})
        AND blob1 = ${sqlString(opts.inst)}
        AND blob2 = ${sqlString(opts.pack)}
        AND double1 = ${KIND_CODES["study.answer"]}
        AND double3 > 0
        AND blob3 != ''
      GROUP BY blob3
      LIMIT 5000`,
  );
  if (!rows) return null;
  const out = new Map<string, ItemTiming>();
  for (const row of rows) {
    const item = typeof row.item === "string" ? row.item : "";
    if (!item) continue;
    const p50 = Number(row.p50);
    const p90 = Number(row.p90);
    const n = Number(row.n);
    out.set(item, {
      p50Ms: Number.isFinite(p50) && p50 > 0 ? Math.round(p50) : null,
      p90Ms: Number.isFinite(p90) && p90 > 0 ? Math.round(p90) : null,
      samples: Number.isFinite(n) ? n : 0,
    });
  }
  return out;
}

/** Weighted answer count per item in the last `days` — the freshness signal the
 *  panel shows when AE is live ("answers in the last 24h" vs the D1 rollup). */
export async function aeAnswersSince(
  env: LearningAeEnv,
  opts: { inst: string; pack: string; hours?: number },
): Promise<Map<string, number> | null> {
  const hours = Math.max(1, Math.min(24 * 90, opts.hours ?? 24));
  const since = Math.floor((Date.now() - hours * 3_600_000) / 1000);
  const rows = await aeQuery(
    env,
    `SELECT blob3 AS item, SUM(_sample_interval) AS n
      FROM ${DATASET}
      WHERE timestamp >= toDateTime(${since})
        AND blob1 = ${sqlString(opts.inst)}
        AND blob2 = ${sqlString(opts.pack)}
        AND double1 = ${KIND_CODES["study.answer"]}
        AND blob3 != ''
      GROUP BY blob3
      LIMIT 5000`,
  );
  if (!rows) return null;
  const out = new Map<string, number>();
  for (const row of rows) {
    const item = typeof row.item === "string" ? row.item : "";
    const n = Number(row.n);
    if (item && Number.isFinite(n)) out.set(item, n);
  }
  return out;
}
