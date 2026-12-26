import { env as testEnv } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { refreshQuestionStatsCache } from "../cron";
import { ensureShardSchema } from "../d1";

/**
 * The qstats cache refresh runs three times a day (00:00 and 12:00 on the
 * hourly trigger, 03:17 on the daily rollup). Its candidate query used to
 * GROUP BY uid over the whole question_choice_stats table — every
 * (pack, question, choice) counter row ever recorded, ~19K rows in this
 * fixture and unbounded on a real instance — just to learn that nothing
 * had changed since the last run. A persisted watermark in
 * analytics_job_state now bounds the candidate scan to rows whose
 * updated_at moved past the last completed refresh, served by the
 * existing question_choice_stats_updated index. The full scan remains
 * the fallback for a missing/stale watermark, a min-sample change, and
 * a >500-pack backlog (which must not advance the watermark past packs
 * it did not process).
 */

const db = () => (testEnv as any).DB as D1Database;
const T0 = 1_700_000_000_000;

function countingDb() {
  const real = db();
  const bound = new WeakMap<object, unknown>();
  let rowsRead = 0;
  let rowsWritten = 0;
  const count = (result: any) => {
    rowsRead += Number(result?.meta?.rows_read ?? 0);
    rowsWritten += Number(result?.meta?.rows_written ?? 0);
    return result;
  };
  const wrapBound = (stmt: any) => {
    const wrapped = {
      async first(...args: any[]) { return count(await stmt.first(...args)); },
      async all(...args: any[]) { return count(await stmt.all(...args)); },
      async run(...args: any[]) { return count(await stmt.run(...args)); },
    };
    bound.set(wrapped, stmt);
    return wrapped;
  };
  const fake = {
    prepare(sql: string) {
      const stmt: any = real.prepare(sql);
      return {
        bind(...binds: any[]) { return wrapBound(stmt.bind(...binds)); },
        async first(...args: any[]) { return count(await stmt.first(...args)); },
        async all(...args: any[]) { return count(await stmt.all(...args)); },
        async run(...args: any[]) { return count(await stmt.run(...args)); },
      };
    },
    async batch(statements: any[]) {
      const results = await real.batch(statements.map((s) => (bound.get(s) as any) ?? s));
      for (const result of results as any[]) count(result);
      return results;
    },
  };
  return { fake: fake as unknown as D1Database, read: () => rowsRead, written: () => rowsWritten };
}

/** Seed `packs` packs x `qids` questions x 4 choices, all stamped T0. */
async function seedStats(packs: number, qids: number, prefix = "pack") {
  const rows: string[] = [];
  for (let p = 0; p < packs; p++) {
    for (let q = 0; q < qids; q++) {
      for (let c = 0; c < 4; c++) {
        rows.push(`('${prefix}-${p}','q${q}',${c},4,10,${T0})`);
      }
    }
  }
  for (let i = 0; i < rows.length; i += 400) {
    await db().prepare(
      `INSERT INTO question_choice_stats (uid, qid, choice, options_count, count, updated_at) VALUES ${rows.slice(i, i + 400).join(",")}`,
    ).run();
  }
}

async function cacheRow(uid: string) {
  return db().prepare(
    "SELECT stats, computed_at, source_max_updated, min_sample FROM question_choice_stats_cache WHERE uid = ?",
  ).bind(uid).first<{ stats: string; computed_at: number; source_max_updated: number; min_sample: number }>();
}

beforeAll(async () => {
  // Warm the per-isolate schema probe so metered runs below count only
  // the refresh itself, not the one-time sqlite_master check.
  await ensureShardSchema({ DB: db() } as any, "telemetry");
});

beforeEach(async () => {
  await db().prepare("DELETE FROM question_choice_stats").run();
  await db().prepare("DELETE FROM question_choice_stats_cache").run();
  await db().prepare("DELETE FROM analytics_job_state WHERE name = 'qstats_cache_refresh'").run();
});

describe("qstats cron refresh candidate scan", () => {
  it("an idle refresh reads the watermark window, not the whole stats table", async () => {
    await seedStats(120, 40); // 19,200 counter rows
    await refreshQuestionStatsCache({ DB: db() } as any);
    expect(await cacheRow("pack-0")).toBeTruthy();

    const meter = countingDb();
    await refreshQuestionStatsCache({ DB: meter.fake } as any);
    // Before the watermark this idle run read 38,401 rows (the stats
    // scan plus a cache probe per row). Measured after: 3 rows read,
    // 0 written — the state row, the index ceiling and an empty
    // updated_at window.
    expect(meter.read()).toBeLessThan(200);
    expect(meter.written()).toBeLessThanOrEqual(1);
  });

  it("recomputes only the pack that changed since the watermark", async () => {
    await seedStats(30, 10);
    await refreshQuestionStatsCache({ DB: db() } as any);
    const untouchedBefore = await cacheRow("pack-1");

    await db().prepare(
      "UPDATE question_choice_stats SET count = 99, updated_at = ? WHERE uid = 'pack-0' AND qid = 'q0' AND choice = 0",
    ).bind(T0 + 60_000).run();

    const meter = countingDb();
    await refreshQuestionStatsCache({ DB: meter.fake } as any);

    const changed = await cacheRow("pack-0");
    expect(changed?.source_max_updated).toBe(T0 + 60_000);
    expect(JSON.parse(changed!.stats).q0.c[0]).toBe(99);
    const untouchedAfter = await cacheRow("pack-1");
    expect(untouchedAfter?.computed_at).toBe(untouchedBefore?.computed_at);
    // Window rows + the one pack's own 40 counter rows, not 30 packs'.
    expect(meter.read()).toBeLessThan(300);
  });

  it("picks up a brand-new pack and survives a min-sample change", async () => {
    await seedStats(5, 4);
    await refreshQuestionStatsCache({ DB: db() } as any);

    await db().prepare(
      "INSERT INTO question_choice_stats (uid, qid, choice, options_count, count, updated_at) VALUES ('pack-new','q0',0,4,10,?)",
    ).bind(T0 + 120_000).run();
    await refreshQuestionStatsCache({ DB: db() } as any);
    expect(await cacheRow("pack-new")).toBeTruthy();

    // A min-sample change invalidates every cached blob: the refresh
    // must fall back to the full scan and restamp every pack.
    await refreshQuestionStatsCache({ DB: db(), QBANK_STATS_MIN_SAMPLE: "2" } as any);
    const restamped = await cacheRow("pack-0");
    expect(restamped?.min_sample).toBe(2);
    const idle = countingDb();
    await refreshQuestionStatsCache({ DB: idle.fake, QBANK_STATS_MIN_SAMPLE: "2" } as any);
    expect(idle.read()).toBeLessThan(200);
  });

  it("a backlog over the per-run cap drains without the watermark skipping packs", async () => {
    await seedStats(510, 1, "bulk"); // 510 dirty packs, cap is 500/run
    await refreshQuestionStatsCache({ DB: db() } as any);
    const afterFirst = await db().prepare(
      "SELECT COUNT(*) AS n FROM question_choice_stats_cache",
    ).first<{ n: number }>();
    expect(afterFirst?.n).toBe(500);

    await refreshQuestionStatsCache({ DB: db() } as any);
    const afterSecond = await db().prepare(
      "SELECT COUNT(*) AS n FROM question_choice_stats_cache",
    ).first<{ n: number }>();
    expect(afterSecond?.n).toBe(510);

    const idle = countingDb();
    await refreshQuestionStatsCache({ DB: idle.fake } as any);
    expect(idle.read()).toBeLessThan(200);
  });
});
