/**
 * Round 76: list/filter/window query params still changed meaning
 * silently, the same family as rounds 62-75, in the doors those rounds
 * had not reached. Absent keeps each default; every other present
 * spelling refuses before any scan, pull or parse.
 *
 * 1. Admin users list: role=superadmin, hasPassword=yes, verified=2
 *    and sort=garbage dropped their constraint and listed everybody
 *    newest-first; guestsOnly=yes paid the account queries it asked
 *    to skip. Access requests status=approved listed the pending
 *    queue. Qbank-analysis flags class/status garbage dropped the
 *    filter and listed every flag. Student bank order=randm quietly
 *    served sequential questions.
 * 2. Sync pull: kinds= (empty) widened to every kind, kinds=notez
 *    answered an empty document set as if the student had no notes,
 *    and head=garbage paid the full pull. Edit-events since=garbage
 *    read as 0, the full replay; PDF maxPages=garbage/-5 read as
 *    400, the full parse, and maxPages=9999 clamped.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import { validateAdminUsersListParams } from "../admin-users";
import { parseIntParam } from "../core";
import { parseRequestedSyncKinds, SYNC_KINDS } from "../sync-docs";
import rawAdmin from "../admin.ts?raw";
import rawAnalysis from "../qbank-analysis.ts?raw";
import rawBanks from "../question-banks.ts?raw";
import rawIndex from "../index.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const analysis = sourceText(rawAnalysis);
const banks = sourceText(rawBanks);
const index = sourceText(rawIndex);

describe("admin users list filters refuse unknown values", () => {
  it("absent and every documented spelling pass", () => {
    expect(validateAdminUsersListParams({})).toBeNull();
    expect(validateAdminUsersListParams({
      role: "content_admin", hasPassword: "1", hasGoogle: "0", hasEmail: "1",
      hasKey: "0", verified: "1", sort: "username",
    })).toBeNull();
    for (const role of ["student", "content_admin", "admin"]) {
      expect(validateAdminUsersListParams({ role })).toBeNull();
    }
    for (const sort of ["newest", "oldest", "username", "name", "updated"]) {
      expect(validateAdminUsersListParams({ sort })).toBeNull();
    }
  });

  it("present-but-invalid role, tri-state or sort refuses, naming the field", () => {
    expect(validateAdminUsersListParams({ role: "superadmin" })).toContain("role");
    expect(validateAdminUsersListParams({ role: "" })).toContain("role");
    expect(validateAdminUsersListParams({ hasPassword: "yes" })).toContain("hasPassword");
    expect(validateAdminUsersListParams({ hasGoogle: "true" })).toContain("hasGoogle");
    expect(validateAdminUsersListParams({ hasEmail: "" })).toContain("hasEmail");
    expect(validateAdminUsersListParams({ hasKey: "2" })).toContain("hasKey");
    expect(validateAdminUsersListParams({ verified: "2" })).toContain("verified");
    expect(validateAdminUsersListParams({ sort: "garbage" })).toContain("sort");
    expect(validateAdminUsersListParams({ sort: "constructor" })).toContain("sort");
  });

  it("the route validates before the list query and guestsOnly is tri-state", () => {
    expect(admin).toContain("validateAdminUsersListParams(usersParams)");
    expect(admin).toContain('guestsOnlyParam !== null && guestsOnlyParam !== "1" && guestsOnlyParam !== "0"');
  });
});

describe("access-request and analysis-flag filters are enums", () => {
  it("access status approved refuses instead of listing pending", () => {
    expect(admin).toContain('parseOptionalEnum(url.searchParams.get("status") ?? undefined, ["pending", "all"] as const)');
  });

  it("analysis class/status garbage refuses instead of listing every flag", () => {
    expect(analysis).toContain("parseOptionalEnum(ctx.url.searchParams.get(\"class\") ?? undefined, ANALYSIS_CLASSES)");
    expect(analysis).toContain('parseOptionalEnum(ctx.url.searchParams.get("status") ?? undefined, ["open", "agreed", "ignored"] as const)');
  });

  it("student bank order names sequential/random or refuses", () => {
    expect(banks).toContain('parseOptionalEnum(ctx.url.searchParams.get("order") ?? undefined, ["sequential", "random"] as const)');
  });
});

describe("sync pull kinds must name known kinds", () => {
  it("absent is undefined (every kind), known lists pass in order", () => {
    expect(parseRequestedSyncKinds(null)).toBeUndefined();
    expect(parseRequestedSyncKinds("settings")).toEqual(["settings"]);
    expect(parseRequestedSyncKinds(SYNC_KINDS.join(","))).toEqual([...SYNC_KINDS]);
    expect(parseRequestedSyncKinds("notes, qbank")).toEqual(["notes", "qbank"]);
  });

  it("empty, unknown, blank-entry and duplicate lists refuse", () => {
    for (const raw of ["", "notez", "notes,notez", "notes,,qbank", "notes,", ",notes", "notes,notes", " highlights", "highlights"]) {
      expect(parseRequestedSyncKinds(raw), raw).toBeNull();
    }
  });

  it("the route refuses before the pull and head is tri-state", () => {
    expect(index).toContain("parseRequestedSyncKinds(url.searchParams.get(\"kinds\"))");
    expect(index).toContain('headParam !== null && headParam !== "true" && headParam !== "1" && headParam !== "false" && headParam !== "0"');
  });
});

describe("bounded integer params refuse instead of clamping or zeroing", () => {
  it("absent is undefined, in-range integers pass", () => {
    expect(parseIntParam(null, 0, 2_000_000_000)).toBeUndefined();
    expect(parseIntParam("0", 0, 2_000_000_000)).toBe(0);
    expect(parseIntParam("123", 1, 400)).toBe(123);
    expect(parseIntParam("400", 1, 400)).toBe(400);
  });

  it("garbage, fractions, signs and out-of-range refuse", () => {
    for (const raw of ["", "garbage", "1.5", "-5", "+5", " 5", "5 ", "05", "1e3", "401", "99999999999999999999"]) {
      expect(parseIntParam(raw, 1, 400), raw).toBeNull();
    }
    expect(parseIntParam("0", 1, 400)).toBeNull();
  });

  it("edit-events since and pdf maxPages go through it", () => {
    expect(index).toContain('parseIntParam(url.searchParams.get("since"), 0, 2_000_000_000)');
    expect(index).toContain('parseIntParam(url.searchParams.get("maxPages"), 1, 400)');
  });
});
