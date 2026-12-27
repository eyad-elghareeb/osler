/**
 * Efficiency round 121: the AI ledger reads paid a point read beside
 * a prefix scan that already visited the row, and the usage chart
 * scanned two prefixes in two statements.
 *
 * 1. readSpend (every instance-funded chat/assistant/decisions call,
 *    strict; every spend-status read, plain) ran the month cost scan
 *    plus the student's own point read — 2 statements, now 1, with
 *    the strict corrupt-row refusal still naming the student counter.
 * 2. The voice budget ran three statements instance-funded (student
 *    micros, instance micros sum, minutes) and two own-funded —
 *    now two and one, the minutes read staying non-strict.
 * 3. The admin usage chart scanned cost and token prefixes as two
 *    grouped statements — one statement now, a day with no rows
 *    under a prefix still absent from that prefix's map.
 *
 * Counted at the D1 boundary against a real D1, with the same
 * answers and refusals throughout. Hand-built ctxs without the
 * folded reads keep the separate reads.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { readDailyCountersFor, readSpend } from "../ai";
import {
  readDailyCounter,
  readDailyCounters,
  readDailyCounterStrict,
  sumDailyCounterPrefixesByDay,
  sumDailyCountersByDay,
  sumDailyCountersByDayStrict,
  sumDailyCountersByDayWithName,
  sumDailyCountersByDayWithNameStrict,
  utcDateString,
} from "../shared/daily";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;
const countingEnv = { DB: countingDb } as any;

const today = utcDateString(Date.now());
const monthStart = `${today.slice(0, 8)}01`;

const foldedCtx = {
  readDailyCounter,
  readDailyCounterStrict,
  sumDailyCountersByDay,
  sumDailyCountersByDayStrict,
  sumDailyCountersByDayWithName,
  sumDailyCountersByDayWithNameStrict,
} as any;

beforeAll(async () => {
  const db = env.DB as any;
  await db.prepare("DROP TABLE IF EXISTS daily_counters").run();
  await db.prepare(
    "CREATE TABLE daily_counters (name TEXT, day TEXT, n INTEGER, PRIMARY KEY (name, day))",
  ).run();
  await db.prepare(
    `INSERT OR IGNORE INTO daily_counters (name, day, n) VALUES
       ('ai_cost_micros_inst:eff121-student', ?, 2000000),
       ('ai_cost_micros_inst:eff121-other', ?, 3000000),
       ('ai_cost_micros_inst:eff121-student', ?, 1000000),
       ('ai_tokens_inst:eff121-student', ?, 42000),
       ('ai_voice_micros_inst:eff121-student', ?, 700000),
       ('ai_voice_micros_inst:eff121-other', ?, 300000),
       ('ai_voice_micros_own:eff121-student', ?, 500000),
       ('ai_voice_ms_own:eff121-student', ?, 900000)`,
  ).bind(today, today, monthStart, today, today, today, today, today).run();
});

describe("efficiency 121: readSpend in one statement", () => {
  it("answers student, instance today and instance month from the scan alone", async () => {
    seen.length = 0;
    const spend = await readSpend(foldedCtx, countingEnv, "eff121-student");
    // The monthStart row is the same row as today's when today is the
    // 1st (the insert would have conflicted), so the month total is
    // today's 5 USD plus that earlier 1 USD only off the 1st.
    const earlier = monthStart === today ? 0 : 1;
    expect(spend.studentUsdToday).toBe(2);
    expect(spend.instanceUsdToday).toBe(5);
    expect(spend.instanceUsdThisMonth).toBe(5 + earlier);
    expect(seen).toHaveLength(1);
  });

  it("answers the strict spend in one statement too", async () => {
    seen.length = 0;
    const spend = await readSpend(foldedCtx, countingEnv, "eff121-student", { strict: true });
    expect(spend.studentUsdToday).toBe(2);
    expect(spend.instanceUsdToday).toBe(5);
    expect(seen).toHaveLength(1);
  });

  it("a student with no row today reads zero, not the scan total", async () => {
    seen.length = 0;
    const spend = await readSpend(foldedCtx, countingEnv, "eff121-absent", { strict: true });
    expect(spend.studentUsdToday).toBe(0);
    expect(spend.instanceUsdToday).toBe(5);
    expect(seen).toHaveLength(1);
  });

  it("a corrupt student counter still refuses, naming itself", async () => {
    const db = env.DB as any;
    await db.prepare(
      "INSERT INTO daily_counters (name, day, n) VALUES ('ai_cost_micros_inst:eff121-bad', ?, 'abc')",
    ).bind(today).run();
    try {
      await expect(
        readSpend(foldedCtx, countingEnv, "eff121-bad", { strict: true }),
      ).rejects.toThrow("daily counter ai_cost_micros_inst:eff121-bad is corrupt");
    } finally {
      await db.prepare("DELETE FROM daily_counters WHERE name = 'ai_cost_micros_inst:eff121-bad'").run();
    }
  });

  it("a corrupt neighbour still refuses the strict scan", async () => {
    const db = env.DB as any;
    await db.prepare(
      "INSERT INTO daily_counters (name, day, n) VALUES ('ai_cost_micros_inst:eff121-neg', ?, -5)",
    ).bind(today).run();
    try {
      await expect(
        readSpend(foldedCtx, countingEnv, "eff121-student", { strict: true }),
      ).rejects.toThrow("daily counter sum is corrupt");
    } finally {
      await db.prepare("DELETE FROM daily_counters WHERE name = 'ai_cost_micros_inst:eff121-neg'").run();
    }
  });

  it("falls back to the separate pair without the folded read", async () => {
    const calls: string[] = [];
    const spend = await readSpend(
      {
        readDailyCounter: async () => { calls.push("point"); return 2000000; },
        readDailyCounterStrict: async () => 0,
        sumDailyCountersByDay: async () => { calls.push("scan"); return new Map([[today, 5000000]]); },
        sumDailyCountersByDayStrict: async () => new Map(),
      } as any,
      countingEnv,
      "eff121-student",
    );
    expect(spend.studentUsdToday).toBe(2);
    expect(spend.instanceUsdToday).toBe(5);
    expect(calls.sort()).toEqual(["point", "scan"]);
  });
});

describe("efficiency 121: voice budget reads", () => {
  it("student micros ride the instance voice scan in one statement", async () => {
    seen.length = 0;
    const folded = await sumDailyCountersByDayWithNameStrict(
      countingEnv, "ai_voice_micros_inst:", today, today,
      "ai_voice_micros_inst:eff121-student", today,
    );
    expect(folded.named).toBe(700000);
    expect(folded.byDay.get(today)).toBe(1000000);
    expect(seen).toHaveLength(1);
  });

  it("own-funded micros and minutes ride one IN statement", async () => {
    seen.length = 0;
    const [micros, ms] = await readDailyCountersFor(
      { readDailyCounter, readDailyCounters } as any,
      countingEnv,
      ["ai_voice_micros_own:eff121-student", "ai_voice_ms_own:eff121-student"],
    );
    expect([micros, ms]).toEqual([500000, 900000]);
    expect(seen).toHaveLength(1);
  });
});

describe("efficiency 121: usage chart prefixes in one statement", () => {
  it("sums cost and tokens by day from a single scan", async () => {
    seen.length = 0;
    const [microsByDay, tokensByDay] = await sumDailyCounterPrefixesByDay(
      countingEnv, ["ai_cost_micros_inst:", "ai_tokens_inst:"], monthStart, today,
    );
    expect(microsByDay.get(today)).toBe(5000000);
    expect(tokensByDay.get(today)).toBe(42000);
    // The monthStart cost row has no token rows beside it: that day
    // stays absent from the token map, as its own scan answered.
    if (monthStart !== today) {
      expect(microsByDay.get(monthStart)).toBe(1000000);
      expect(tokensByDay.has(monthStart)).toBe(false);
    }
    expect(seen).toHaveLength(1);
  });

  it("asks nothing for no prefixes", async () => {
    seen.length = 0;
    expect(await sumDailyCounterPrefixesByDay(countingEnv, [], monthStart, today)).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it("a failed read is empty maps, like the separate scans", async () => {
    const brokenEnv = { DB: { prepare: () => { throw new Error("no table"); } } } as any;
    const maps = await sumDailyCounterPrefixesByDay(
      brokenEnv, ["ai_cost_micros_inst:", "ai_tokens_inst:"], monthStart, today,
    );
    expect(maps).toEqual([new Map(), new Map()]);
    const folded = await sumDailyCountersByDayWithName(
      brokenEnv, "ai_cost_micros_inst:", monthStart, today,
      "ai_cost_micros_inst:eff121-student", today,
    );
    expect(folded).toEqual({ byDay: new Map(), named: 0 });
  });
});
