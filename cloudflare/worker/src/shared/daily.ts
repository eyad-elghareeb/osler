/**
 * The daily write ledger - one counter cache, one date helper, shared.
 *
 * This lives below every seam on purpose. `dailyCounterCache` is read by the
 * analytics ingest *and* by the fetch handler's write caps; if it travelled
 * with analytics, the global daily write cap would become two caps that each
 * allow the full budget, and the only symptom would be a Cloudflare bill.
 * `utcDateString` is called from five seams for the same reason: a second copy
 * is a second definition of "today", which is how a counter silently resets
 * at the wrong hour.
 *
 * Nothing here imports `index.ts`; the only things it needs are `now`,
 * `telemetryDb` and the `Env` type, all of which sit below it.
 */
import type { Env } from "../env";
import { telemetryDb } from "../d1";
import { now } from "../core";

export let dailyCounterCache: Record<string, { day: string; n: number; checkedAt: number }> = {};
export const DAILY_CAP_CACHE_TTL_MS = 60_000;
/** Per-credential counters make this map's key count caller-driven, so it is
 *  bounded: a flood of distinct credentials must not grow isolate memory. A
 *  reset only costs the next check a point read. */
export const DAILY_CAP_CACHE_MAX_KEYS = 500;

/** Returns the UTC date string (YYYY-MM-DD) for the given epoch ms. */
export function utcDateString(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** True while the named counter is under its daily cap. Point-reads the
 *  counter row, cached per isolate; a DB error allows the write (the
 *  per-IP / per-user rate limits still apply). */
export async function dailyWriteCountOk(env: Env, name: string, cap: number): Promise<boolean> {
  return (await dailyWriteCountsOk(env, [[name, cap]]))[0];
}

/** Several cap checks in one statement. The ingest routes charge two or
 *  three budgets for one logical write (analytics events / js_error /
 *  presence, guest presence's per-device + shared + surface counters),
 *  and each check used to be its own sequential point read on a cold
 *  isolate — three subrequests to learn three numbers that live in one
 *  table under one day key. Cache hits answer locally as before; the
 *  misses ride a single `name IN (...)` read. Billed rows are the same
 *  one row per counter either way; what drops is statements and serial
 *  round-trips. A DB error allows the writes, per counter, exactly like
 *  the single check. */
export async function dailyWriteCountsOk(
  env: Env,
  entries: ReadonlyArray<readonly [string, number]>,
): Promise<boolean[]> {
  const t = now();
  const day = utcDateString(t);
  const values = new Map<string, number>();
  const misses: string[] = [];
  for (const [name] of entries) {
    if (values.has(name) || misses.includes(name)) continue;
    const cached = dailyCounterCache[name];
    if (cached && cached.day === day && t - cached.checkedAt < DAILY_CAP_CACHE_TTL_MS) {
      values.set(name, cached.n);
    } else {
      misses.push(name);
    }
  }
  if (misses.length) {
    if (Object.keys(dailyCounterCache).length > DAILY_CAP_CACHE_MAX_KEYS) dailyCounterCache = {};
    try {
      const rows = await telemetryDb(env)
        .prepare(`SELECT name, n FROM daily_counters WHERE day = ? AND name IN (${misses.map(() => "?").join(", ")})`)
        .bind(day, ...misses)
        .all<{ name: string; n: number }>();
      const found = new Map((rows.results ?? []).map((row) => [row.name, Number(row.n) || 0]));
      for (const name of misses) {
        const n = found.get(name) ?? 0;
        dailyCounterCache[name] = { day, n, checkedAt: t };
        values.set(name, n);
      }
    } catch {
      // Fail open per counter: a value the cache already held still
      // judges its cap, a miss allows the write whatever its cap is.
      for (const name of misses) values.set(name, Number.NEGATIVE_INFINITY);
    }
  }
  return entries.map(([name, cap]) => (values.get(name) ?? 0) < cap);
}

/** Optimistically add `delta` to this isolate's cached counter so
 *  rapid-fire ingests don't re-read D1. The durable bump happens in the
 *  same batch that writes the telemetry rows (see the ingest handlers). */
export function bumpCachedDailyCounter(name: string, delta: number): void {
  const cached = dailyCounterCache[name];
  if (cached && cached.day === utcDateString(now())) cached.n += delta;
}

/** Durable counter bump for flows that cannot put it in a batch — the data row
 *  and `daily_counters` live in different D1 bindings on a sharded instance.
 *  Best-effort by contract: a lost bump only under-counts an advisory budget. */
export async function bumpDailyCounter(env: Env, name: string, delta: number, atMs?: number): Promise<void> {
  try {
    await dailyCounterBumpStmt(env, name, delta, atMs).run();
    // The cache only ever holds today; a bump stamped for another day
    // (a caller working to its own clock) must not move today's entry.
    if (atMs == null || utcDateString(atMs) === utcDateString(now())) bumpCachedDailyCounter(name, delta);
  } catch { /* advisory */ }
}

/** Several counter bumps in one batch instead of one statement each.
 *  Same billed rows (one per counter), one subrequest instead of N -
 *  for flows that charge three budgets for one logical write. */
export async function bumpDailyCounters(env: Env, entries: Array<readonly [string, number]>): Promise<void> {
  const live = entries.filter(([, delta]) => delta !== 0);
  if (!live.length) return;
  try {
    await telemetryDb(env).batch(live.map(([name, delta]) => dailyCounterBumpStmt(env, name, delta)));
    for (const [name, delta] of live) bumpCachedDailyCounter(name, delta);
  } catch { /* advisory */ }
}

/** The strict twin, for money reservations: a failed batch THROWS.
 *  reserve-then-check only serializes parallel calls if the reservation
 *  actually landed; the best-effort bump swallowed the failure and the
 *  check then read the old total and passed, degrading the reservation
 *  to check-then-record exactly when the ledger was sick. */
export async function bumpDailyCountersStrict(env: Env, entries: Array<readonly [string, number]>): Promise<void> {
  const live = entries.filter(([, delta]) => delta !== 0);
  if (!live.length) return;
  await telemetryDb(env).batch(live.map(([name, delta]) => dailyCounterBumpStmt(env, name, delta)));
  for (const [name, delta] of live) bumpCachedDailyCounter(name, delta);
}

/** Read today's value of one daily counter. Best-effort by contract, like the
 *  write path: a failed read is zero, and the AI quota check then relies on the
 *  per-request rate limit alone rather than refusing everyone. */
export async function readDailyCounter(env: Env, name: string, atMs?: number): Promise<number> {
  try {
    const row = await telemetryDb(env)
      .prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?")
      .bind(name, utcDateString(atMs ?? now()))
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** Several of today's counters in one statement, in the order asked.
 *  The AI usage screen read five counters sequentially and every
 *  instance-funded allowance check read its two in parallel — five and
 *  two statements for rows that share one table and one day key. The
 *  misses ride a single `name IN (...)` read, like dailyWriteCountsOk;
 *  billed rows are the same one row per counter either way. A failed
 *  read is all zeros, exactly like readDailyCounter per counter. */
export async function readDailyCounters(env: Env, names: readonly string[], atMs?: number): Promise<number[]> {
  if (!names.length) return [];
  try {
    const rows = await telemetryDb(env)
      .prepare(`SELECT name, n FROM daily_counters WHERE day = ? AND name IN (${names.map(() => "?").join(", ")})`)
      .bind(utcDateString(atMs ?? now()), ...names)
      .all<{ name: string; n: number }>();
    const found = new Map((rows.results ?? []).map((row) => [row.name, row.n]));
    return names.map((name) => Number(found.get(name) ?? 0));
  } catch {
    return names.map(() => 0);
  }
}

/** Sum every daily counter whose name starts with `prefix`, over a closed
 *  range of UTC days. This is how the spending caps read the ledger the usage
 *  counting already writes: one source of truth, summed at read time, so the
 *  number an admin sees and the number enforced cannot drift apart. A failed
 *  read is zero, like readDailyCounter: the per-request rate limit still
 *  stands in the way of a runaway. */
export async function sumDailyCounters(
  env: Env,
  namePrefix: string,
  fromDay: string,
  toDay: string,
): Promise<number> {
  try {
    const row = await telemetryDb(env)
      .prepare("SELECT COALESCE(SUM(n), 0) AS n, MIN(n) AS min_n FROM daily_counters WHERE name >= ? AND name < ? AND day >= ? AND day <= ?")
      .bind(namePrefix, `${namePrefix}\uffff`, fromDay, toDay)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** sumDailyCounters grouped by day, in ONE prefix scan. The PK is
 *  (name, day), so every prefix sum visits every retained day-row of every
 *  user under the prefix; asking per day (the admin chart asked 60 times,
 *  readSpend asked twice for today+month where month ⊃ today) multiplies
 *  that scan for numbers one grouped pass already knows. */
export async function sumDailyCountersByDay(
  env: Env,
  namePrefix: string,
  fromDay: string,
  toDay: string,
): Promise<Map<string, number>> {
  try {
    const rows = await telemetryDb(env)
      .prepare("SELECT day, COALESCE(SUM(n), 0) AS n FROM daily_counters WHERE name >= ? AND name < ? AND day >= ? AND day <= ? GROUP BY day")
      .bind(namePrefix, `${namePrefix}\uffff`, fromDay, toDay)
      .all<{ day: string; n: number }>();
    return new Map((rows.results ?? []).map((row) => [row.day, Number(row.n ?? 0)]));
  } catch {
    return new Map();
  }
}

/** Strict variants for money enforcement: a failed read THROWS instead of
 *  reading zero. Fail-open is right for display; for instance-funded caps
 *  a D1 outage silently removed every USD ceiling but the rate limit. */
export async function readDailyCounterStrict(env: Env, name: string, atMs?: number): Promise<number> {
  const row = await telemetryDb(env)
    .prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?")
    .bind(name, utcDateString(atMs ?? now()))
    .first<{ n: number }>();
  if (row && typeof row.n !== "number") throw new Error(`daily counter ${name} is corrupt`);
  const n = Number(row?.n ?? 0);
  if (!Number.isFinite(n) || n < 0) throw new Error(`daily counter ${name} is corrupt`);
  return n;
}

/** readDailyCounters for money enforcement: one statement, and a
 *  corrupt row among them throws naming its counter, exactly as the
 *  per-counter strict read did — a failed or corrupt read must never
 *  read as zero allowance spent. */
export async function readDailyCountersStrict(env: Env, names: readonly string[], atMs?: number): Promise<number[]> {
  if (!names.length) return [];
  const rows = await telemetryDb(env)
    .prepare(`SELECT name, n FROM daily_counters WHERE day = ? AND name IN (${names.map(() => "?").join(", ")})`)
    .bind(utcDateString(atMs ?? now()), ...names)
    .all<{ name: string; n: number }>();
  const found = new Map((rows.results ?? []).map((row) => [row.name, row.n]));
  return names.map((name) => {
    const raw = found.get(name);
    if (raw !== undefined && typeof raw !== "number") throw new Error(`daily counter ${name} is corrupt`);
    const n = Number(raw ?? 0);
    if (!Number.isFinite(n) || n < 0) throw new Error(`daily counter ${name} is corrupt`);
    return n;
  });
}

export async function sumDailyCountersByDayStrict(
  env: Env, namePrefix: string, fromDay: string, toDay: string,
): Promise<Map<string, number>> {
  const rows = await telemetryDb(env)
    .prepare("SELECT day, COALESCE(SUM(n), 0) AS n, MIN(n) AS min_n FROM daily_counters WHERE name >= ? AND name < ? AND day >= ? AND day <= ? GROUP BY day")
    .bind(namePrefix, `${namePrefix}\uffff`, fromDay, toDay)
    .all<{ day: string; n: number; min_n: number }>();
  const map = new Map<string, number>();
  for (const row of rows.results ?? []) {
    const n = Number(row.n ?? 0);
    if (!Number.isFinite(n) || n < 0 || typeof row.min_n !== "number" || row.min_n < 0) {
      throw new Error("daily counter sum is corrupt");
    }
    map.set(row.day, n);
  }
  return map;
}

/** sumDailyCountersByDay plus one named counter on one day in the
 *  range, in the same statement. readSpend paid the month prefix scan
 *  AND a point read for the student's own row — a row the scan already
 *  visits, since the student's counter sits under the prefix — on
 *  every instance-funded AI call (chat, assistant, decisions) and
 *  every spend-status read. The named value rides the grouped scan as
 *  a MAX over the one matching row (the PK makes it at most one), so
 *  it answers exactly what the point read did, corrupt text included.
 *  A failed read is an empty map and zero, like the two reads it
 *  replaces failing on the same table. */
export interface DailyByDayWithName {
  byDay: Map<string, number>;
  named: number;
}

async function queryDailyByDayWithName(
  env: Env, namePrefix: string, fromDay: string, toDay: string, name: string, namedDay: string,
): Promise<Array<{ day: string; n: number; min_n: number; named_raw: unknown }>> {
  const rows = await telemetryDb(env)
    .prepare(
      `SELECT day, COALESCE(SUM(n), 0) AS n, MIN(n) AS min_n,
              MAX(CASE WHEN name = ? AND day = ? THEN n END) AS named_raw
       FROM daily_counters WHERE name >= ? AND name < ? AND day >= ? AND day <= ? GROUP BY day`,
    )
    .bind(name, namedDay, namePrefix, `${namePrefix}\uffff`, fromDay, toDay)
    .all<{ day: string; n: number; min_n: number; named_raw: unknown }>();
  return rows.results ?? [];
}

export async function sumDailyCountersByDayWithName(
  env: Env, namePrefix: string, fromDay: string, toDay: string, name: string, namedDay: string,
): Promise<DailyByDayWithName> {
  try {
    const rows = await queryDailyByDayWithName(env, namePrefix, fromDay, toDay, name, namedDay);
    const byDay = new Map(rows.map((row) => [row.day, Number(row.n ?? 0)]));
    const namedRow = rows.find((row) => row.day === namedDay);
    return { byDay, named: Number(namedRow?.named_raw ?? 0) };
  } catch {
    return { byDay: new Map(), named: 0 };
  }
}

/** The strict twin, for money enforcement: a corrupt row in the scan
 *  throws like sumDailyCountersByDayStrict, and a corrupt named row
 *  throws naming its counter, like the strict point read did — the
 *  MIN(n) alone would hide a text value behind numeric neighbours. */
export async function sumDailyCountersByDayWithNameStrict(
  env: Env, namePrefix: string, fromDay: string, toDay: string, name: string, namedDay: string,
): Promise<DailyByDayWithName> {
  const rows = await queryDailyByDayWithName(env, namePrefix, fromDay, toDay, name, namedDay);
  const byDay = new Map<string, number>();
  let named = 0;
  for (const row of rows) {
    const n = Number(row.n ?? 0);
    if (!Number.isFinite(n) || n < 0 || typeof row.min_n !== "number" || row.min_n < 0) {
      throw new Error("daily counter sum is corrupt");
    }
    byDay.set(row.day, n);
    if (row.day === namedDay && row.named_raw != null) {
      if (typeof row.named_raw !== "number" || !Number.isFinite(row.named_raw) || row.named_raw < 0) {
        throw new Error(`daily counter ${name} is corrupt`);
      }
      named = row.named_raw;
    }
  }
  return { byDay, named };
}

/** Several prefixes grouped by day in ONE statement. The admin usage
 *  chart scanned the cost prefix and the token prefix as two grouped
 *  statements over the same table and window; each prefix now sums
 *  through its own CASE in a single scan of both ranges, and a day
 *  with no rows under a prefix stays absent from that prefix's map,
 *  exactly as its own scan answered. A failed read is empty maps. */
export async function sumDailyCounterPrefixesByDay(
  env: Env, namePrefixes: readonly string[], fromDay: string, toDay: string,
): Promise<Array<Map<string, number>>> {
  if (!namePrefixes.length) return [];
  const sums = namePrefixes.map((_, i) =>
    `COALESCE(SUM(CASE WHEN name >= ? AND name < ? THEN n ELSE 0 END), 0) AS n${i}, ` +
    `SUM(CASE WHEN name >= ? AND name < ? THEN 1 ELSE 0 END) AS c${i}`).join(", ");
  const ranges = namePrefixes.map(() => "(name >= ? AND name < ?)").join(" OR ");
  const bounds = namePrefixes.flatMap((prefix) => [prefix, `${prefix}\uffff`]);
  // The sums interleave each prefix's value and count CASEs, so their
  // binds repeat each prefix's bounds twice before the ranges' once.
  const sumBounds = namePrefixes.flatMap((prefix) => [prefix, `${prefix}\uffff`, prefix, `${prefix}\uffff`]);
  try {
    const rows = await telemetryDb(env)
      .prepare(`SELECT day, ${sums} FROM daily_counters WHERE (${ranges}) AND day >= ? AND day <= ? GROUP BY day`)
      .bind(...sumBounds, ...bounds, fromDay, toDay)
      .all<Record<string, unknown>>();
    const maps = namePrefixes.map(() => new Map<string, number>());
    for (const row of rows.results ?? []) {
      namePrefixes.forEach((_, i) => {
        if (Number(row[`c${i}`] ?? 0) > 0) maps[i].set(String(row.day), Number(row[`n${i}`] ?? 0));
      });
    }
    return maps;
  } catch {
    return namePrefixes.map(() => new Map());
  }
}

export async function sumDailyCountersStrict(
  env: Env, namePrefix: string, fromDay: string, toDay: string,
): Promise<number> {
  const row = await telemetryDb(env)
    .prepare("SELECT COALESCE(SUM(n), 0) AS n, MIN(n) AS min_n FROM daily_counters WHERE name >= ? AND name < ? AND day >= ? AND day <= ?")
    .bind(namePrefix, `${namePrefix}\uffff`, fromDay, toDay)
    .first<{ n: number; min_n: number | null }>();
  const n = Number(row?.n ?? 0);
  // A negative row offset by a positive one is still corruption.
  if (!Number.isFinite(n) || n < 0 || (row?.min_n != null && Number(row.min_n) < 0)) throw new Error("daily counter sum is corrupt");
  return n;
}

/** SQL fragment appending a `delta` to the named counter's today-row —
 *  pushed into the ingest batch itself so no extra round-trip is needed. */
export function dailyCounterBumpStmt(env: Env, name: string, delta: number, atMs?: number): D1PreparedStatement {
  return telemetryDb(env).prepare(
    "INSERT INTO daily_counters (name, day, n) VALUES (?, ?, MAX(0, ?)) ON CONFLICT(name, day) DO UPDATE SET n = MAX(0, n + ?)"
  ).bind(name, utcDateString(atMs ?? now()), delta, delta);
}

/** Aggregate AI counters (phase A dual-write, phase B reconcile+reads).
 *  Names sit OUTSIDE the per-user prefix ranges so prefix scans never
 *  double-count them. */
export const AI_AGG_COST_COUNTER = "ai_agg_cost_micros_inst";
export const AI_AGG_TOKENS_COUNTER = "ai_agg_tokens_inst";
export const AI_AGG_VOICE_COUNTER = "ai_agg_voice_micros_inst";
export const AI_AGGREGATE_COUNTERS: ReadonlyArray<{ name: string; prefix: string }> = [
  { name: AI_AGG_COST_COUNTER, prefix: "ai_cost_micros_inst:" },
  { name: AI_AGG_TOKENS_COUNTER, prefix: "ai_tokens_inst:" },
  { name: AI_AGG_VOICE_COUNTER, prefix: "ai_voice_micros_inst:" },
];

/** Phase B1: reconcile closed days' aggregate rows from the per-user
 *  truth. Today is never touched (dual-write owns it; old isolates during
 *  rollout write per-user only). Marker in analytics_job_state makes the
 *  steady state one read/hour and ~6 writes/day; first run backfills 40
 *  closed days. Self-healing for version-skipping instances. Reads switch
 *  to aggregates only in B2, after this has run on an instance. */
export async function reconcileAiAggregateCounters(
  env: Env,
  atMs: number = now(),
  // The cron already reads this marker in the same statement as the
  // rollup marker (cleanupStale); undefined means read it here, null
  // means the caller read and there was no row.
  knownMarker?: string | null,
): Promise<{ fromDay: string; toDay: string } | null> {
  try {
    const db = telemetryDb(env);
    const yesterday = utcDateString(atMs - 86_400_000);
    const floor = utcDateString(atMs - 40 * 86_400_000);
    const markerValue = knownMarker !== undefined
      ? knownMarker
      : (await db.prepare("SELECT value FROM analytics_job_state WHERE name = ?")
        .bind("ai_agg_reconcile").first<{ value: string }>().catch(() => null))?.value;
    const marker = markerValue && /^\d{4}-\d{2}-\d{2}$/.test(markerValue) && markerValue <= yesterday
      ? markerValue : null;
    let fromDay = floor;
    if (marker) {
      const next = utcDateString(Date.parse(`${marker}T00:00:00Z`) + 86_400_000);
      fromDay = next > floor ? next : floor;
    }
    if (fromDay > yesterday) return null;
    const statements = [
      db.prepare("DELETE FROM daily_counters WHERE name IN (?, ?, ?) AND day >= ? AND day <= ?")
        .bind(AI_AGG_COST_COUNTER, AI_AGG_TOKENS_COUNTER, AI_AGG_VOICE_COUNTER, fromDay, yesterday),
      ...AI_AGGREGATE_COUNTERS.map(({ name, prefix }) =>
        db.prepare(
          "INSERT INTO daily_counters (name, day, n) SELECT ?, day, SUM(n) FROM daily_counters WHERE name >= ? AND name < ? AND day >= ? AND day <= ? GROUP BY day ON CONFLICT(name, day) DO UPDATE SET n = excluded.n",
        ).bind(name, prefix, `${prefix}\uffff`, fromDay, yesterday)),
      db.prepare("INSERT INTO analytics_job_state (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind("ai_agg_reconcile", yesterday, atMs),
    ];
    await db.batch(statements);
    return { fromDay, toDay: yesterday };
  } catch (error) {
    console.error("ai aggregate reconcile failed", error);
    return null;
  }
}
