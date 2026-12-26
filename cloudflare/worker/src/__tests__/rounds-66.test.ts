/**
 * Round 66: the publish-path flags still meant the opposite.
 *
 * 1. Admin publish read hybrid as `=== false ? off : on`, so
 *    hybrid: "false" still wrote the student-facing copy the operator
 *    asked to withhold; silent/allowMove/force read as `=== true`, so
 *    silent: "true" still queued the content-published notification
 *    (and approve had the same three). MCP publish_content,
 *    approve_content/bulk_approve_content and the published-file
 *    hotfixes (update/patch/set_review_weight) read allowMove/force/
 *    silent the same way, so silent: "true" still told students the
 *    questions changed.
 * 2. publish-staged read deferManifest as `=== true`, so
 *    deferManifest: "true" rebuilt the whole category manifest after
 *    every head-batch — the exact cost deferring exists to avoid.
 * 3. AI chat read stream as `!== false`, so stream: "false" streamed
 *    anyway, and the assistant turn read it as `=== true`, so
 *    stream: "true" silently answered with the single JSON shape.
 * 4. Exam PATCH read refreshQuestionCount as `=== true`, so
 *    refreshQuestionCount: "true" kept the stale stored count while
 *    answering ok.
 *
 * All of them now go through parseBooleanFlag (round 64): absent
 * keeps each default, a real boolean is honoured, every other
 * present spelling refuses before any write.
 */
import { describe, expect, it } from "vitest";
import { parseBooleanFlag } from "../core";
import rawAdmin from "../admin.ts?raw";
import rawAi from "../ai.ts?raw";
import rawExams from "../exams.ts?raw";
import rawTools from "../mcp/tools.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const ai = sourceText(rawAi);
const exams = sourceText(rawExams);
const tools = sourceText(rawTools);

describe("parseBooleanFlag contract the round relies on", () => {
  it("absent keeps the default, booleans are honoured, other spellings refuse", () => {
    expect(parseBooleanFlag(undefined, true)).toBe(true);
    expect(parseBooleanFlag(undefined, false)).toBe(false);
    expect(parseBooleanFlag(true, false)).toBe(true);
    expect(parseBooleanFlag(false, true)).toBe(false);
    for (const bad of ["false", "true", 0, 1, null, {}, []]) {
      expect(parseBooleanFlag(bad, true), String(bad)).toBeNull();
      expect(parseBooleanFlag(bad, false), String(bad)).toBeNull();
    }
  });
});

describe("admin publish / approve flags must be real booleans", () => {
  it("publish refuses present-but-not-boolean hybrid/allowMove/force/silent", () => {
    expect(admin).toContain("parseBooleanFlag(b.hybrid, true)");
    expect(admin).toContain("parseBooleanFlag(b.allowMove, false)");
    expect(admin).toContain("parseBooleanFlag(b.force, false)");
    expect(admin).toContain("parseBooleanFlag(b.silent, false)");
    expect(admin).not.toContain("b.hybrid === false");
    expect(admin).not.toContain("b.allowMove === true");
    expect(admin).not.toContain("b.force === true");
    expect(admin).not.toContain("b.silent === true");
  });

  it("publish-staged refuses present-but-not-boolean deferManifest", () => {
    expect(admin).toContain("parseBooleanFlag(body.deferManifest, false)");
    expect(admin).not.toContain("body.deferManifest === true");
    expect(admin).not.toContain("body.deferManifest !== true");
  });
});

describe("MCP publish / hotfix flags must be real booleans", () => {
  it("publish_content and approve refuse present-but-not-boolean", () => {
    expect(tools).toContain("parseBooleanFlag(args?.allowMove, false)");
    expect(tools).toContain("parseBooleanFlag(args?.force, false)");
    expect(tools).toContain("parseBooleanFlag(args?.silent, false)");
    expect(tools).toContain("parseBooleanFlag(allowMoveInput, false)");
    expect(tools).toContain("parseBooleanFlag(forceInput, false)");
    expect(tools).not.toContain("args?.allowMove === true");
    expect(tools).not.toContain("args?.force === true");
    expect(tools).not.toContain("args?.silent === true");
    expect(tools).not.toContain("allowMoveInput === true");
    expect(tools).not.toContain("forceInput === true");
  });
});

describe("AI stream flag must be a real boolean", () => {
  it("chat and assistant turn refuse present-but-not-boolean stream", () => {
    expect(ai).toContain("parseBooleanFlag(body.stream, true)");
    expect(ai).toContain("parseBooleanFlag(body?.stream, false)");
    expect(ai).not.toContain("body.stream !== false");
    expect(ai).not.toContain("body?.stream === true");
  });
});

describe("exam refreshQuestionCount must be a real boolean", () => {
  it("PATCH refuses present-but-not-boolean refreshQuestionCount", () => {
    expect(exams).toContain("parseBooleanFlag(body.refreshQuestionCount, false)");
    expect(exams).not.toContain("body.refreshQuestionCount === true");
  });
});
