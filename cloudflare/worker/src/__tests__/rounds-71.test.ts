/**
 * Round 71: identity/profile fields in the access-request, cohort,
 * account and push parsers still changed meaning silently, the same
 * family as rounds 62-70, in the parsers those rounds had not reached.
 *
 * 1. parseAccessRequest clipped name at 80 and note at 500, and dropped
 *    a non-string note — the request filed under a name nobody typed,
 *    missing the end of the message the admin decides on.
 * 2. Cohort sortOrder went through Number() + trunc (`true`/`[]`/`""`
 *    ordered the registry, 2.9 became 2); a patch null label stored an
 *    empty label, null listed/guestOpen closed the batch, null
 *    sortOrder reset it to 0; a non-string semester slug fell through
 *    to `id`, filing the semester under a slug nobody named.
 * 3. Registration String()-coerced username/email/displayName (an
 *    object name stored as "[object Object]") and clipped the name;
 *    account PATCH kept the stored name/email for present-but-invalid
 *    spellings and clipped a long name; the admin user PATCH and MCP
 *    update_user did the same to displayName (and the admin reason was
 *    clipped/dropped); an unlisted token scope defaulted to
 *    content_admin, so a typo minted an authoring token.
 * 4. Push subscribe clipped endpoint/keys into a subscription that
 *    could never deliver; push unsubscribe read a present-but-invalid
 *    endpoint as absent and deleted EVERY subscription held.
 *
 * Absent/null keeps each default (email null/"" still clears, patch
 * dates still clear, absent unsubscribe endpoint still deletes all);
 * every other present spelling refuses before any write. The register
 * and account forms now cap the name at the same 80 the worker keeps.
 */
import { describe, expect, it } from "vitest";
import { parseAccessRequest } from "../access";
import { parseCohortPatch, parseCreateCohort, parseCreateSemester } from "../cohort-admin";
import rawAdmin from "../admin.ts?raw";
import rawIndex from "../index.ts?raw";
import rawTools from "../mcp/admin-tools.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const index = sourceText(rawIndex);
const tools = sourceText(rawTools);

describe("access requests never clip or drop identity fields", () => {
  it("a well-formed request, with or without a note, still parses", () => {
    expect(parseAccessRequest({ name: "Eyad", email: "a@b.co" })).toMatchObject({
      ok: true, value: { name: "Eyad", email: "a@b.co", note: null },
    });
    expect(parseAccessRequest({ name: "Eyad", email: "a@b.co", note: null }).ok).toBe(true);
    expect(parseAccessRequest({ name: "x".repeat(80), email: "a@b.co", note: "y".repeat(500) }).ok).toBe(true);
  });

  it("over-long or non-string name/note refuses instead of filing a cut copy", () => {
    expect(parseAccessRequest({ name: "x".repeat(81), email: "a@b.co" }).ok).toBe(false);
    expect(parseAccessRequest({ name: 123, email: "a@b.co" }).ok).toBe(false);
    expect(parseAccessRequest({ name: "A", email: "a@b.co", note: "y".repeat(501) }).ok).toBe(false);
    for (const bad of [5, true, {}, []]) {
      expect(parseAccessRequest({ name: "A", email: "a@b.co", note: bad }).ok).toBe(false);
    }
  });
});

describe("cohort fields refuse present-but-invalid spellings", () => {
  it("sortOrder is a whole number, as a number or numeric string", () => {
    expect(parseCreateCohort({ id: "ok", sortOrder: 9 })).toMatchObject({ ok: true, value: { sortOrder: 9 } });
    expect(parseCreateCohort({ id: "ok", sortOrder: "9" })).toMatchObject({ ok: true, value: { sortOrder: 9 } });
    expect(parseCreateCohort({ id: "ok" })).toMatchObject({ ok: true, value: { sortOrder: 0 } });
    for (const bad of [true, [], "", "  ", 2.9, "2.9", {}, "9x"]) {
      expect(parseCreateCohort({ id: "ok", sortOrder: bad }).ok, `sortOrder=${String(bad)}`).toBe(false);
    }
  });

  it("a patch null is not a clear/close/reset, except dates", () => {
    expect(parseCohortPatch({ label: null }).ok).toBe(false);
    expect(parseCohortPatch({ listed: null }).ok).toBe(false);
    expect(parseCohortPatch({ guestOpen: null }).ok).toBe(false);
    expect(parseCohortPatch({ sortOrder: null }).ok).toBe(false);
    expect(parseCohortPatch({ endsOn: null }).ok).toBe(true);
    expect(parseCohortPatch({ listed: false })).toEqual({ ok: true, value: { listed: false } });
  });

  it("a non-string semester slug refuses instead of falling through to id", () => {
    expect(parseCreateSemester({ slug: 9, id: "batch-61-s9" }, "batch-61").ok).toBe(false);
    expect(parseCreateSemester({ id: "batch-61-s9" }, "batch-61")).toMatchObject({
      ok: true, value: { slug: "batch-61-s9", id: "batch-61-s9" },
    });
    expect(parseCreateSemester({ slug: "s9" }, "batch-61")).toMatchObject({
      ok: true, value: { slug: "s9", id: "batch-61-s9" },
    });
  });
});

describe("route-level identity guards stay wired", () => {
  it("registration and account PATCH refuse coercion/clipping", () => {
    expect(index).not.toContain("String(body.displayName");
    expect(index).not.toContain("body.displayName.trim().slice(0, 80)");
    // The 1-80 cap and the spoofing-mark refusal live in the one
    // validDisplayName rule now; both doors must judge by it.
    expect(index).toContain("!validDisplayName(displayName)");
    expect(index).toContain("!validDisplayName(body.displayName)");
  });

  it("admin user PATCH, token scope and MCP rename refuse present-but-invalid", () => {
    expect(admin).toContain("invalid_display_name");
    expect(admin).toContain("invalid_reason");
    expect(admin).toContain("invalid_scope");
    expect(admin).not.toContain("body.displayName.trim().slice(0, 80)");
    expect(tools).toContain("displayName must contain 1-80 characters");
    expect(tools).not.toContain("args.displayName.trim().slice(0, 80)");
  });

  it("push subscribe/unsubscribe never clip or widen to delete-all", () => {
    expect(index).not.toContain("body.endpoint.slice(0, 1024)");
    expect(index).not.toContain("body.keys.p256dh.slice(0, 256)");
    expect(index).toContain("endpoint.length > 1024");
    expect(index).toContain("body.endpoint !== undefined");
  });
});
