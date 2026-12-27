/**
 * Round 78: blank filter/cursor params still widened silently, the same
 * family as rounds 62-77, in the doors those rounds had not reached.
 * Absent keeps each default; a present-but-blank spelling refuses
 * before any scan or export.
 *
 * 1. Grading export: examId= (or whitespace) widened to every exam's
 *    pending written answers, model answers included, answering ok.
 * 2. List filters: tickets status= listed every ticket, content
 *    status= listed published, content semester= listed every
 *    semester, bank questions status= listed every status, and the
 *    student custom test difficulty= dropped the difficulty filter.
 * 3. Cursors: r2-keys, qbank-analysis flags and support threads all
 *    read a blank cursor as the first page answering ok, so a walk
 *    that lost its cursor looped; flags cursor "qid:" also widened
 *    past the named flag to every code on that question.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import rawAdmin from "../admin.ts?raw";
import rawExams from "../exams.ts?raw";
import rawAnalysis from "../qbank-analysis.ts?raw";
import rawBanks from "../question-banks.ts?raw";
import rawSupport from "../support.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const exams = sourceText(rawExams);
const analysis = sourceText(rawAnalysis);
const banks = sourceText(rawBanks);
const support = sourceText(rawSupport);

describe("blank examId must not widen the grading export", () => {
  it("both export spellings refuse a present-but-blank examId", () => {
    expect(exams).toContain('examIdParam !== null && !examIdParam.trim()');
    expect(exams).toContain("examId must name an exam or be omitted");
  });
});

describe("blank list filters refuse instead of widening", () => {
  it("tickets and content status, content semester", () => {
    expect(admin).toContain('url.searchParams.get("status") !== null && statusParam !== "active"');
    expect(admin).toContain('url.searchParams.get("status") ?? "published"');
    expect(admin).toContain("semesterRaw !== null && !semesterRaw.trim()");
  });

  it("bank questions status and student difficulty", () => {
    expect(banks).toContain('ctx.url.searchParams.get("status") !== null && !status');
    expect(banks).toContain("difficulty !== null && !difficulty.trim()");
  });
});

describe("blank cursors refuse instead of restarting at page one", () => {
  it("r2-keys, flags and support threads", () => {
    expect(admin).toContain("r2Cursor !== null && !r2Cursor");
    expect(analysis).toContain('cursor !== null && (!cursor || cursor.startsWith(":") || cursor.endsWith(":"))');
    expect(support).not.toContain('rawCursor !== null && rawCursor !== ""');
    expect(support).toContain("if (rawCursor !== null) {");
  });
});
