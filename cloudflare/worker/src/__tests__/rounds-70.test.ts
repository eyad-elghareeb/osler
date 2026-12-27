/**
 * Round 70: identity/scope fields in the grant, invite and support
 * parsers still changed meaning silently, the same family as rounds
 * 62-69, in the parsers those rounds had not reached.
 *
 * 1. parseGrant clipped subjectId/planId/packId at their ceilings
 *    (a grant landing on the subject/plan/pack sharing the prefix),
 *    clipped a long cohort/semester slug to a valid one, and dropped
 *    a non-string scope to null — an instance-wide grant where a
 *    batch-scoped one was asked for. A non-string note vanished and
 *    a long one was cut.
 * 2. parseGrantInput (staff grants, which can mint an admin) fell
 *    through a non-string userId to username, silently picked
 *    userId when both named different accounts, and dropped/clipped
 *    the note the same way.
 * 3. parseMintInvite read maxUses/expiresInDays through Number()
 *    and Math.floor: `true` minted a one-use/one-day invite and
 *    2.9 uses minted 2. Its note was clipped at 200.
 * 4. The support filing route sliced subject/message at their caps,
 *    sliced the serialised context at 16,000 chars (storing JSON no
 *    reader can parse), and dropped a non-object context, an
 *    over-long context threadId (a follow-up filed as a new thread)
 *    and a malformed access token. parseSupportTicketCreate now
 *    refuses present-but-invalid before any write; the real client
 *    already caps these fields on the device.
 *
 * Absent/null keeps each default (numeric strings stay for invite
 * counts, as the panel has always been able to send "5").
 */
import { describe, expect, it } from "vitest";
import { parseMintInvite } from "../access";
import { parseBillingSettings, parseGrant } from "../entitlements";
import { parseGrantInput } from "../staff-scope";
import { parseSupportTicketCreate } from "../support";

const NOW = 1_790_000_000_000;
const BILLING = parseBillingSettings({
  plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month" }],
  paidPacks: ["qbank/2026-cardio"],
});

describe("paid grants never clip or drop identity/scope", () => {
  const valid = { subjectType: "user", subjectId: "u1", kind: "plan", planId: "pro" };

  it("a well-formed grant, scoped or not, still parses", () => {
    expect(parseGrant(valid, BILLING, NOW)).toMatchObject({ ok: true, value: { subjectId: "u1", itemKey: "pro", cohortId: null } });
    expect(parseGrant({ ...valid, cohortId: "batch-61", semesterId: "batch-61-s9", note: "paid cash" }, BILLING, NOW))
      .toMatchObject({ ok: true, value: { cohortId: "batch-61", semesterId: "batch-61-s9", note: "paid cash" } });
    expect(parseGrant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/2026-cardio" }, BILLING, NOW))
      .toMatchObject({ ok: true, value: { itemKey: "qbank/2026-cardio" } });
  });

  it("over-long subject/plan/pack ids refuse instead of landing on the prefix twin", () => {
    expect(parseGrant({ ...valid, subjectId: "u".repeat(81) }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ ...valid, subjectId: 123 }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ ...valid, planId: `pro${"x".repeat(38)}` }, BILLING, NOW).ok).toBe(false);
    expect(
      parseGrant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: `qbank/${"x".repeat(155)}` }, BILLING, NOW).ok,
    ).toBe(false);
  });

  it("a non-string or over-long scope refuses instead of widening or re-pointing the grant", () => {
    for (const bad of [123, true, {}, [], "b".repeat(64)]) {
      expect(parseGrant({ ...valid, cohortId: bad }, BILLING, NOW).ok, `cohortId=${String(bad)}`).toBe(false);
      expect(parseGrant({ ...valid, semesterId: bad }, BILLING, NOW).ok, `semesterId=${String(bad)}`).toBe(false);
    }
    expect(parseGrant({ ...valid, cohortId: null, semesterId: "" }, BILLING, NOW)).toMatchObject({
      ok: true,
      value: { cohortId: null, semesterId: null },
    });
  });

  it("a non-string or over-long note refuses instead of vanishing or being cut", () => {
    expect(parseGrant({ ...valid, note: 5 }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ ...valid, note: "n".repeat(201) }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ ...valid, note: null }, BILLING, NOW)).toMatchObject({ ok: true, value: { note: null } });
  });
});

describe("staff grants name exactly one account", () => {
  it("either spelling alone, or both agreeing, still parses", () => {
    expect(parseGrantInput({ userId: "u1", role: "content_admin", cohortId: "batch-61" }))
      .toMatchObject({ ok: true, value: { userId: "u1" } });
    expect(parseGrantInput({ username: "eyad", role: "instance_admin" }))
      .toMatchObject({ ok: true, value: { userId: "eyad" } });
    expect(parseGrantInput({ userId: "eyad", username: "eyad", role: "instance_admin" }))
      .toMatchObject({ ok: true, value: { userId: "eyad" } });
  });

  it("two different names, or a non-string name, refuse instead of picking a winner", () => {
    expect(parseGrantInput({ userId: "u1", username: "someone-else", role: "instance_admin" }))
      .toMatchObject({ ok: false, code: "grant_user_ambiguous" });
    expect(parseGrantInput({ userId: 123, username: "eyad", role: "instance_admin" }).ok).toBe(false);
    expect(parseGrantInput({ username: 123, role: "instance_admin" }).ok).toBe(false);
  });

  it("a non-string or over-long note refuses instead of vanishing or being cut", () => {
    expect(parseGrantInput({ userId: "u1", role: "instance_admin", note: 5 }))
      .toMatchObject({ ok: false, code: "grant_note_invalid" });
    expect(parseGrantInput({ userId: "u1", role: "instance_admin", note: "n".repeat(201) }).ok).toBe(false);
    expect(parseGrantInput({ userId: "u1", role: "instance_admin", note: "term 1" }))
      .toMatchObject({ ok: true, value: { note: "term 1" } });
  });
});

describe("invite counts are whole numbers, the note is whole or refused", () => {
  it("defaults and numeric strings still parse", () => {
    expect(parseMintInvite({}, NOW)).toMatchObject({ ok: true, value: { maxUses: 1, expiresAt: null } });
    expect(parseMintInvite({ maxUses: "5", expiresInDays: "2" }, NOW))
      .toMatchObject({ ok: true, value: { maxUses: 5, expiresAt: NOW + 2 * 86_400_000 } });
  });

  it("booleans and fractions refuse instead of minting a different invite", () => {
    for (const bad of [true, 2.9, "2.5", {}, []]) {
      expect(parseMintInvite({ maxUses: bad }, NOW).ok, `maxUses=${String(bad)}`).toBe(false);
      expect(parseMintInvite({ expiresInDays: bad }, NOW).ok, `expiresInDays=${String(bad)}`).toBe(false);
    }
    expect(parseMintInvite({ expiresInDays: 0.5 }, NOW).ok).toBe(false);
  });

  it("an over-long note refuses instead of being cut", () => {
    expect(parseMintInvite({ note: "n".repeat(201) }, NOW).ok).toBe(false);
    expect(parseMintInvite({ note: "batch 61" }, NOW)).toMatchObject({ ok: true, value: { note: "batch 61" } });
  });
});

describe("support filings are refused, never repaired", () => {
  const valid = {
    id: "ticket-1",
    category: "bug",
    source: "settings",
    subject: "Reader will not open",
    message: "The PDF stays blank.",
  };

  it("a well-formed filing, with context and tokens, still parses whole", () => {
    const parsed = parseSupportTicketCreate({
      ...valid,
      context: { packId: "qbank/ent", threadId: "ticket-0" },
      threadAccessToken: "t".repeat(43),
      accessToken: "a".repeat(43),
    });
    expect(parsed).toMatchObject({
      ok: true,
      value: { id: "ticket-1", subject: "Reader will not open", requestedThreadId: "ticket-0" },
    });
    if (parsed.ok) expect(JSON.parse(parsed.value.context ?? "null")).toEqual({ packId: "qbank/ent", threadId: "ticket-0" });
    expect(parseSupportTicketCreate(valid)).toMatchObject({
      ok: true,
      value: { context: null, requestedThreadId: null },
    });
  });

  it("over-long subject/message refuse instead of filing cut mid-sentence", () => {
    expect(parseSupportTicketCreate({ ...valid, subject: "s".repeat(201) }).ok).toBe(false);
    expect(parseSupportTicketCreate({ ...valid, message: "m".repeat(5001) }).ok).toBe(false);
    expect(parseSupportTicketCreate({ ...valid, subject: "s".repeat(200), message: "m".repeat(5000) }).ok).toBe(true);
  });

  it("an over-budget or non-object context refuses instead of storing unparseable JSON", () => {
    expect(parseSupportTicketCreate({ ...valid, context: { question: "q".repeat(16_001) } }).ok).toBe(false);
    for (const bad of ["ctx", 123, true, ["ctx"]]) {
      expect(parseSupportTicketCreate({ ...valid, context: bad }).ok, String(bad)).toBe(false);
    }
    expect(parseSupportTicketCreate({ ...valid, context: null }).ok).toBe(true);
  });

  it("a malformed threadId or token refuses instead of being dropped", () => {
    for (const bad of [123, "", "t".repeat(65), "dev\u0001-1"]) {
      expect(parseSupportTicketCreate({ ...valid, context: { threadId: bad } }).ok, String(bad)).toBe(false);
    }
    for (const field of ["threadAccessToken", "accessToken"] as const) {
      for (const bad of [123, "short", "t".repeat(257)]) {
        expect(parseSupportTicketCreate({ ...valid, [field]: bad }).ok, `${field}=${String(bad)}`).toBe(false);
      }
      expect(parseSupportTicketCreate({ ...valid, [field]: null }).ok).toBe(true);
    }
  });
});
