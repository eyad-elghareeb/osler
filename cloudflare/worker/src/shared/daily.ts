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
      .prepare("SELECT COALESCE(SUM(n), 0) AS n FROM daily_counters WHERE name >= ? AND name < ? AND day >= ? AND day <= ?")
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

/** SQL fragment appending a `delta` to the named counter's today-row —
 *  pushed into the ingest batch itself so no extra round-trip is needed. */
export function dailyCounterBumpStmt(env: Env, name: string, delta: number, atMs?: number): D1PreparedStatement {
  return telemetryDb(env).prepare(
    "INSERT INTO daily_counters (name, day, n) VALUES (?, ?, ?) ON CONFLICT(name, day) DO UPDATE SET n = n + excluded.n"
  ).bind(name, utcDateString(atMs ?? now()), delta);
}
