/**
 * Round 77: OCC tokens and query flag/slot/window params still changed
 * meaning silently, the same family as rounds 62-76, in the doors those
 * rounds had not reached. Absent keeps each default; every other
 * present spelling refuses before any write, scan or parse.
 *
 * 1. expectedUpdatedAt: "" (and null) read as "no token" on every
 *    draft-write door (admin draft PUT, bundle import, sync-from-live,
 *    MCP update/patch), so a caller who meant to guard against a stale
 *    read blind-overwrote newer work answering ok; "123", 1.5 and true
 *    coerced through Number() to a token nobody minted.
 * 2. Query flags/slots: slot=drafy served the status-driven slot (the
 *    published body where the draft was asked for),
 *    skipBinaryArtifactBody=yes paid the multi-megabyte body read,
 *    raw=yes returned binary bytes as corrupted text JSON, count=yes
 *    skipped the content total, cascade=yes read as no-cascade, and
 *    conversation=<65 chars> (or empty) read/wrote/deleted the DEFAULT
 *    assistant conversation instead of the named one.
 * 3. Search window: limit=10abc/1.5 read as 10/1, limit=999 clamped
 *    to 50, offset=-5 clamped to the first page — a different window
 *    than asked, answering ok.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import { parseExpectedUpdatedAt } from "../core";
import rawAdmin from "../admin.ts?raw";
import rawAi from "../ai.ts?raw";
import rawExams from "../exams.ts?raw";
import rawIndex from "../index.ts?raw";
import rawGuard from "../publish-guard.ts?raw";
import rawTools from "../mcp/tools.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const ai = sourceText(rawAi);
const exams = sourceText(rawExams);
const index = sourceText(rawIndex);
const guard = sourceText(rawGuard);
const tools = sourceText(rawTools);

describe("expectedUpdatedAt must be a minted token or absent", () => {
  it("absent is undefined, integer stamps pass", () => {
    expect(parseExpectedUpdatedAt(undefined)).toBeUndefined();
    expect(parseExpectedUpdatedAt(0)).toBe(0);
    expect(parseExpectedUpdatedAt(1730000000000)).toBe(1730000000000);
  });

  it("empty, null, string, fractional, boolean and negative refuse", () => {
    for (const raw of ["", null, "1730000000000", 1.5, true, -1, NaN, {}, []]) {
      expect(parseExpectedUpdatedAt(raw), String(raw)).toBeNull();
    }
  });

  it("every draft-write door uses the shared parser", () => {
    expect(admin).toContain("parseExpectedUpdatedAt(spec.expectedUpdatedAt)");
    expect(admin).toContain("parseIntParam(expected, 0, Number.MAX_SAFE_INTEGER)");
    expect(guard).toContain("parseExpectedUpdatedAt(expectedUpdatedAt)");
    expect(tools).toContain("parseExpectedUpdatedAt(expectedUpdatedAt)");
    expect(tools).toContain("parseExpectedUpdatedAt(args?.expectedUpdatedAt)");
  });
});

describe("query flags and slots refuse unknown spellings", () => {
  it("slot names draft/pending/published or refuses", () => {
    expect(admin).toContain('parseOptionalEnum(url.searchParams.get("slot") ?? undefined, ["draft", "pending", "published"] as const)');
  });

  it("skipBinaryArtifactBody, raw and count are tri-state", () => {
    expect(admin).toContain('skipParam !== null && skipParam !== "1" && skipParam !== "0"');
    expect(admin).toContain('rawParam !== null && rawParam !== "1" && rawParam !== "0"');
    expect(admin).toContain('countParam !== null && countParam !== "1" && countParam !== "0"');
  });

  it("cascade is tri-state on the destructive folder delete", () => {
    expect(exams).toContain('cascadeParam !== null && cascadeParam !== "1" && cascadeParam !== "0"');
  });

  it("a present conversation id must name a conversation, not default", () => {
    expect(ai).toContain('requested !== null && (requested.length === 0 || requested.length > 64)');
  });
});

describe("search window refuses instead of clamping or partial-parsing", () => {
  it("limit/offset go through parseIntParam with their bounds", () => {
    expect(index).toContain('parseIntParam(url.searchParams.get("limit"), 1, 50)');
    expect(index).toContain('parseIntParam(url.searchParams.get("offset"), 0, 500)');
  });
});
