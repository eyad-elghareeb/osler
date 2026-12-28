/**
 * Auto-flagging statistically suspicious questions.
 *
 * The rule is deliberately conservative: a question is only flagged when
 * enough students answered it, almost none of them got it right, the
 * Wilson interval says that is not small-sample noise, and the item does
 * not behave like a naturally hard but valid question (strong students
 * succeeding, healthy discrimination). A false positive an admin has
 * verified against the source stays hidden forever, whatever the stats
 * do later, until an admin reopens it by hand.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_QUESTION_FLAG_SETTINGS,
  evaluateQuestionFlag,
  listQuestionFlags,
  readQuestionFlagSettings,
  recordSuspiciousQuestions,
  resetQuestionFlagSchemaCache,
  updateQuestionFlagSettings,
  updateQuestionFlagStatus,
  wilsonInterval,
  type QuestionFlagCandidate,
} from "../question-flags";
import { ADMIN_PUSH_DEFAULTS } from "../admin-push";

const db = () => env.DB as any;
const NOW = 1_800_000_000_000;

function candidate(over: Partial<QuestionFlagCandidate> = {}): QuestionFlagCandidate {
  return {
    source: "tutor",
    cohortId: "batch-a",
    semesterId: "sem-7",
    packUid: "pack-1",
    itemId: "q1",
    attempts: 100,
    answered: 100,
    correct: 4,
    discrimination: -0.12,
    upperAnswered: 30,
    upperCorrectRate: 0.03,
    distractorBeatsKey: true,
    options: [
      { index: 0, chosen: 4, share: 0.04, upperShare: 0.03 },
      { index: 1, chosen: 80, share: 0.8, upperShare: 0.9 },
      { index: 2, chosen: 16, share: 0.16, upperShare: 0.07 },
    ],
    ...over,
  };
}

beforeEach(async () => {
  resetQuestionFlagSchemaCache();
  for (const table of [
    "question_flags", "question_flag_settings", "question_flag_notify_state",
    "admin_push_preferences", "push_subscriptions", "push_preferences",
    "push_events", "staff_grants", "user_cohorts", "users",
  ]) {
    await db().prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
});

describe("the suspicious-question rule", () => {
  it("defaults to a 10% threshold and 30 minimum answered attempts", () => {
    expect(DEFAULT_QUESTION_FLAG_SETTINGS).toEqual({
      enabled: true, threshold: 0.1, minAttempts: 30,
    });
  });

  it("flags below-threshold success once the minimum attempts are met", () => {
    const verdict = evaluateQuestionFlag(
      { answered: 100, correct: 4, discrimination: -0.12, upperAnswered: 30, upperCorrectRate: 0.03, distractorBeatsKey: true },
      DEFAULT_QUESTION_FLAG_SETTINGS,
    );
    expect(verdict.suspicious).toBe(true);
    expect(verdict.reasons).toContain("low_correct_rate");
    expect(verdict.reasons).toContain("negative_discrimination");
    expect(verdict.reasons).toContain("top_performers_fail");
    expect(verdict.correctRate).toBeCloseTo(0.04);
  });

  it("does not flag at or above the threshold", () => {
    for (const correct of [10, 11, 25]) {
      const verdict = evaluateQuestionFlag(
        { answered: 100, correct, discrimination: -0.2, upperAnswered: 30, upperCorrectRate: 0 },
        DEFAULT_QUESTION_FLAG_SETTINGS,
      );
      expect(verdict.suspicious).toBe(false);
    }
  });

  it("does not flag below the minimum attempts, however bad the rate", () => {
    const verdict = evaluateQuestionFlag(
      { answered: 29, correct: 0, discrimination: -0.5, upperAnswered: 9, upperCorrectRate: 0 },
      DEFAULT_QUESTION_FLAG_SETTINGS,
    );
    expect(verdict.suspicious).toBe(false);
    expect(verdict.reasons).toEqual([]);
  });

  it("honours an admin-raised threshold and minimum", () => {
    const settings = { enabled: true, threshold: 0.2, minAttempts: 50 };
    expect(evaluateQuestionFlag({ answered: 49, correct: 0 }, settings).suspicious).toBe(false);
    expect(evaluateQuestionFlag({ answered: 100, correct: 15 }, settings).suspicious).toBe(true);
    expect(evaluateQuestionFlag({ answered: 100, correct: 15 }, DEFAULT_QUESTION_FLAG_SETTINGS).suspicious).toBe(false);
  });

  it("does not flag a naturally hard question strong students still solve", () => {
    // 8% overall, but the top band succeeds 30% of the time and the item
    // discriminates well: hard, not broken.
    const verdict = evaluateQuestionFlag(
      { answered: 200, correct: 16, discrimination: 0.35, upperAnswered: 60, upperCorrectRate: 0.3, distractorBeatsKey: false },
      DEFAULT_QUESTION_FLAG_SETTINGS,
    );
    expect(verdict.suspicious).toBe(false);
    expect(verdict.suppressedNaturallyHard).toBe(true);
  });

  it("still flags when strong students fail too, even with positive discrimination", () => {
    const verdict = evaluateQuestionFlag(
      { answered: 200, correct: 10, discrimination: 0.25, upperAnswered: 60, upperCorrectRate: 0.08, distractorBeatsKey: true },
      DEFAULT_QUESTION_FLAG_SETTINGS,
    );
    expect(verdict.suspicious).toBe(true);
  });

  it("Wilson interval keeps a tiny sample honest", () => {
    const small = wilsonInterval(0, 30);
    expect(small.low).toBe(0);
    expect(small.high).toBeGreaterThan(0.1);
    expect(small.high).toBeLessThan(0.25);
    const large = wilsonInterval(4, 100);
    expect(large.high).toBeLessThan(0.1);
  });

  it("a disabled instance computes nothing", () => {
    const verdict = evaluateQuestionFlag(
      { answered: 500, correct: 0 },
      { enabled: false, threshold: 0.1, minAttempts: 30 },
    );
    expect(verdict.suspicious).toBe(false);
  });
});

describe("flag lifecycle", () => {
  it("looks existing flags up in one grouped read, not one read per touched item", async () => {
    // A finished 60-question session re-evaluates every item it touched,
    // almost all healthy and unflagged. The existing-flag lookup must be
    // grouped by (source, cohort, semester, pack), not a point read per
    // item on every student's sync.
    let flagReads = 0;
    const real = db();
    const counting = {
      prepare: (sql: string) => {
        if (/FROM question_flags/i.test(sql)) flagReads += 1;
        return real.prepare(sql);
      },
    };
    const healthy = Array.from({ length: 60 }, (_, i) => candidate({
      itemId: `q${i}`, attempts: 100, answered: 100, correct: 80,
      discrimination: 0.3, upperCorrectRate: 0.9, distractorBeatsKey: false,
    }));
    const result = await recordSuspiciousQuestions(
      { DB: counting as any }, healthy, { now: NOW, notify: false },
    );
    expect(result.created).toBe(0);
    expect(flagReads).toBeLessThanOrEqual(2);
  });

  it("creates one open flag and dedupes repeat evaluations", async () => {
    const first = await recordSuspiciousQuestions({ DB: db() }, [candidate()], { now: NOW, notify: false });
    expect(first.created).toBe(1);
    const second = await recordSuspiciousQuestions({ DB: db() }, [candidate({ answered: 140, attempts: 140, correct: 5 })], { now: NOW + 1000, notify: false });
    expect(second.created).toBe(0);
    const rows = await listQuestionFlags(db(), { pairs: null, statuses: ["open"] });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("open");
    expect(rows[0].answered).toBe(140);
  });

  it("notification dedupes per creation and pending counts accumulate", async () => {
    // No VAPID in the test env: the alert cannot send, so it must
    // accumulate as pending rather than vanish.
    const first = await recordSuspiciousQuestions({ DB: db() }, [candidate()], { now: NOW });
    expect(first.created).toBe(1);
    expect(first.pendingNotification).toBe(1);
    const again = await recordSuspiciousQuestions(
      { DB: db() }, [candidate({ answered: 200, attempts: 200, correct: 6 })], { now: NOW + 1000 },
    );
    expect(again.created).toBe(0);
    expect(again.pendingNotification).toBe(0);
    const state = await db().prepare(
      "SELECT pending_count FROM question_flag_notify_state WHERE cohort_id = 'batch-a'",
    ).first();
    expect(state.pending_count).toBe(1);
  });

  it("a false positive stays hidden forever, whatever the stats do", async () => {
    await recordSuspiciousQuestions({ DB: db() }, [candidate()], { now: NOW, notify: false });
    const [row] = await listQuestionFlags(db(), { pairs: null, statuses: ["open"] });
    await updateQuestionFlagStatus(db(), row, { status: "false_positive", note: "checked the source" }, "admin-1", NOW + 1);
    // Stats get much worse: still suppressed, no new flag, no reopen.
    const again = await recordSuspiciousQuestions(
      { DB: db() },
      [candidate({ attempts: 900, answered: 900, correct: 2 })],
      { now: NOW + 2, notify: false },
    );
    expect(again.created).toBe(0);
    expect(again.reopened).toBe(0);
    expect(await listQuestionFlags(db(), { pairs: null, statuses: ["open"] })).toHaveLength(0);
    const hidden = await listQuestionFlags(db(), { pairs: null, statuses: ["false_positive"] });
    expect(hidden).toHaveLength(1);
    expect(hidden[0].note).toBe("checked the source");
    // Only a manual reopen from the hidden list brings it back.
    await updateQuestionFlagStatus(db(), hidden[0], { status: "open" }, "admin-1", NOW + 3);
    expect(await listQuestionFlags(db(), { pairs: null, statuses: ["open"] })).toHaveLength(1);
  });

  it("confirmed stays confirmed and fixed only reopens on a fresh sample", async () => {
    await recordSuspiciousQuestions({ DB: db() }, [candidate()], { now: NOW, notify: false });
    const [row] = await listQuestionFlags(db(), { pairs: null, statuses: ["open"] });
    await updateQuestionFlagStatus(db(), row, { status: "confirmed" }, "admin-1", NOW + 1);
    await recordSuspiciousQuestions({ DB: db() }, [candidate({ answered: 200, attempts: 200, correct: 6 })], { now: NOW + 2, notify: false });
    expect(await listQuestionFlags(db(), { pairs: null, statuses: ["confirmed"] })).toHaveLength(1);

    const [confirmed] = await listQuestionFlags(db(), { pairs: null, statuses: ["confirmed"] });
    await updateQuestionFlagStatus(db(), confirmed, { status: "fixed" }, "admin-1", NOW + 3);
    // A handful more attempts after the fix is not a new verdict.
    const small = await recordSuspiciousQuestions(
      { DB: db() }, [candidate({ answered: 210, attempts: 210, correct: 7 })], { now: NOW + 4, notify: false },
    );
    expect(small.reopened).toBe(0);
    // A whole fresh minimum sample still failing is.
    const fresh = await recordSuspiciousQuestions(
      { DB: db() }, [candidate({ answered: 260, attempts: 260, correct: 9 })], { now: NOW + 5, notify: false },
    );
    expect(fresh.reopened).toBe(1);
    expect(await listQuestionFlags(db(), { pairs: null, statuses: ["open"] })).toHaveLength(1);
  });

  it("tutor and exam evidence are separate flags for the same question", async () => {
    await recordSuspiciousQuestions({ DB: db() }, [candidate(), candidate({ source: "exam" })], { now: NOW, notify: false });
    const rows = await listQuestionFlags(db(), { pairs: null, statuses: ["open"] });
    expect(rows.map((r) => r.source).sort()).toEqual(["exam", "tutor"]);
  });

  it("a scoped admin never sees another cohort's flags", async () => {
    await recordSuspiciousQuestions({ DB: db() }, [
      candidate(),
      candidate({ cohortId: "batch-b", itemId: "q2" }),
      candidate({ cohortId: "", semesterId: "", itemId: "q3" }),
    ], { now: NOW, notify: false });
    const mine = await listQuestionFlags(db(), {
      pairs: [{ cohortId: "batch-a", semesterId: "sem-7" }],
      statuses: ["open"],
    });
    expect(mine.map((r) => r.itemId)).toEqual(["q1"]);
    const wholeBatch = await listQuestionFlags(db(), {
      pairs: [{ cohortId: "batch-b", semesterId: null }],
      statuses: ["open"],
    });
    expect(wholeBatch.map((r) => r.itemId)).toEqual(["q2"]);
    const global = await listQuestionFlags(db(), { pairs: null, statuses: ["open"] });
    expect(global).toHaveLength(3);
  });

  it("settings persist and disabling stops new flags immediately", async () => {
    expect(await readQuestionFlagSettings(db())).toEqual(DEFAULT_QUESTION_FLAG_SETTINGS);
    const saved = await updateQuestionFlagSettings(db(), { enabled: false, threshold: 0.15, minAttempts: 40 }, "admin-1", NOW);
    expect(saved).toEqual({ enabled: false, threshold: 0.15, minAttempts: 40 });
    const result = await recordSuspiciousQuestions({ DB: db() }, [candidate()], { now: NOW + 1, notify: false });
    expect(result.created).toBe(0);
    expect(await listQuestionFlags(db(), { pairs: null, statuses: ["open"] })).toHaveLength(0);
  });
});

describe("admin push toggle", () => {
  it("question-flagged alerts default on", () => {
    expect(ADMIN_PUSH_DEFAULTS.questionFlagged).toBe(true);
  });
});
