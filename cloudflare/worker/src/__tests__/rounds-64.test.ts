/**
 * Round 64: flags spelled wrong must not mean the opposite.
 *
 * 1. parseExamConfig read shuffleQuestions/shuffleChoices as
 *    `=== true || === 1 ? 1 : 0`, so "true"/"1" stored an unshuffled
 *    exam answering ok — while notifyEmail in the same parser already
 *    refused every other spelling.
 * 2. parseAnnouncementInput read pinned lossily ("true" unpinned
 *    it), while publish in the same parser already refused
 *    non-booleans. (Unknown level still defaults to info: that
 *    downgrade is deliberate and pinned by announcements.test.ts.)
 * 3. Content import read dryRun as `=== true` and validateFirst as
 *    `!== false` in both the admin route and the MCP tool, so
 *    dryRun: "true" — a preview — wrote the drafts (patch_draft_body
 *    had the same read), and validateFirst: "false" validated
 *    anyway. All now go through one strict flag parser that refuses
 *    present-but-not-boolean.
 */
import { describe, expect, it } from "vitest";
import { parseAnnouncementInput } from "../announcements";
import { parseBooleanFlag } from "../core";
import { parseExamConfig } from "../exams";

/* ── 1. exam shuffle flags ──────────────────────────────────────── */

describe("exam shuffle flags must be real booleans", () => {
  const valid = { durationMinutes: 60, attemptsPolicy: "single", releasePolicy: "manual" };

  it("absent defaults off, booleans and 0/1 are honoured", () => {
    const absent = parseExamConfig(valid);
    expect(absent.ok && absent.values.shuffleQuestions).toBe(0);
    expect(absent.ok && absent.values.shuffleChoices).toBe(0);
    const on = parseExamConfig({ ...valid, shuffleQuestions: true, shuffleChoices: 1 });
    expect(on.ok && on.values.shuffleQuestions).toBe(1);
    expect(on.ok && on.values.shuffleChoices).toBe(1);
    const off = parseExamConfig({ ...valid, shuffleQuestions: false, shuffleChoices: 0 });
    expect(off.ok && off.values.shuffleQuestions).toBe(0);
    expect(off.ok && off.values.shuffleChoices).toBe(0);
  });

  it("other spellings are refused, never stored unshuffled", () => {
    for (const field of ["shuffleQuestions", "shuffleChoices"] as const) {
      for (const bad of ["true", "1", "false", null, {}, []]) {
        expect(parseExamConfig({ ...valid, [field]: bad }).ok, `${field}=${String(bad)}`).toBe(false);
      }
    }
  });
});

/* ── 2. announcement level + pinned ─────────────────────────────── */

describe("announcement pinned is not dropped silently", () => {
  const valid = { title: "Exam moved", bodyMd: "Sunday instead." };

  it("absent defaults info/unpinned, real values are honoured", () => {
    expect(parseAnnouncementInput(valid)).toMatchObject({
      ok: true, item: { level: "info", pinned: false },
    });
    expect(parseAnnouncementInput({ ...valid, level: "exam", pinned: true })).toMatchObject({
      ok: true, item: { level: "exam", pinned: true },
    });
    expect(parseAnnouncementInput({ ...valid, level: "important", pinned: 1 })).toMatchObject({
      ok: true, item: { level: "important", pinned: true },
    });
    expect(parseAnnouncementInput({ ...valid, level: "info", pinned: 0 })).toMatchObject({
      ok: true, item: { level: "info", pinned: false },
    });
  });

  it("a non-boolean pinned is refused, never stored unpinned", () => {
    for (const bad of ["true", "1", null, {}, []]) {
      expect(parseAnnouncementInput({ ...valid, pinned: bad }), `pinned=${String(bad)}`).toEqual({
        ok: false, code: "invalid_pinned",
      });
    }
  });
});

/* ── 3. import dryRun / validateFirst flag parser ───────────────── */

describe("parseBooleanFlag refuses present-but-not-boolean", () => {
  it("absent takes the fallback, booleans are honoured", () => {
    expect(parseBooleanFlag(undefined, false)).toBe(false);
    expect(parseBooleanFlag(undefined, true)).toBe(true);
    expect(parseBooleanFlag(true, false)).toBe(true);
    expect(parseBooleanFlag(false, true)).toBe(false);
  });

  it("every other spelling is null (refuse), never the opposite", () => {
    for (const bad of ["true", "false", 1, 0, null, {}, []]) {
      expect(parseBooleanFlag(bad, false), `flag=${String(bad)}`).toBeNull();
      expect(parseBooleanFlag(bad, true), `flag=${String(bad)}`).toBeNull();
    }
  });
});
