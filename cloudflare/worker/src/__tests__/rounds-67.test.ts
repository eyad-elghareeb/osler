/**
 * Round 67: the nested flags rounds 64-66 left behind still meant the
 * opposite of what was asked.
 *
 * 1. createPack (create_content_pack / bulk_create_content_packs) read
 *    its per-pack flags by truthiness: publishImmediately: "false"
 *    PUBLISHED the pack to students, submit: "false" submitted it for
 *    review, and validateFirst: "false" validated anyway — while
 *    allowMove: "true" silently did not move. The assistant preview
 *    reads the same flags as `=== true`, so a proposal spelled
 *    publishImmediately: "false" previewed as a plain draft and then
 *    published on approval.
 * 2. Patch replace ops read `all` as `=== true`, so all: "true"
 *    replaced only the first occurrence and answered ok.
 * 3. Tracker setDone read done as `=== true`, so done: "true" marked
 *    the card not_started and unticked every checklist row; toggleTodo
 *    treated a present non-boolean done as "toggle", so done: "false"
 *    could tick the row it was asked to untick.
 * 4. list_content_objects read mineOnly by truthiness, so
 *    mineOnly: "false" narrowed the list to the caller's own packs.
 *
 * All of them now go through parseBooleanFlag (round 64): absent keeps
 * each default, a real boolean is honoured, and every other present
 * spelling refuses (ToolError / tracker skip) before any write.
 */
import { describe, expect, it } from "vitest";
import { parsePackSpecFlags } from "../mcp/tools";
import rawStudentTools from "../mcp/student-tools.ts?raw";
import rawTools from "../mcp/tools.ts?raw";
import { sourceText } from "./source-text";

const studentTools = sourceText(rawStudentTools);
const tools = sourceText(rawTools);

describe("per-pack create flags must be real booleans", () => {
  it("absent defaults off, real booleans are honoured", () => {
    expect(parsePackSpecFlags({})).toEqual({
      validateFirst: false,
      submit: false,
      publishImmediately: false,
      allowMove: false,
    });
    expect(
      parsePackSpecFlags({ validateFirst: true, submit: true, publishImmediately: false, allowMove: true }),
    ).toEqual({ validateFirst: true, submit: true, publishImmediately: false, allowMove: true });
  });

  it("a present non-boolean spelling refuses instead of meaning the opposite", () => {
    for (const key of ["validateFirst", "submit", "publishImmediately", "allowMove"] as const) {
      for (const bad of ["false", "true", 0, 1, null, {}, []]) {
        expect(parsePackSpecFlags({ [key]: bad }), `${key}=${String(bad)}`).toBeNull();
      }
    }
  });

  it("createPack parses the flags before writing and never reads them raw", () => {
    expect(tools).toContain("parsePackSpecFlags(spec)");
    expect(tools).not.toContain("if (spec?.validateFirst)");
    expect(tools).not.toContain("if (spec?.publishImmediately)");
    expect(tools).not.toContain("spec?.submit &&");
    expect(tools).not.toContain("(spec as any)?.allowMove === true");
  });
});

describe("patch replace op `all` must be a real boolean", () => {
  it("applyBodyOps refuses present-but-not-boolean all", () => {
    expect(tools).toContain("parseBooleanFlag(op.all, false)");
    expect(tools).not.toContain("op.all === true");
  });
});

describe("tracker done flags must be real booleans", () => {
  it("setDone skips a non-boolean done instead of unticking everything", () => {
    expect(studentTools).toContain("parseBooleanFlag(op?.done, false)");
    expect(studentTools).not.toContain("op?.done === true");
  });

  it("toggleTodo skips a present non-boolean done instead of toggling", () => {
    expect(studentTools).toContain("op?.done !== undefined && typeof op.done !== \"boolean\"");
  });
});

describe("list_content_objects mineOnly must be a real boolean", () => {
  it("refuses present-but-not-boolean mineOnly", () => {
    expect(tools).toContain("parseBooleanFlag(args?.mineOnly, false)");
    expect(tools).not.toContain("if (args?.mineOnly)");
    expect(tools).not.toContain("!args?.mineOnly");
  });
});
