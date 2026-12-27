/**
 * Round 68: enum/filter/language fields still meant something other
 * than what was asked, the same family as the boolean rounds 64-67.
 *
 * 1. Content language was read as `=== "ar" ? "ar" : "en"` (MCP
 *    createPack / create_content_draft / import, admin import), so
 *    language: "arabic" filed an Arabic pack as English answering ok;
 *    the admin create route stored the raw word (`body.language ||
 *    "en"`), which no en/ar filter could ever find again.
 * 2. List/search filters dropped unknown values: list_content_objects
 *    status/contentType/language (and a non-string cohortId, which
 *    dropped the cohort narrowing), search_content language,
 *    list_tickets status/category/q, list_review_queue status
 *    ("approved" listed the pending queue), and the admin content /
 *    ticket lists (unknown status listed published / everything).
 * 3. Ticket updates dropped a present-but-unknown half: status
 *    "closed" with a reply landed the reply and bumped the version
 *    with the ticket still open, a non-string reply vanished, an
 *    over-long reply was cut at 2000 chars, and the admin PATCH
 *    cleared the stored reply when the field was simply absent.
 * 4. The content-backup route read an absent/non-string action as
 *    "start", so a malformed call minted a backup run.
 *
 * All of them now go through parseOptionalEnum / parseContentLanguage
 * (core): absent keeps each default, a listed value is honoured, and
 * every other present spelling refuses before any write.
 */
import { describe, expect, it } from "vitest";
import { parseContentLanguage, parseOptionalEnum } from "../core";
import rawAdmin from "../admin.ts?raw";
import rawTools from "../mcp/tools.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const tools = sourceText(rawTools);

describe("parseOptionalEnum refuses present-but-unlisted", () => {
  it("absent is undefined, listed values are honoured", () => {
    expect(parseOptionalEnum(undefined, ["a", "b"] as const)).toBeUndefined();
    expect(parseOptionalEnum("a", ["a", "b"] as const)).toBe("a");
    expect(parseOptionalEnum("b", ["a", "b"] as const)).toBe("b");
  });

  it("every other present spelling is null", () => {
    for (const bad of ["A", " a", "", null, 0, 1, true, {}, []]) {
      expect(parseOptionalEnum(bad, ["a", "b"] as const), String(bad)).toBeNull();
    }
  });
});

describe("parseContentLanguage refuses present-but-not-en/ar", () => {
  it("absent defaults to English, en/ar are honoured", () => {
    expect(parseContentLanguage(undefined)).toBe("en");
    expect(parseContentLanguage("en")).toBe("en");
    expect(parseContentLanguage("ar")).toBe("ar");
  });

  it("near-miss spellings refuse instead of filing as English", () => {
    for (const bad of ["arabic", "AR", "En", "", null, 1, true, {}, []]) {
      expect(parseContentLanguage(bad), String(bad)).toBeNull();
    }
  });

  it("every create/import path parses it and none reads it raw", () => {
    expect(tools).toContain("parseContentLanguage(spec?.language)");
    expect(tools).toContain("parseContentLanguage(args?.language)");
    expect(admin).toContain("parseContentLanguage(body.language)");
    expect(admin).toContain("parseContentLanguage(spec.language)");
    expect(tools).not.toContain('spec?.language === "ar"');
    expect(tools).not.toContain('args?.language === "ar"');
    expect(admin).not.toContain('body.language || "en"');
    expect(admin).not.toContain('spec.language === "ar"');
  });
});

describe("list/search filters refuse unknown values instead of widening", () => {
  it("MCP content list, search, review queue and ticket list parse their filters", () => {
    expect(tools).toContain('parseOptionalEnum(args?.status, ["draft", "pending", "rejected", "published", "all"] as const)');
    expect(tools).toContain("parseOptionalEnum(args?.contentType, CONTENT_TYPES)");
    expect(tools).toContain('parseOptionalEnum(args?.language, ["en", "ar"] as const)');
    expect(tools).toContain('parseOptionalEnum(args?.status, ["pending", "rejected"] as const)');
    expect(tools).toContain('parseOptionalEnum(args?.status, ["open", "in_progress", "resolved", "all"] as const)');
    expect(tools).toContain('parseOptionalEnum(args?.category, ["bug", "content", "feature", "other"] as const)');
    expect(tools).not.toContain('args?.status === "rejected" ? "rejected" : "pending"');
    expect(tools).not.toContain('["draft", "pending", "rejected", "published"].includes(args?.status)');
  });

  it("admin content/ticket lists refuse an unknown status", () => {
    expect(admin).toContain('status must be draft, pending, published, rejected or all');
    expect(admin).toContain('status must be active, open, in_progress, resolved or all');
    expect(admin).not.toContain('? status : "published"');
  });
});

describe("ticket updates refuse a present-but-unknown half", () => {
  it("MCP update_ticket parses status and refuses a non-string/over-long reply", () => {
    expect(tools).toContain('parseOptionalEnum(args?.status, ["open", "in_progress", "resolved"] as const)');
    expect(tools).toContain("reply must be at most 2000 characters");
    expect(tools).not.toContain("args.reply.trim().slice(0, 2000)");
  });

  it("admin PATCH parses status, keeps an absent reply, clears only on null", () => {
    expect(admin).toContain('parseOptionalEnum(body.status, ["open", "in_progress", "resolved"] as const)');
    expect(admin).toContain("body.reply === undefined ? undefined : body.reply === null ? null");
    expect(admin).not.toContain("body.reply.trim().slice(0, 2000)");
  });
});

describe("content-backup action must be named", () => {
  it("absent/non-string action refuses instead of starting a backup", () => {
    expect(admin).toContain('parseOptionalEnum(body?.action, ["start", "chunk", "verify", "restore", "restore-dry-run", "restore-abandon"] as const)');
    expect(admin).not.toContain('typeof body?.action === "string" ? body.action : "start"');
  });
});
