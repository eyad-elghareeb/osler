import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAnalyticsIngest } from "../analytics";
import { refreshQuestionStatsCache } from "../cron";
import { ensureShardSchema } from "../d1";
import { dailyCounterCache } from "../shared/daily";

/**
 * Efficiency round: statement folds on the three paths that scale with
 * batch size instead of with work done.
 *
 * Measured on local D1 (real schema, warm isolate) before the folds:
 *  - a full 50-event analytics batch sent 54 statements (one INSERT per
 *    event in the batch, plus presence, two counter bumps and the cap
 *    read); after, the events ride one json_each INSERT per counter
 *    class and the same batch sends 5.
 *  - the qstats cron refresh recomputing 100 changed packs sent 204
 *    statements (a SELECT and an upsert per pack, sequentially — at the
 *    500-pack cap that is 1,000 subrequests in one invocation, past the
 *    free-plan wall, so the pass died and the watermark never advanced);
 *    after, chunked IN reads + multi-row upserts send 18.
 *  - deleting one 40-document search chunk sent 80 statements (a DELETE
 *    per document per table); after, two IN-list deletes.
 *
 * Rows read/written are the same rows in every case — D1 bills those,
 * not statements — what drops is statement/subrequest count and the
 * serial round-trips, which is what the free-plan invocation wall and
 * the cron's convergence actually bind on.
 */

const db = () => (testEnv as any).DB as D1Database;
const log = { info: () => {}, warn: () => {}, error: () => {}, requestId: "test", startedAt: 0 };

/** Wrap the real D1, counting executed statements and billed rows. */
function countingDb() {
  const real = db();
  const bound = new WeakMap<object, unknown>();
  let statements = 0;
  let rowsRead = 0;
  let rowsWritten = 0;
  const count = (result: any) => {
    rowsRead += Number(result?.meta?.rows_read ?? 0);
    rowsWritten += Number(result?.meta?.rows_written ?? 0);
    return result;
  };
  const wrapBound = (stmt: any) => {
    const wrapped = {
      async first(...args: any[]) { statements += 1; return count(await stmt.first(...args)); },
      async all(...args: any[]) { statements += 1; return count(await stmt.all(...args)); },
      async run(...args: any[]) { statements += 1; return count(await stmt.run(...args)); },
    };
    bound.set(wrapped, stmt);
    return wrapped;
  };
  const fake = {
    prepare(sql: string) {
      const stmt: any = real.prepare(sql);
      return {
        bind(...binds: any[]) { return wrapBound(stmt.bind(...binds)); },
        async first(...args: any[]) { statements += 1; return count(await stmt.first(...args)); },
        async all(...args: any[]) { statements += 1; return count(await stmt.all(...args)); },
        async run(...args: any[]) { statements += 1; return count(await stmt.run(...args)); },
      };
    },
    async batch(stmts: any[]) {
      statements += stmts.length;
      const results = await real.batch(stmts.map((s) => (bound.get(s) as any) ?? s));
      for (const result of results as any[]) count(result);
      return results;
    },
  };
  return {
    fake: fake as unknown as D1Database,
    statements: () => statements,
    read: () => rowsRead,
    written: () => rowsWritten,
  };
}

beforeAll(async () => {
  // Warm the per-isolate schema probes so metered runs count only the
  // work itself, not the one-time sqlite_master checks.
  await ensureShardSchema({ DB: db() } as any, "telemetry");
});

describe("analytics ingest folds events into one insert per class", () => {
  beforeEach(async () => {
    for (const key of Object.keys(dailyCounterCache)) delete dailyCounterCache[key];
    await db().prepare("DELETE FROM analytics_events WHERE session_id = 'eff-tab'").run();
    await db().prepare("DELETE FROM analytics_presence WHERE session_id = 'eff-tab'").run();
    await db().prepare("DELETE FROM daily_counters WHERE name IN ('analytics', 'analytics_js_error', 'analytics_presence')").run();
  });

  const batch = (n: number) => ({
    sessionId: "eff-tab",
    events: Array.from({ length: n }, (_, i) => ({
      type: "page_view",
      path: `/p/${i}`,
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    })),
  });
  const post = (env: any, body: unknown) => handleAnalyticsIngest(
    new Request("https://app.example/v1/analytics/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    "https://app.example",
    log as any,
  );

  it("a full 50-event batch stores every event in a handful of statements", async () => {
    const meter = countingDb();
    const res = await post({ DB: meter.fake }, batch(50));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, accepted: 50 });
    const stored = await db().prepare(
      "SELECT COUNT(*) AS n FROM analytics_events WHERE session_id = 'eff-tab'",
    ).first<{ n: number }>();
    expect(stored?.n).toBe(50);
    // 1 cap read + 1 json_each insert + its counter bump + presence
    // + the presence counter. Before the fold: 54.
    expect(meter.statements()).toBe(5);

    // A re-delivered batch is still ignored row for row (INSERT OR
    // IGNORE), and presence throttling is
    // untouched: nothing new is stored. The reply and the daily write
    // counters must say so too — a replay the client re-queued after a
    // lost response used to report accepted: 50 and charge the
    // analytics cap a second time for rows D1 never wrote, so retries
    // alone could shed later real events.
    const replay = await post({ DB: db() }, batch(50));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ ok: true, accepted: 0 });
    const after = await db().prepare(
      "SELECT COUNT(*) AS n FROM analytics_events WHERE session_id = 'eff-tab'",
    ).first<{ n: number }>();
    expect(after?.n).toBe(50);
    const counter = await db().prepare(
      "SELECT n FROM daily_counters WHERE name = 'analytics'",
    ).first<{ n: number }>();
    expect(counter?.n).toBe(50);
  });

  it("a partial replay charges only the rows that land, per class", async () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const mixed = {
      sessionId: "eff-tab",
      events: [
        { type: "js_error", path: "/qbank", detail: { message: "boom" }, id: id(101) },
        { type: "page_view", path: "/home", id: id(102) },
        { type: "js_error", path: "/qbank", detail: { message: "bang" }, id: id(103) },
      ],
    };
    const counters = async () => {
      const rows = await db().prepare(
        "SELECT name, n FROM daily_counters WHERE name IN ('analytics', 'analytics_js_error') ORDER BY name",
      ).all<{ name: string; n: number }>();
      return Object.fromEntries((rows.results ?? []).map((r) => [r.name, r.n]));
    };

    const first = await post({ DB: db() }, mixed);
    expect(await first.json()).toMatchObject({ ok: true, accepted: 3 });
    expect(await counters()).toEqual({ analytics: 3, analytics_js_error: 2 });

    const replay = await post({ DB: db() }, mixed);
    expect(await replay.json()).toMatchObject({ ok: true, accepted: 0 });
    expect(await counters()).toEqual({ analytics: 3, analytics_js_error: 2 });

    // One stored id, one new measurement, one new error: only the two
    // new rows are accepted and charged, each to its own counter.
    const partial = await post({ DB: db() }, {
      sessionId: "eff-tab",
      events: [
        { type: "page_view", path: "/home", id: id(102) },
        { type: "web_vital", path: "/learn", metric: "LCP", value: 123.5, id: id(104) },
        { type: "js_error", path: "/learn", detail: { message: "new" }, id: id(105) },
      ],
    });
    expect(await partial.json()).toMatchObject({ ok: true, accepted: 2 });
    expect(await counters()).toEqual({ analytics: 5, analytics_js_error: 3 });

    // The same new id twice in one batch lands once.
    const dup = await post({ DB: db() }, {
      sessionId: "eff-tab",
      events: [
        { type: "page_view", path: "/first", id: id(106) },
        { type: "page_view", path: "/second", id: id(106) },
      ],
    });
    expect(await dup.json()).toMatchObject({ ok: true, accepted: 1 });
    expect(await counters()).toEqual({ analytics: 6, analytics_js_error: 3 });
    const stored = await db().prepare(
      "SELECT path FROM analytics_events WHERE id = ?",
    ).bind(id(106)).first<{ path: string }>();
    expect(stored?.path).toBe("/first");
    // The json_each form preserves column types: a fractional vital
    // stays fractional, absent fields stay NULL.
    const vital = await db().prepare(
      "SELECT metric_name, value, detail FROM analytics_events WHERE id = ?",
    ).bind(id(104)).first<{ metric_name: string; value: number; detail: string | null }>();
    expect(vital).toEqual({ metric_name: "LCP", value: 123.5, detail: null });
  });
});

describe("qstats cron refresh chunks its per-pack work", () => {
  const T0 = 1_700_000_000_000;
  beforeEach(async () => {
    await db().prepare("DELETE FROM question_choice_stats WHERE uid LIKE 'eff-pack-%'").run();
    await db().prepare("DELETE FROM question_choice_stats_cache WHERE uid LIKE 'eff-pack-%'").run();
    await db().prepare("DELETE FROM analytics_job_state WHERE name = 'qstats_cache_refresh'").run();
  });

  it("100 changed packs recompute in chunked statements, same cache rows", async () => {
    const rows: string[] = [];
    for (let p = 0; p < 100; p++) {
      for (let q = 0; q < 5; q++) {
        for (let c = 0; c < 4; c++) rows.push(`('eff-pack-${p}','q${q}',${c},4,10,${T0})`);
      }
    }
    for (let i = 0; i < rows.length; i += 400) {
      await db().prepare(
        `INSERT INTO question_choice_stats (uid, qid, choice, options_count, count, updated_at) VALUES ${rows.slice(i, i + 400).join(",")}`,
      ).run();
    }

    const meter = countingDb();
    await refreshQuestionStatsCache({ DB: meter.fake } as any);

    const cached = await db().prepare(
      "SELECT COUNT(*) AS n FROM question_choice_stats_cache WHERE uid LIKE 'eff-pack-%'",
    ).first<{ n: number }>();
    expect(cached?.n).toBe(100);
    const one = await db().prepare(
      "SELECT stats, percentages, source_max_updated FROM question_choice_stats_cache WHERE uid = 'eff-pack-7'",
    ).first<{ stats: string; percentages: string; source_max_updated: number }>();
    expect(JSON.parse(one!.stats)).toEqual({
      q0: { c: [10, 10, 10, 10], t: 40, oc: 4 },
      q1: { c: [10, 10, 10, 10], t: 40, oc: 4 },
      q2: { c: [10, 10, 10, 10], t: 40, oc: 4 },
      q3: { c: [10, 10, 10, 10], t: 40, oc: 4 },
      q4: { c: [10, 10, 10, 10], t: 40, oc: 4 },
    });
    expect(JSON.parse(one!.percentages)).toEqual({ q0: [25, 25, 25, 25], q1: [25, 25, 25, 25], q2: [25, 25, 25, 25], q3: [25, 25, 25, 25], q4: [25, 25, 25, 25] });
    expect(one?.source_max_updated).toBe(T0);
    // Ceiling + state + candidate scan + 7 chunk reads + 7 multi-row
    // upserts + watermark write. Before the fold: 204.
    expect(meter.statements()).toBe(18);
  });
});
