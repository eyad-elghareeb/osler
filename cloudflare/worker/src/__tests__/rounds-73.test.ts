/**
 * Round 73: present-but-invalid fields still changed meaning silently,
 * the same family as rounds 62-72, in the doors those rounds had not
 * reached.
 *
 * 1. Exam convert: targetType "exam"/"Bank"/123 fell back to "quiz",
 *    converting the pack into a different engine than the one named.
 * 2. Written grading feedback: over-long feedback was clipped at 2000
 *    on every door (manual queue, JSON import, CSV import) and a
 *    non-string feedback was dropped/kept-stale while the score
 *    landed — the student reads feedback the grader never wrote.
 * 3. MCP tracker edits: rename clipped titles at 200, and setNotes
 *    read a non-string notes as "" — wiping the card's notes — and
 *    clipped over-long notes at 10,000.
 * 4. Question-bank student filters: chapter/tag params past 100 were
 *    silently dropped, so the custom test quietly covered fewer
 *    topics than the student picked.
 * 5. Voice relay prepare: an unknown funding word read as "instance",
 *    billing the instance for a session meant to be student-funded.
 *
 * Absent/null keeps each default; every other present spelling
 * refuses (or, in the bulk doors, counts invalid / skips with a
 * reason) before any write. No new user-facing strings, so no Arabic
 * translation is owed.
 */
import { describe, expect, it } from "vitest";
import { normalizeGradingCsv, normalizeGradingImport } from "../exams";
import rawExams from "../exams.ts?raw";
import rawBanks from "../question-banks.ts?raw";
import rawStudentTools from "../mcp/student-tools.ts?raw";
import rawVoiceRelay from "../voice-relay.ts?raw";
import { sourceText } from "./source-text";

const exams = sourceText(rawExams);
const banks = sourceText(rawBanks);
const studentTools = sourceText(rawStudentTools);
const voiceRelay = sourceText(rawVoiceRelay);

describe("grading feedback refuses instead of clipping", () => {
  it("JSON import counts over-long or non-string feedback invalid", () => {
    const { grades, invalid } = normalizeGradingImport([
      { attemptId: "a1", questionId: "w1", score: 90, feedback: "x".repeat(2001) },
      { attemptId: "a1", questionId: "w2", score: 90, feedback: 42 },
      { attemptId: "a1", questionId: "w3", score: 90, feedback: "y".repeat(2000) },
      { attemptId: "a1", questionId: "w4", score: 90 },
      { attemptId: "a1", questionId: "w5", score: 90, feedback: null },
    ]);
    expect(grades.map((g) => g.questionId)).toEqual(["w3", "w4", "w5"]);
    expect(grades[0].feedback).toHaveLength(2000);
    expect(invalid).toBe(2);
  });

  it("CSV import counts an over-long feedback row invalid", () => {
    const csv = [
      "attemptId,questionId,score,feedback",
      `a1,w1,90,${"x".repeat(2001)}`,
      "a1,w2,80,good",
    ].join("\n");
    const { grades, invalid } = normalizeGradingCsv(csv);
    expect(grades).toEqual([{ attemptId: "a1", questionId: "w2", score: 80, feedback: "good" }]);
    expect(invalid).toBe(1);
  });

  it("CSV import counts a blank or non-decimal score invalid, never zero", () => {
    const csv = [
      "attemptId,questionId,score,feedback",
      "a1,w1,,unfilled",
      "a1,w2,0x10,hex",
      "a1,w3,1e2,exponent",
      "a1,w4, 87.5 ,decimal",
      "a1,w5,0,an explicit zero still grades",
    ].join("\n");
    const { grades, invalid } = normalizeGradingCsv(csv);
    expect(grades).toEqual([
      { attemptId: "a1", questionId: "w4", score: 87.5, feedback: "decimal" },
      { attemptId: "a1", questionId: "w5", score: 0, feedback: "an explicit zero still grades" },
    ]);
    expect(invalid).toBe(3);
  });

  it("the manual queue refuses before grading, never clips", () => {
    expect(exams).toContain("feedback must be a string of at most 2000 characters");
    expect(exams).not.toContain("feedback: feedback.slice(0, 2000)");
  });
});

describe("exam convert names its engine or refuses", () => {
  it("a present-but-unknown targetType is a 400, not a quiz", () => {
    expect(exams).toContain('parseOptionalEnum(body?.targetType, ["quiz", "bank"] as const)');
    expect(exams).not.toContain('body?.targetType === "bank" ? "bank" : "quiz"');
  });
});

describe("MCP tracker edits refuse instead of clipping or wiping", () => {
  it("rename over 200 and setNotes non-string/over-long skip with a reason", () => {
    expect(studentTools).toContain("rename title must be at most 200 characters");
    expect(studentTools).toContain("setNotes needs notes as a string of at most 10000 characters");
    expect(studentTools).not.toContain("title: title.slice(0, 200)");
    expect(studentTools).not.toContain("notes: notes.slice(0, 10_000)");
  });
});

describe("question-bank filters refuse past the bound", () => {
  it("more than 100 distinct chapters/tags is a 400, not a narrower test", () => {
    expect(banks).toContain("at most 100 chapter and 100 tag filters");
    expect(banks).not.toContain('getAll("chapter").slice(0, 100)');
    expect(banks).not.toContain('getAll("tag").slice(0, 100)');
  });
});

describe("voice relay funding refuses unknown words", () => {
  it("only student/instance prepare; anything else is a 400", () => {
    expect(voiceRelay).toContain('body.funding !== "student" && body.funding !== "instance"');
    expect(voiceRelay).not.toContain('body.funding === "student" ? "student" : "instance"');
  });
});
