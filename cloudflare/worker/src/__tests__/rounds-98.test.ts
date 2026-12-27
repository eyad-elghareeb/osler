/**
 * Round 98: the qbank-stats WRITE door still clipped identity.
 *
 * Rounds 79/80 refused an over-long/control uid on the student and
 * admin READ doors because sanitizeStatsId clipped it to a different
 * pack's percentages. The write door kept the clip: a POST naming
 * `<160-char pack uid>extra` was authorised against, and written
 * into, that pack, and two question ids sharing a 160-char prefix
 * merged into one counter (the second student's vote read as the
 * first question's, and the respondent dedupe then blocked their
 * real one). optionsCount was clamped/floored the same way, so
 * 999 stored 12 — and oc is a max across rows, so one clamped
 * report hid the peer percentages (oc != the real option count)
 * for everyone. A present-but-unusable identity/oc now refuses
 * (uid) or drops the one answer (qid/oc); absent optionsCount
 * keeps meaning "unknown" (0), and a well-formed report is
 * unchanged.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleQuestionStatsReport } from "../analytics";
import { ensureShardSchema, telemetryDb } from "../d1";
import type { Env } from "../env";
import { sanitizeStatsId, writeQuestionStats } from "../question-stats-write";

async function setup() {
  const workerEnv = env as unknown as Env;
  await ensureShardSchema(workerEnv, "telemetry");
  const db = telemetryDb(workerEnv);
  const uid = crypto.randomUUID();
  const aid = crypto.randomUUID();
  const budgets: [[string, number], [string, number], [string, number]] = [
    [`${uid}:stats`, 2_000], [`${uid}:shared`, 2_000], [`guest:${aid}`, 2_000],
  ];
  const report = { uid, aid, day: "2026-12-27", at: 1, budgets };
  const rows = () => db.prepare(
    "SELECT qid, choice, options_count FROM question_choice_stats WHERE uid = ? ORDER BY qid",
  ).bind(uid).all();
  return { db, report, rows };
}

describe("stats ids refuse, never clip to another pack/question", () => {
  it("sanitizeStatsId keeps a 160-char id and refuses past it or with controls", () => {
    const exact = "p".repeat(160);
    expect(sanitizeStatsId(exact)).toBe(exact);
    expect(sanitizeStatsId(`${exact}x`)).toBeNull();
    expect(sanitizeStatsId(`${exact}\u0000`)).toBeNull();
    expect(sanitizeStatsId("pack\u001f-a")).toBeNull();
    expect(sanitizeStatsId("")).toBeNull();
    expect(sanitizeStatsId(123)).toBeNull();
  });

  it("the report door 400s an over-long uid before authorising the clipped pack", async () => {
    let authorised: string | null = null;
    const request = new Request("https://osler.test/v1/qbank/stats", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uid: `${"p".repeat(160)}extra`, answers: [["q1", 0, 4]] }),
    });
    const response = await handleQuestionStatsReport(
      request,
      {} as Env,
      { user: { id: "u1" } } as never,
      null,
      "https://osler.test",
      { startedAt: 0, warn() {}, error() {} } as never,
      async (uid) => { authorised = uid; return null; },
    );
    expect(response.status).toBe(400);
    expect(authorised).toBeNull();
  });

  it("two qids sharing a 160-char prefix merge into nothing, not one counter", async () => {
    const { db, report, rows } = await setup();
    const prefix = "q".repeat(160);
    const accepted = await writeQuestionStats(db, {
      ...report,
      answers: [[`${prefix}-a`, 0, 4], [`${prefix}-b`, 1, 4], ["real-q", 2, 4]],
    });
    expect(accepted).toBe(1);
    expect((await rows()).results).toEqual([{ qid: "real-q", choice: 2, options_count: 4 }]);
  });
});

describe("optionsCount refuses, never clamps into the drift guard", () => {
  it("drops a present-but-unusable oc, keeps absent/0/valid spellings", async () => {
    const { db, report, rows } = await setup();
    const accepted = await writeQuestionStats(db, {
      ...report,
      answers: [
        ["clamp", 0, 999],
        ["floor", 0, 2.5],
        ["string", 0, "4"],
        ["negative", 0, -1],
        ["impossible", 2, 2],
        ["extra", 0, 4, "surprise"],
        ["valid", 0, 4],
        ["absent", 1],
        ["unknown", 0, 0],
      ],
    });
    expect(accepted).toBe(3);
    expect((await rows()).results).toEqual([
      { qid: "absent", choice: 1, options_count: 0 },
      { qid: "unknown", choice: 0, options_count: 0 },
      { qid: "valid", choice: 0, options_count: 4 },
    ]);
  });
});
