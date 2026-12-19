import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ensureShardSchema, telemetryDb } from "../d1";
import type { Env } from "../env";
import { writeQuestionStats } from "../question-stats-write";
import { readLiveChoiceRows } from "../question-stats-aggregate";

async function setup(cap = 2_000) {
  const workerEnv = env as unknown as Env;
  await ensureShardSchema(workerEnv, "telemetry");
  const db = telemetryDb(workerEnv);
  const uid = crypto.randomUUID();
  const aid = crypto.randomUUID();
  const cred = `guest:${aid}`;
  const budgets: [[string, number], [string, number], [string, number]] = [[`${uid}:stats`, 2_000], [`${uid}:shared`, 2_000], [cred, cap]];
  const report = { uid, aid, day: "2026-12-19", at: 1, budgets };
  const counts = () => db.prepare("SELECT qid, choice, count FROM question_choice_stats WHERE uid = ? ORDER BY qid").bind(uid).all();
  const counter = () => db.prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?").bind(cred, report.day).first<number>("n");
  return { db, report, counts, counter };
}

describe("choice-stat report economics (local D1)", () => {
  it("applies a 250-answer report in three statements and writes nothing on replay", async () => {
    const { db, report, counts, counter } = await setup();
    const statementCounts: number[] = [];
    const recorded = {
      prepare: (sql: string) => db.prepare(sql),
      batch: (stmts: D1PreparedStatement[]) => { statementCounts.push(stmts.length); return db.batch(stmts); },
    } as D1Database;
    const answers = Array.from({ length: 250 }, (_, i) => [`q${i}`, 0, 4]);
    expect(await writeQuestionStats(recorded, { ...report, answers })).toBe(250);
    expect(await writeQuestionStats(recorded, { ...report, answers })).toBe(0);
    expect(statementCounts).toEqual([3, 3]);
    expect((await counts()).results).toHaveLength(250);
    expect(await counter()).toBe(500);
  });

  it("gives the same answer one vote and never exceeds the smallest remaining budget", async () => {
    const { db, report, counts, counter } = await setup(5);
    const answers = [["one", 1, 4], ["one", 2, 4], ["two", 3, 4], ["three", 0, 4]];
    expect(await writeQuestionStats(db, { ...report, answers })).toBe(2);
    expect(await writeQuestionStats(db, { ...report, answers: [["three", 0, 4]] })).toBe(0);
    expect((await counts()).results).toEqual([
      { qid: "one", choice: 1, count: 1 }, { qid: "two", choice: 3, count: 1 },
    ]);
    expect(await counter()).toBe(4);
  });

  it("serializes quota enforcement across concurrent transactions", async () => {
    const { db, report, counts, counter } = await setup(2);
    const results = await Promise.all([
      writeQuestionStats(db, { ...report, answers: [["a", 0, 4]] }),
      writeQuestionStats(db, { ...report, answers: [["b", 0, 4]] }),
    ]);
    expect(results.sort()).toEqual([0, 1]);
    expect((await counts()).results).toHaveLength(1);
    expect(await counter()).toBe(2);
  });
});

describe("choice-stat live fallback", () => {
  it("keeps complete distributions only when its read page ends mid-question", async () => {
    const { db, report } = await setup();
    for (const [n, answers] of [
      [1, [["a", 0, 4], ["b", 0, 4], ["c", 0, 4]]],
      [2, [["b", 1, 4]]],
    ] as const) {
      await writeQuestionStats(db, { ...report, aid: `${report.aid}-${n}`, answers: [...answers] });
    }
    const short = await readLiveChoiceRows(db, report.uid, 2);
    expect(short.truncated).toBe(true);
    expect(short.rows.map((r) => r.qid)).toEqual(["a"]);
    const exact = await readLiveChoiceRows(db, report.uid, 3);
    expect(exact.truncated).toBe(true);
    expect(exact.rows.map((r) => r.qid)).toEqual(["a", "b", "b"]);
    expect(await readLiveChoiceRows(db, report.uid, 5)).toMatchObject({ truncated: false });
  });
});
