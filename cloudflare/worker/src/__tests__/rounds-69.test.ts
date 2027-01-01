/**
 * Round 69: present-but-invalid stored fields still changed meaning
 * silently, the same family as rounds 62-68, in the parsers those
 * rounds had not reached.
 *
 * 1. parseAnnouncementInput read any unlisted level as "info", so an
 *    "urgent"/"exam " announcement posted as a plain notice; and
 *    parseExportRequest dropped a non-string scopeRef, so scope "all"
 *    with scopeRef: 123 queued the whole-collection export the ref
 *    was meant to narrow.
 * 2. parseAttemptItem read correct/skipped/flagged/revealed as
 *    `=== true || === 1`, so correct: "true" recorded a wrong answer
 *    in the student's stats and the pack counters; a non-string or
 *    over-long chosen/examId vanished the same way. The route also
 *    clamped percent (150 stored as a perfect 100, -5 as 0) and
 *    dropped a non-string examId.
 * 3. parseReviewItem clipped clientReviewId at 64 chars — the dedupe
 *    identity — so two reviews sharing a 64-char prefix read as one
 *    duplicate and the second was dropped; a non-string id dropped
 *    dedupe entirely.
 * 4. Push preferences read an unlisted language / non-string timezone
 *    / non-number dueCount as "keep the stored value" answering ok,
 *    and the Gemini-key save clipped an over-long key/model and
 *    clamped maxWait, storing a credential that could never work.
 *
 * Absent (and null where null already meant "none/keep") keeps each
 * default; every other present spelling refuses before any write.
 * Attempt ms/itemIndex keep their documented drop-past-the-cap: they
 * are bounded telemetry, not identity or outcome.
 */
import { describe, expect, it } from "vitest";
import { parseAnnouncementInput, parseExportRequest } from "../announcements";
import { parseAttemptItem } from "../attempts";
import { parseReviewItem } from "../reviews";
import rawIndex from "../index.ts?raw";
import { sourceText } from "./source-text";

const index = sourceText(rawIndex);

describe("announcement level and export ref must be listed/well-formed", () => {
  const valid = { title: "Exam moved", bodyMd: "Room 4 at 9" };

  it("absent level is info, listed levels are honoured", () => {
    expect(parseAnnouncementInput(valid)).toMatchObject({ ok: true, item: { level: "info" } });
    for (const level of ["info", "important", "exam"]) {
      expect(parseAnnouncementInput({ ...valid, level })).toMatchObject({ ok: true, item: { level } });
    }
  });

  it("an unlisted level refuses instead of posting as info", () => {
    for (const bad of ["urgent", "exam ", "EXAM", "", null, 1, true, {}]) {
      expect(parseAnnouncementInput({ ...valid, level: bad }), String(bad)).toEqual({
        ok: false,
        code: "invalid_level",
      });
    }
  });

  it("a present non-string/empty scopeRef refuses, null/absent is none", () => {
    expect(parseExportRequest({ scope: "all", scopeRef: null })).toMatchObject({ ok: true });
    expect(parseExportRequest({ scope: "all" })).toMatchObject({ ok: true });
    for (const bad of [123, true, {}, [], ""]) {
      expect(parseExportRequest({ scope: "all", scopeRef: bad }), String(bad)).toEqual({
        ok: false,
        code: "invalid_scope_ref",
      });
      expect(parseExportRequest({ scope: "pack", scopeRef: bad }), String(bad)).toEqual({
        ok: false,
        code: "invalid_scope_ref",
      });
    }
  });
});

describe("attempt flags/chosen/examId must be real spellings", () => {
  const valid = {
    source: "session", sessionId: "s1", packUid: "pack-a", itemId: "q1",
    correct: true, skipped: false, flagged: false, revealed: false, chosen: "2", ms: 9000,
  };

  it("booleans and the stored 0/1 spelling are honoured, absent is false", () => {
    expect(parseAttemptItem(valid)).toMatchObject({ ok: true, item: { correct: true, chosen: "2" } });
    expect(parseAttemptItem({ ...valid, correct: 1, skipped: 0 })).toMatchObject({
      ok: true, item: { correct: true, skipped: false },
    });
    const { correct: _c, ...noCorrect } = valid;
    expect(parseAttemptItem(noCorrect)).toMatchObject({ ok: true, item: { correct: false } });
  });

  it("a misspelled flag refuses the item instead of recording the opposite", () => {
    for (const field of ["correct", "skipped", "flagged", "revealed"] as const) {
      for (const bad of ["true", "false", "yes", 2, -1, null, {}]) {
        expect(parseAttemptItem({ ...valid, [field]: bad }), `${field}=${String(bad)}`).toEqual({
          ok: false,
          code: "invalid_item_flags",
        });
      }
    }
  });

  it("a present non-string/over-long chosen or examId refuses, null is none", () => {
    expect(parseAttemptItem({ ...valid, chosen: null, examId: null })).toMatchObject({
      ok: true, item: { chosen: null, examId: null },
    });
    for (const bad of [2, true, {}, "", "x".repeat(17)]) {
      expect(parseAttemptItem({ ...valid, chosen: bad }), String(bad)).toEqual({
        ok: false,
        code: "invalid_chosen",
      });
    }
    for (const bad of [2, true, {}, "", "x".repeat(129)]) {
      expect(parseAttemptItem({ ...valid, examId: bad }), String(bad)).toEqual({
        ok: false,
        code: "invalid_exam_id",
      });
    }
  });

  it("the route refuses a present percent outside 0-100 and any present examId", () => {
    expect(index).toContain("percent must be a number between 0 and 100");
    // Official exams are graded server-side; a present examId on the
    // practice-session ingest is a fabricated linkage and refuses whole.
    expect(index).toContain("examId is not accepted on practice-session ingest");
    expect(index).not.toContain('percent: typeof body?.percent === "number" ? body.percent : null');
  });
});

describe("review clientReviewId is an identity, never clipped or dropped", () => {
  const state = {
    state: "review", dueAt: Date.now() + 86400_000, stability: 1, difficulty: 5,
    elapsedDays: 1, scheduledDays: 1, learningStep: 0, reps: 1, lapses: 0,
  };
  const valid = { cardId: "c1", rating: 3, reviewedAt: 5, state };

  it("absent/null is no dedupe id, a well-formed id is kept whole", () => {
    expect(parseReviewItem(valid)).toMatchObject({ ok: true, item: { clientReviewId: null } });
    expect(parseReviewItem({ ...valid, clientReviewId: null })).toMatchObject({
      ok: true, item: { clientReviewId: null },
    });
    const id64 = "x".repeat(64);
    expect(parseReviewItem({ ...valid, clientReviewId: id64 })).toMatchObject({
      ok: true, item: { clientReviewId: id64 },
    });
  });

  it("over-long/non-string/empty/control-char ids refuse instead of colliding", () => {
    for (const bad of ["x".repeat(65), "", 123, true, {}, "dev\u0001-1"]) {
      expect(parseReviewItem({ ...valid, clientReviewId: bad }), String(bad)).toEqual({
        ok: false,
        code: "invalid_client_review_id",
      });
    }
  });
});

describe("push preferences and Gemini key refuse present-but-invalid fields", () => {
  it("push language/timezone/dueCount are parsed, not read as keep-stored", () => {
    expect(index).toContain("language must be en or ar");
    expect(index).toContain("timezone must be a string");
    expect(index).toContain("dueCount must be a number");
    expect(index).not.toContain('const timezone = typeof body.timezone === "string" ? body.timezone.slice(0, 64) : null');
  });

  it("the Gemini save refuses clipped/clamped values instead of storing them", () => {
    expect(index).toContain("apiKey must be at most 200 characters");
    expect(index).toContain("model must be at most 80 characters");
    expect(index).toContain("maxWait must be a number between 5 and 120");
    expect(index).not.toContain("body.apiKey.trim().slice(0, 200)");
    expect(index).not.toContain("body.model.trim().slice(0, 80)");
    expect(index).not.toContain("Math.min(120, Math.max(5, body.maxWait))");
  });
});
