/**
 * Round 65: the flags round 64 left behind still meant the opposite.
 *
 * 1. Push preferences read contentEnabled as `=== false ? 0 : 1` and
 *    reviewEnabled by truthiness, so "false"/0/null turned content
 *    notifications ON and "false" turned review reminders ON — the
 *    student who spelled "off" wrong got notified anyway, answering ok.
 * 2. MCP question_read read reveal as `!!args.reveal`, so
 *    reveal: "false" revealed correct answers and explanations.
 *    list_folder_icons read includeAssignments as `!== false`
 *    ("false" included them) and export_content_packs read
 *    includeImages as `=== true` ("true" silently left the images
 *    out of the bundle).
 * 3. Copy-prefix read overwrite/abandon as `=== true` on both the
 *    admin route and the MCP tool, so abandon: "true" did not
 *    abandon — it ran the copy and re-planted the marker the
 *    operator was trying to clear — and overwrite: "true" skipped
 *    every existing key while answering ok.
 *
 * All of them now go through parseBooleanFlag (round 64): absent
 * keeps each default, a real boolean is honoured, every other
 * present spelling refuses.
 */
import { describe, expect, it } from "vitest";
import { parsePushPreferenceFlags } from "../push";
import rawAdmin from "../admin.ts?raw";
import rawFolderIcons from "../mcp/folder-icon-tools.ts?raw";
import rawIndex from "../index.ts?raw";
import rawStudentTools from "../mcp/student-tools.ts?raw";
import rawTools from "../mcp/tools.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const folderIcons = sourceText(rawFolderIcons);
const index = sourceText(rawIndex);
const studentTools = sourceText(rawStudentTools);
const tools = sourceText(rawTools);

/* ── 1. push preference flags ───────────────────────────────────── */

describe("push preference flags must be real booleans", () => {
  it("absent keeps the stored value, booleans are honoured", () => {
    expect(parsePushPreferenceFlags({}, null, false)).toEqual({
      ok: true, contentEnabled: null, reviewEnabled: null,
    });
    expect(parsePushPreferenceFlags({ contentEnabled: false }, null, false)).toEqual({
      ok: true, contentEnabled: 0, reviewEnabled: null,
    });
    expect(parsePushPreferenceFlags({ contentEnabled: true, reviewEnabled: true }, "07:30", true)).toEqual({
      ok: true, contentEnabled: 1, reviewEnabled: 1,
    });
    // Enabling reviews while naming an empty time still turns them off,
    // and enabling without naming a time keeps the stored one.
    expect(parsePushPreferenceFlags({ reviewEnabled: true }, null, true)).toEqual({
      ok: true, contentEnabled: null, reviewEnabled: 0,
    });
    expect(parsePushPreferenceFlags({ reviewEnabled: true }, null, false)).toEqual({
      ok: true, contentEnabled: null, reviewEnabled: 1,
    });
    expect(parsePushPreferenceFlags({ reviewEnabled: false }, "07:30", true)).toEqual({
      ok: true, contentEnabled: null, reviewEnabled: 0,
    });
  });

  it("other spellings refuse, never enable what was spelled off", () => {
    for (const field of ["contentEnabled", "reviewEnabled"] as const) {
      for (const bad of ["false", "true", 0, 1, null, {}, []]) {
        expect(parsePushPreferenceFlags({ [field]: bad }, "07:30", true), `${field}=${String(bad)}`)
          .toEqual({ ok: false, field });
      }
    }
  });

  it("the preferences route refuses through the parser", () => {
    expect(index).toContain("parsePushPreferenceFlags(body, reminderTime, hasReminder)");
    expect(index).not.toContain("body.contentEnabled === false ? 0 : 1");
  });
});

/* ── 2. MCP reveal / include flags ──────────────────────────────── */

describe("MCP flags must be real booleans", () => {
  it("question_read reveal refuses present-but-not-boolean", () => {
    expect(studentTools).toContain("parseBooleanFlag(args.reveal, false)");
    expect(studentTools).not.toContain("!!args.reveal");
  });

  it("includeAssignments / includeImages refuse present-but-not-boolean", () => {
    expect(folderIcons).toContain("parseBooleanFlag(args?.includeAssignments, true)");
    expect(folderIcons).not.toContain("args?.includeAssignments !== false");
    expect(tools).toContain("parseBooleanFlag(args?.includeImages, false)");
    expect(tools).not.toContain("args?.includeImages === true");
  });
});

/* ── 3. copy-prefix overwrite / abandon ─────────────────────────── */

describe("copy-prefix flags must be real booleans", () => {
  it("the admin route refuses present-but-not-boolean", () => {
    expect(admin).toContain("parseBooleanFlag(raw?.overwrite, false)");
    expect(admin).toContain("parseBooleanFlag(raw?.abandon, false)");
    expect(admin).not.toContain("raw?.overwrite === true");
    expect(admin).not.toContain("raw?.abandon === true");
  });

  it("the MCP tool refuses present-but-not-boolean", () => {
    expect(tools).toContain("parseBooleanFlag(args?.overwrite, false)");
    expect(tools).not.toContain("args?.overwrite === true");
  });
});
