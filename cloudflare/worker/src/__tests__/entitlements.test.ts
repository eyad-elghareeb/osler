import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import {
  DEFAULT_PROTECTION,
  EMPTY_BILLING,
  MAX_ANSWERS_PER_DAY,
  MAX_GRANT_DAYS,
  MAX_VOICE_MINUTES_PER_DAY,
  TOKENS_PER_ANSWER,
  allowanceForPlan,
  billingEnabled,
  grantEntitlement,
  isPaidPack,
  packAllowed,
  packIdFromContentPath,
  __resetBillingWarningsForTests,
  isPaidPack as isPaidPackCheck,
  isValidPaidPackId,
  lockedPackCandidates,
  normalizePackId,
  normalizePackScopeKey,
  PAID_PACK_CATEGORIES,
  parseBillingSettings,
  parseGrant,
  validateBillingSettings,
  protectionHeaderValue,
  readEntitlementsForUser,
  resolveAccess,
  revokeEntitlement,
  storageLimitFor,
  voiceLimitsForPlan,
  type EntitlementRow,
} from "../entitlements";
import { DEFAULT_VOICE } from "../ai-policy";

// The migration's own shape, so a column rename or a dropped index breaks this
// test too rather than passing against a table the test invented.
beforeEach(async () => {
  await env.DB.prepare("DROP TABLE IF EXISTS entitlements").run();
  await env.DB.prepare(
    `CREATE TABLE entitlements (
      id TEXT PRIMARY KEY,
      subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'cohort')),
      subject_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('plan', 'pack')),
      item_key TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      note TEXT,
      granted_by TEXT,
      granted_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      revoked_by TEXT)`,
  ).run();
  await env.DB.prepare("CREATE UNIQUE INDEX entitlements_live_unique ON entitlements(subject_type, subject_id, kind, item_key) WHERE revoked_at IS NULL").run();
});

const NOW = 1_790_000_000_000;
const DAY = 86_400_000;

function row(over: Partial<EntitlementRow>): EntitlementRow {
  return {
    id: over.id ?? "e1",
    subject_type: over.subject_type ?? "user",
    subject_id: over.subject_id ?? "u1",
    kind: over.kind ?? "plan",
    item_key: over.item_key ?? "pro",
    source: over.source ?? "manual",
    note: null,
    granted_by: "admin1",
    granted_at: over.granted_at ?? NOW - DAY,
    expires_at: over.expires_at ?? null,
    revoked_at: over.revoked_at ?? null,
    revoked_by: null,
  };
}

const BILLING = parseBillingSettings({
  plans: [
    { id: "pro", name: "Pro", priceLabel: "2 USD / month", aiAllowance: { tokensPerDay: 150_000, usdPerDay: 1 }, storageBytes: 200_000_000 },
    { id: "plus", name: "Plus", priceLabel: "1 USD / month", aiAllowance: { tokensPerDay: 90_000 } },
    { id: "bundle", name: "Bundle", priceLabel: "3 USD / month", packIds: ["qbank/2027"] },
  ],
  paidPacks: ["qbank/2026-cardio", "library/paid-notes"],
});

describe("what an instance sells", () => {
  it("is nothing at all when unconfigured, and costs no query", () => {
    expect(parseBillingSettings(undefined)).toEqual(EMPTY_BILLING);
    expect(parseBillingSettings(null)).toEqual(EMPTY_BILLING);
    expect(billingEnabled(EMPTY_BILLING)).toBe(false);
    expect(billingEnabled(BILLING)).toBe(true);
  });

  it("drops a plan whose id is not a safe key rather than keeping a plan nobody can name", () => {
    const parsed = parseBillingSettings({ plans: [{ id: "Pro Tier!", name: "Pro" }, { id: "ok-plan", name: "Ok" }] });
    expect(parsed.plans.map((plan) => plan.id)).toEqual(["ok-plan"]);
  });

  it("keeps one plan per id, so two plans cannot disagree about one name", () => {
    const parsed = parseBillingSettings({ plans: [{ id: "pro", name: "A" }, { id: "pro", name: "B" }] });
    expect(parsed.plans).toHaveLength(1);
    expect(parsed.plans[0].name).toBe("A");
  });

  it("refuses a storage size or allowance that is not a positive number", () => {
    const parsed = parseBillingSettings({
      plans: [{ id: "pro", storageBytes: -5, aiAllowance: { tokensPerDay: 0, usdPerDay: -1 } }],
    });
    expect(parsed.plans[0].storageBytes).toBeUndefined();
    expect(parsed.plans[0].aiAllowance).toBeUndefined();
  });

  it("turns every protection switch on unless an operator turns it off", () => {
    expect(parseBillingSettings({}).protection).toEqual(DEFAULT_PROTECTION);
    const off = parseBillingSettings({ protection: { blockCopy: false, blockPrint: "no" } }).protection;
    // A string is not `false`: only the literal turns a switch off, the same
    // rule invite mode and the plan flag follow.
    expect(off).toEqual({ blockCopy: false, blockPrint: true, blockSelect: true, blockContextMenu: true });
    expect(protectionHeaderValue(off)).toBe("print,select,menu");
    expect(protectionHeaderValue(parseBillingSettings({ protection: { blockCopy: false, blockPrint: false, blockSelect: false, blockContextMenu: false } }).protection)).toBe("none");
  });
});

describe("which pack a path belongs to", () => {
  it("is the first two segments", () => {
    expect(packIdFromContentPath("qbank/2026-cardio/01.json")).toBe("qbank/2026-cardio");
    expect(packIdFromContentPath("/qbank/2026-cardio/img/a.png")).toBe("qbank/2026-cardio");
    expect(packIdFromContentPath("qbank")).toBe("qbank");
    expect(packIdFromContentPath("")).toBeNull();
    expect(packIdFromContentPath("../etc/passwd")).toBeNull();
  });

  it("matches a paid pack exactly, never by prefix", () => {
    expect(isPaidPack(BILLING, "qbank/2026-cardio")).toBe(true);
    expect(isPaidPack(BILLING, "qbank/2026-cardiology")).toBe(false);
    expect(isPaidPack(BILLING, "qbank")).toBe(false);
    expect(isPaidPack(BILLING, null)).toBe(false);
  });
});

describe("resolving what a person holds", () => {
  it("gives the free tier to someone with no rows", () => {
    const access = resolveAccess([], BILLING, NOW);
    expect(access.plan).toBeNull();
    expect(access.packs.size).toBe(0);
  });

  it("grants a pack directly, and refuses it once the grant is revoked", () => {
    const live = resolveAccess([row({ kind: "pack", item_key: "qbank/2026-cardio" })], BILLING, NOW);
    expect(packAllowed(live, "qbank/2026-cardio")).toBe(true);
    const revoked = resolveAccess([row({ kind: "pack", item_key: "qbank/2026-cardio", revoked_at: NOW - 1 })], BILLING, NOW);
    expect(packAllowed(revoked, "qbank/2026-cardio")).toBe(false);
  });

  it("stops honouring a grant the moment it expires", () => {
    const expired = resolveAccess([row({ expires_at: NOW - 1 })], BILLING, NOW);
    expect(expired.plan).toBeNull();
    const live = resolveAccess([row({ expires_at: NOW + 1 })], BILLING, NOW);
    expect(live.plan?.id).toBe("pro");
    expect(live.planExpiresAt).toBe(NOW + 1);
  });

  it("grants nothing for a plan the operator has deleted", () => {
    // The config owns the terms. A row that names a plan nobody sells any more
    // must not keep granting whatever that plan used to say.
    const access = resolveAccess([row({ item_key: "gone" })], BILLING, NOW);
    expect(access.plan).toBeNull();
  });

  it("takes the bigger plan when two are live, and the newer one on a tie", () => {
    const bigger = resolveAccess([row({ id: "a", item_key: "plus" }), row({ id: "b", item_key: "pro" })], BILLING, NOW);
    expect(bigger.plan?.id).toBe("pro");
    const tie = resolveAccess(
      [row({ id: "a", item_key: "pro", granted_at: NOW - 5 }), row({ id: "b", item_key: "pro", granted_at: NOW - 1 })],
      BILLING,
      NOW,
    );
    expect(tie.plan?.id).toBe("pro");
  });

  it("carries a plan's bundled packs, so a tier can include content", () => {
    const access = resolveAccess([row({ item_key: "bundle" })], BILLING, NOW);
    expect(packAllowed(access, "qbank/2027")).toBe(true);
    expect(packAllowed(access, "qbank/2026-cardio")).toBe(false);
  });
});

describe("a plan's AI promise, in answers", () => {
  it("turns answers a day into the token budget the ledger counts", () => {
    const parsed = parseBillingSettings({ plans: [{ id: "pro", answersPerDay: 50 }] });
    expect(parsed.plans[0].answersPerDay).toBe(50);
    expect(parsed.plans[0].aiAllowance?.tokensPerDay).toBe(50 * TOKENS_PER_ANSWER);
  });

  it("lets an explicit token budget win over the estimate", () => {
    const parsed = parseBillingSettings({ plans: [{ id: "pro", answersPerDay: 50, aiAllowance: { tokensPerDay: 1_000 } }] });
    expect(parsed.plans[0].aiAllowance?.tokensPerDay).toBe(1_000);
    expect(parsed.plans[0].answersPerDay).toBe(50);
  });

  it("bounds the promise rather than accepting an unlimited one", () => {
    const parsed = parseBillingSettings({ plans: [{ id: "pro", answersPerDay: MAX_ANSWERS_PER_DAY + 1 }] });
    expect(parsed.plans[0].answersPerDay).toBe(MAX_ANSWERS_PER_DAY);
  });

  it("keeps the dollars a day beside it, because dollars are what binds", () => {
    const parsed = parseBillingSettings({ plans: [{ id: "pro", answersPerDay: 50, aiAllowance: { usdPerDay: 1 } }] });
    expect(parsed.plans[0].aiAllowance?.usdPerDay).toBe(1);
    expect(allowanceForPlan({ tokensPerDay: 60_000, usdPerDay: 0.25 }, resolveAccess([row({})], parsed, NOW))).toEqual({
      tokensPerDay: 50 * TOKENS_PER_ANSWER,
      usdPerDay: 1,
    });
  });
});

describe("limits a plan can move", () => {
  it("raises the storage budget and never lowers it", () => {
    const base = 25_600_000;
    expect(storageLimitFor(base, resolveAccess([], BILLING, NOW))).toBe(base);
    expect(storageLimitFor(base, resolveAccess([row({})], BILLING, NOW))).toBe(200_000_000);
    const tiny = parseBillingSettings({ plans: [{ id: "pro", storageBytes: 1000 }] });
    expect(storageLimitFor(base, resolveAccess([row({})], tiny, NOW))).toBe(base);
  });

  it("raises the AI allowance and never lowers it", () => {
    const base = { tokensPerDay: 60_000, usdPerDay: 0.25 };
    expect(allowanceForPlan(base, resolveAccess([], BILLING, NOW))).toEqual(base);
    expect(allowanceForPlan(base, resolveAccess([row({})], BILLING, NOW))).toEqual({ tokensPerDay: 150_000, usdPerDay: 1 });
    const partial = parseBillingSettings({ plans: [{ id: "pro", aiAllowance: { tokensPerDay: 10 } }] });
    expect(allowanceForPlan(base, resolveAccess([row({})], partial, NOW))).toEqual({ tokensPerDay: 60_000, usdPerDay: 0.25 });
  });

  it("carries voice minutes on a plan, bounded like every other promise", () => {
    const parsed = parseBillingSettings({
      plans: [
        { id: "pro", voiceMinutesPerDay: 240 },
        { id: "plus", voiceMinutesPerDay: MAX_VOICE_MINUTES_PER_DAY + 1 },
        { id: "bundle", voiceMinutesPerDay: -5 },
      ],
    });
    expect(parsed.plans[0].voiceMinutesPerDay).toBe(240);
    expect(parsed.plans[1].voiceMinutesPerDay).toBe(MAX_VOICE_MINUTES_PER_DAY);
    expect(parsed.plans[2].voiceMinutesPerDay).toBeUndefined();
  });

  it("takes the most voice minutes any live plan carries, and none from a lapsed one", () => {
    const billing = parseBillingSettings({
      plans: [
        { id: "pro", aiAllowance: { tokensPerDay: 150_000 }, voiceMinutesPerDay: 120 },
        { id: "plus", aiAllowance: { tokensPerDay: 90_000 }, voiceMinutesPerDay: 300 },
      ],
    });
    // The token allowance picks "pro" as the plan in force; the voice minutes
    // the student also bought on "plus" must not be un-bought by that pick.
    const both = resolveAccess([row({ id: "a", item_key: "pro" }), row({ id: "b", item_key: "plus" })], billing, NOW);
    expect(both.plan?.id).toBe("pro");
    expect(both.voiceMinutesPerDay).toBe(300);
    const lapsed = resolveAccess([row({ item_key: "plus", expires_at: NOW - 1 })], billing, NOW);
    expect(lapsed.voiceMinutesPerDay).toBe(0);
    expect(resolveAccess([], billing, NOW).voiceMinutesPerDay).toBe(0);
  });

  it("raises the voice minutes and the money ceiling that would otherwise bind first", () => {
    const billing = parseBillingSettings({ plans: [{ id: "pro", voiceMinutesPerDay: 240 }] });
    const access = resolveAccess([row({})], billing, NOW);
    const limits = voiceLimitsForPlan(DEFAULT_VOICE, access);
    expect(limits.minutesPerDay).toBe(240);
    // 240 minutes at the default rate costs more than the free $1 ceiling, so
    // minutes alone would be a promise the dollar cap refuses first.
    expect(limits.usdPerDayPerStudent).toBeCloseTo((240 * DEFAULT_VOICE.priceMicrosPerMin) / 1_000_000);
    expect(limits.usdPerDayPerStudent).toBeGreaterThan(DEFAULT_VOICE.usdPerDayPerStudent ?? 0);
  });

  it("never lowers a voice limit, and leaves an uncapped instance uncapped", () => {
    const billing = parseBillingSettings({ plans: [{ id: "pro", voiceMinutesPerDay: 10 }] });
    const access = resolveAccess([row({})], billing, NOW);
    expect(voiceLimitsForPlan(DEFAULT_VOICE, access)).toEqual({
      minutesPerDay: DEFAULT_VOICE.minutesPerDayPerStudent,
      usdPerDayPerStudent: DEFAULT_VOICE.usdPerDayPerStudent,
    });
    const uncapped = { ...DEFAULT_VOICE, minutesPerDayPerStudent: null, usdPerDayPerStudent: null };
    expect(voiceLimitsForPlan(uncapped, access)).toEqual({ minutesPerDay: null, usdPerDayPerStudent: null });
    expect(voiceLimitsForPlan(DEFAULT_VOICE, resolveAccess([], BILLING, NOW))).toEqual({
      minutesPerDay: DEFAULT_VOICE.minutesPerDayPerStudent,
      usdPerDayPerStudent: DEFAULT_VOICE.usdPerDayPerStudent,
    });
  });
});

describe("what an admin may grant", () => {
  it("refuses a plan id the instance does not sell", () => {
    const parsed = parseGrant({ subjectType: "user", subjectId: "u1", kind: "plan", planId: "nope" }, BILLING, NOW);
    expect(parsed.ok).toBe(false);
  });

  it("refuses a subject, a kind or an item it cannot name", () => {
    expect(parseGrant({ subjectId: "u1", kind: "plan", planId: "pro" }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ subjectType: "user", kind: "plan", planId: "pro" }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ subjectType: "user", subjectId: "u1", kind: "plan" }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ subjectType: "user", subjectId: "u1", kind: "pack" }, BILLING, NOW).ok).toBe(false);
  });

  it("bounds the expiry instead of accepting an unbounded one", () => {
    expect(parseGrant({ subjectType: "user", subjectId: "u1", kind: "plan", planId: "pro", expiresInDays: MAX_GRANT_DAYS + 1 }, BILLING, NOW).ok).toBe(false);
    const parsed = parseGrant({ subjectType: "user", subjectId: "u1", kind: "plan", planId: "pro", expiresInDays: 30 }, BILLING, NOW);
    expect(parsed.ok && parsed.value.expiresAt).toBe(NOW + 30 * DAY);
  });

  it("accepts a cohort as the subject, which is how a whole batch is sold", () => {
    const parsed = parseGrant({ subjectType: "cohort", subjectId: "2027", kind: "plan", planId: "pro" }, BILLING, NOW);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.subjectType).toBe("cohort");
  });
});

describe("the grant rows in the database", () => {
  it("extends a live grant instead of stacking a second one, and revokes for good", async () => {
    const subject = `u-${Math.random().toString(36).slice(2, 10)}`;
    const first = await grantEntitlement(env.DB, { subjectType: "user", subjectId: subject, kind: "plan", itemKey: "pro", note: null, expiresAt: NOW + 30 * DAY }, { id: `ent-${subject}-1`, actorId: "admin1", nowMs: NOW });
    expect(first.extended).toBe(false);

    // A retried admin action, or a replayed webhook: same subject, same plan.
    const second = await grantEntitlement(env.DB, { subjectType: "user", subjectId: subject, kind: "plan", itemKey: "pro", note: null, expiresAt: NOW + 60 * DAY }, { id: `ent-${subject}-2`, actorId: "admin1", nowMs: NOW });
    expect(second.extended).toBe(true);
    expect(second.id).toBe(first.id);

    const rows = await readEntitlementsForUser(env.DB, subject, null);
    expect(rows).toHaveLength(1);
    expect(rows[0].expires_at).toBe(NOW + 60 * DAY);

    expect(await revokeEntitlement(env.DB, first.id, "admin1", NOW)).toBe(true);
    // Revoking twice changes nothing and says so.
    expect(await revokeEntitlement(env.DB, first.id, "admin1", NOW)).toBe(false);
    expect(await readEntitlementsForUser(env.DB, subject, null)).toHaveLength(0);

    // A revoked row is history: a new grant is a new row, so the audit trail
    // shows both the revoke and the regrant.
    const third = await grantEntitlement(env.DB, { subjectType: "user", subjectId: subject, kind: "plan", itemKey: "pro", note: null, expiresAt: NOW + 10 * DAY }, { id: `ent-${subject}-3`, actorId: "admin1", nowMs: NOW });
    expect(third.extended).toBe(false);
    expect(third.id).not.toBe(first.id);
  });

  it("two concurrent grants for the same subject and item extend one row, never throw", async () => {
    const subject = `u-${Math.random().toString(36).slice(2, 10)}`;
    const grant = (n: number, days: number) =>
      grantEntitlement(env.DB, { subjectType: "user", subjectId: subject, kind: "plan", itemKey: "pro", note: null, expiresAt: NOW + days * DAY }, { id: `ent-${subject}-${n}`, actorId: "admin1", nowMs: NOW });
    const [a, b] = await Promise.all([grant(1, 30), grant(2, 60)]);
    expect(a.id).toBe(b.id);
    expect([a.extended, b.extended].sort()).toEqual([false, true]);
    const rows = await readEntitlementsForUser(env.DB, subject, null);
    expect(rows).toHaveLength(1);
  });

  it("reads a user's own grants and their cohort's, and nothing else", async () => {
    const user = `u-${Math.random().toString(36).slice(2, 10)}`;
    const cohort = `c-${Math.random().toString(36).slice(2, 10)}`;
    await grantEntitlement(env.DB, { subjectType: "user", subjectId: user, kind: "pack", itemKey: "qbank/2026-cardio", note: null, expiresAt: null }, { id: `ent-${user}-own`, actorId: "admin1", nowMs: NOW });
    await grantEntitlement(env.DB, { subjectType: "cohort", subjectId: cohort, kind: "plan", itemKey: "pro", note: null, expiresAt: null }, { id: `ent-${cohort}-plan`, actorId: "admin1", nowMs: NOW });
    await grantEntitlement(env.DB, { subjectType: "user", subjectId: "someone-else", kind: "plan", itemKey: "pro", note: null, expiresAt: null }, { id: `ent-${user}-other`, actorId: "admin1", nowMs: NOW });

    const rows = await readEntitlementsForUser(env.DB, user, cohort);
    const items = rows.map((entry) => entry.item_key).sort();
    expect(items).toEqual(["pro", "qbank/2026-cardio"]);

    // Another cohort's plan is not theirs.
    const otherCohort = await readEntitlementsForUser(env.DB, user, "a-different-cohort");
    expect(otherCohort.map((entry) => entry.item_key)).toEqual(["qbank/2026-cardio"]);
  });
});

describe("strict paid pack ids", () => {
  it("accepts exactly two segments with a known lowercase category, pack case exact", () => {
    for (const ok of ["qbank/cardio", "qbank/2026-cardio", "qbank/Opthalmo", "flashcard/ecg", "library/paid-notes", "videos/intro_1", "pdf/atlas.v2"]) {
      expect(isValidPaidPackId(ok), ok).toBe(true);
      expect(normalizePackId(ok)).toBe(ok);
    }
  });

  it("refuses segment-count, case, whitespace and spelling variants", () => {
    for (const bad of [
      "qbank", "qbank/cardio/sub", "QBank/cardio", "QBANK/cardio", " qbank/cardio", "qbank/cardio ",
      "qbank /cardio", "qbank/ cardio", "qbank/my pack", "/qbank/cardio", "qbank/cardio/",
      "qbank//cardio", "foo/cardio", "qbank/..", "qbank/.hidden", "qbank/cardio.", "qbank/cardio|2027",
      "qbank/cardio%20", "", "  ", 42, null, undefined,
    ]) {
      expect(isValidPaidPackId(bad), JSON.stringify(bad)).toBe(false);
      expect(normalizePackId(bad)).toBeNull();
    }
  });

  it("price/protection keys are strict too", () => {
    expect(normalizePackScopeKey("qbank/cardio")).toBe("qbank/cardio");
    expect(normalizePackScopeKey("2027|qbank/cardio")).toBe("2027|qbank/cardio");
    for (const bad of ["QBank/cardio", "2027|qbank", "2027|qbank/cardio/sub", "2027 |qbank/cardio", "2027| qbank/cardio"]) {
      expect(normalizePackScopeKey(bad), bad).toBeNull();
    }
  });

  it("the category list matches the content tree categories", async () => {
    const { BACKFILL_CATEGORIES } = await import("../backfill-scope");
    expect([...PAID_PACK_CATEGORIES]).toEqual([...BACKFILL_CATEGORIES]);
  });

  it("write-side validation refuses variants in plans, paid lists and price keys", () => {
    for (const raw of [
      { paidPacks: ["qbank"] },
      { paidPacks: ["QBank/cardio"] },
      { cohortPaidPacks: { "2027": ["qbank/cardio/sub"] } },
      { plans: [{ id: "pro", packIds: [" qbank/cardio"] }] },
      { packPrices: { "2027|qbank/cardio ": "2 USD" } },
      { packProtection: { "foo/cardio": { blockCopy: true } } },
    ]) {
      expect(validateBillingSettings(raw).ok, JSON.stringify(raw)).toBe(false);
    }
    expect(validateBillingSettings({ paidPacks: ["qbank/Opthalmo"], plans: [{ id: "pro", packIds: ["qbank/cardio"] }] }).ok).toBe(true);
  });

  it("grants refuse variant pack ids instead of recording a lock on nothing", () => {
    for (const packId of ["qbank", "QBank/cardio", " qbank/cardio", "qbank/cardio/sub"]) {
      const parsed = parseGrant({ subjectType: "user", subjectId: "u1", kind: "pack", packId }, BILLING, NOW);
      expect(parsed.ok, packId).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("exact category/pack id");
    }
    const ok = parseGrant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/2026-cardio" }, BILLING, NOW);
    expect(ok.ok).toBe(true);
  });
});

describe("already-stored invalid pack ids stay locked", () => {
  beforeEach(() => __resetBillingWarningsForTests());

  it("derives the pack an invalid entry named", () => {
    expect(lockedPackCandidates(" qbank/cardio ")).toEqual(["qbank/cardio"]);
    expect(lockedPackCandidates("QBank/Cardio")).toEqual(["qbank/Cardio", "qbank/cardio"]);
    expect(lockedPackCandidates("qbank/cardio/sub")).toEqual(["qbank/cardio"]);
    expect(lockedPackCandidates("cardio")).toContain("qbank/cardio");
    expect(lockedPackCandidates("cardio")).toHaveLength(PAID_PACK_CATEGORIES.length);
    expect(lockedPackCandidates(42)).toEqual([]);
  });

  it("the parser keeps invalid paid entries locked and warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const parsed = parseBillingSettings({
        paidPacks: ["QBank/Cardio", "library/notes/extra"],
        cohortPaidPacks: { "2027": ["flashcard/ecg "] },
        packPrices: { "2027|QBank/Cardio": "2 USD" },
        packProtection: { "QBank/cardio": { blockCopy: false } },
        plans: [{ id: "pro", packIds: ["qbank/cardio", "QBank/secret"] }],
      });
      // The pack the operator meant to sell is locked under both spellings.
      expect(isPaidPackCheck(parsed, "qbank/cardio")).toBe(true);
      expect(isPaidPackCheck(parsed, "qbank/Cardio")).toBe(true);
      expect(isPaidPackCheck(parsed, "library/notes")).toBe(true);
      expect(isPaidPackCheck(parsed, "flashcard/ecg", "2027")).toBe(true);
      expect(parsed.packPrices["2027|qbank/cardio"]).toBe("2 USD");
      expect(parsed.packProtection["qbank/cardio"]?.blockCopy).toBe(false);
      // A plan bundle never widens: the invalid bundled id drops.
      expect(parsed.plans[0].packIds).toEqual(["qbank/cardio"]);
      expect(warn.mock.calls.length).toBeGreaterThan(0);
      const calls = warn.mock.calls.length;
      parseBillingSettings({ paidPacks: ["QBank/Cardio"] });
      expect(warn.mock.calls.length).toBe(calls);
    } finally {
      warn.mockRestore();
    }
  });
});
