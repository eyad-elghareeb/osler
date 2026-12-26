/**
 * Round 62: a schedule that silently meant "now", an answer key that
 * silently meant "show it", and a review state outside the scheduler's
 * own ranges.
 *
 * 1. parseAnnouncementInput turned a present-but-invalid publishAt
 *    ("tomorrow", true, 0, -1) into null — publish immediately — and an
 *    invalid expiresAt into null — never expire — answering ok. A
 *    publish flag spelled "false"/0 also published, because only the
 *    boolean false counted as holding the announcement back.
 * 2. parseExamConfig defaulted any showAnswers that was not exactly
 *    "score_only" to "full", so a typo ("score-only", false, true)
 *    handed students the answer key and explanations. Its numeric
 *    fields also coerced booleans/strings through Number(): true was a
 *    1-minute duration, a 1970 availability stamp, and a 1% pass mark,
 *    and fractional epoch stamps were stored as-is.
 * 3. parseReviewState bounded counters and the due date but not the
 *    FSRS fields themselves: negative or century-scale stability,
 *    difficulty outside the scheduler's 1-10 range, and an unbounded
 *    learningStep were stored verbatim into the scheduling columns.
 */
import { describe, expect, it } from "vitest";
import { parseAnnouncementInput } from "../announcements";
import { parseExamConfig } from "../exams";
import { parseReviewState } from "../reviews";

/* ── 1. announcement schedule / publish flag ────────────────────── */

describe("announcement schedule is validated, not silently dropped", () => {
  const valid = { title: "Exam moved", bodyMd: "Room 4 at 9", level: "exam" };

  it("absent/null stamps mean immediate/never, real stamps are kept", () => {
    expect(parseAnnouncementInput(valid)).toMatchObject({
      ok: true,
      item: { publishAt: null, expiresAt: null, publish: true },
    });
    expect(
      parseAnnouncementInput({ ...valid, publishAt: null, expiresAt: null, publish: false }),
    ).toMatchObject({ ok: true, item: { publishAt: null, expiresAt: null, publish: false } });
    expect(
      parseAnnouncementInput({ ...valid, publishAt: 1_800_000_000_000, expiresAt: 1_800_086_400_000 }),
    ).toMatchObject({ ok: true, item: { publishAt: 1_800_000_000_000, expiresAt: 1_800_086_400_000 } });
  });

  it("a present-but-invalid stamp is refused, never immediate/never", () => {
    for (const bad of ["tomorrow", "", true, {}, [], 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseAnnouncementInput({ ...valid, publishAt: bad }), `publishAt=${String(bad)}`).toEqual({
        ok: false,
        code: "invalid_publish_at",
      });
      expect(parseAnnouncementInput({ ...valid, expiresAt: bad }), `expiresAt=${String(bad)}`).toEqual({
        ok: false,
        code: "invalid_expires_at",
      });
    }
  });

  it("only a real boolean decides publish; other spellings are refused", () => {
    for (const bad of ["false", "true", 0, 1, null, {}]) {
      expect(parseAnnouncementInput({ ...valid, publish: bad }), `publish=${String(bad)}`).toEqual({
        ok: false,
        code: "invalid_publish",
      });
    }
  });
});

/* ── 2. exam config: showAnswers and numeric coercion ───────────── */

describe("exam config refuses what it used to coerce", () => {
  const valid = {
    durationMinutes: 60,
    attemptsPolicy: "single",
    releasePolicy: "manual",
    showAnswers: "score_only",
  };

  it("accepts a well-formed config, absent showAnswers keeps full", () => {
    const ok = parseExamConfig(valid);
    expect(ok.ok && ok.values.showAnswers).toBe("score_only");
    const { showAnswers: _dropped, ...withoutShow } = valid;
    const absent = parseExamConfig(withoutShow);
    expect(absent.ok && absent.values.showAnswers).toBe("full");
  });

  it("a present-but-unknown showAnswers is refused, never full", () => {
    for (const bad of ["score-only", "none", "", false, true, 0, null]) {
      expect(parseExamConfig({ ...valid, showAnswers: bad }).ok, `showAnswers=${String(bad)}`).toBe(false);
    }
  });

  it("booleans and strings are not numbers, stamps are whole epoch-ms", () => {
    for (const bad of [true, "60", "", null, undefined]) {
      expect(parseExamConfig({ ...valid, durationMinutes: bad }).ok, `duration=${String(bad)}`).toBe(false);
    }
    expect(parseExamConfig({ ...valid, maxAttempts: true, attemptsPolicy: "multiple" }).ok).toBe(false);
    expect(parseExamConfig({ ...valid, passingPercent: true }).ok).toBe(false);
    expect(parseExamConfig({ ...valid, passingPercent: "50" }).ok).toBe(false);
    for (const field of ["availableFrom", "availableUntil", "releaseAt"] as const) {
      for (const bad of [true, "1800000000000", 1_800_000_000_000.5, -1]) {
        expect(parseExamConfig({ ...valid, [field]: bad }).ok, `${field}=${String(bad)}`).toBe(false);
      }
      expect(parseExamConfig({ ...valid, [field]: 1_800_000_000_000 }).ok, field).toBe(true);
      expect(parseExamConfig({ ...valid, [field]: null }).ok, `${field}=null`).toBe(true);
    }
  });

  it("notifyEmail only accepts its real spellings", () => {
    expect(parseExamConfig({ ...valid, notifyEmail: false }).ok).toBe(true);
    expect(parseExamConfig({ ...valid, notifyEmail: 0 }).ok).toBe(true);
    for (const bad of ["false", "no", null, {}]) {
      expect(parseExamConfig({ ...valid, notifyEmail: bad }).ok, `notifyEmail=${String(bad)}`).toBe(false);
    }
  });
});

/* ── 3. review state FSRS ranges ────────────────────────────────── */

describe("review state stays inside the scheduler's ranges", () => {
  const valid = {
    state: "review",
    dueAt: 1_800_000_000_000,
    stability: 2.5,
    difficulty: 5,
    elapsedDays: 1,
    scheduledDays: 3,
    learningStep: 0,
    reps: 4,
    lapses: 1,
  };

  it("accepts a complete state and a new card's nulls", () => {
    expect(parseReviewState(valid)).toEqual(valid);
    expect(parseReviewState({ ...valid, stability: null, difficulty: null })).not.toBeNull();
    expect(parseReviewState({ ...valid, difficulty: 1 })).not.toBeNull();
    expect(parseReviewState({ ...valid, difficulty: 10 })).not.toBeNull();
  });

  it("refuses stability/difficulty/learningStep outside FSRS ranges", () => {
    for (const bad of [0, -1, 36_501, 1e15]) {
      expect(parseReviewState({ ...valid, stability: bad }), `stability=${bad}`).toBeNull();
    }
    for (const bad of [0, 0.5, -3, 10.5, 999]) {
      expect(parseReviewState({ ...valid, difficulty: bad }), `difficulty=${bad}`).toBeNull();
    }
    expect(parseReviewState({ ...valid, learningStep: 100_000 })).toBeNull();
  });
});
