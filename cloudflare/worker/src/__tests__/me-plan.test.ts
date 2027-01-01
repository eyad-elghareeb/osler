import { describe, expect, it } from "vitest";
import { planViewFor } from "../me-plan";
import { DEFAULT_ALLOWANCE } from "../ai-policy";
import { parseBillingSettings, resolveAccess, TOKENS_PER_ANSWER, type EntitlementRow } from "../entitlements";

/* The plan screen and the routes must agree. Both derive from resolveAccess,
 * and these tests hold the screen to what enforcement actually does — most of
 * all in the case that used to lie: a student with no plan who owns a pack. */

// Built through the parser, the way the instance config reaches the routes:
// a hand-built object without aiAllowance makes every plan look free-tier.
const billing = parseBillingSettings({
  plans: [{ id: "plus", name: "Plus", priceLabel: "5 USD", answersPerDay: 200, voiceMinutesPerDay: 240, storageBytes: 200_000_000, packIds: ["qbank/bundle-a"] }],
  paidPacks: ["qbank/pack-a", "qbank/bundle-a"],
});

function row(over: Partial<EntitlementRow>): EntitlementRow {
  return {
    id: "e1", subject_type: "user", subject_id: "u1", kind: "pack", item_key: "qbank/pack-a",
    source: "manual", note: null, granted_by: null, granted_at: 1, expires_at: null,
    revoked_at: null, revoked_by: null, ...over,
  } as EntitlementRow;
}

describe("plan view", () => {
  it("shows an owned pack when the plan has lapsed", () => {
    // The old handler returned packs: [] here while pack-access opened the
    // pack, because the two read the same rows and only one of them looked.
    const access = resolveAccess([row({})], billing, 1_000);
    const view = planViewFor(access, 25_600_000);

    expect(view.plan).toBeNull();
    expect(view.packs).toEqual(["qbank/pack-a"]);
    // The free tier is a real allowance, not an absence of one.
    expect(view.ai?.tokensPerDay).toBe(DEFAULT_ALLOWANCE.tokensPerDay);
    expect(view.ai?.usdPerDay).toBe(DEFAULT_ALLOWANCE.usdPerDay);
    expect(view.ai?.answersPerDay).toBe(Math.round(DEFAULT_ALLOWANCE.tokensPerDay / TOKENS_PER_ANSWER));
    expect(view.storage?.limitBytes).toBe(25_600_000);
  });

  it("reports the plan's own numbers when one is in force", () => {
    const access = resolveAccess([row({ kind: "plan", item_key: "plus", subject_type: "cohort", subject_id: "c1" })], billing, 1_000);
    const view = planViewFor(access, 25_600_000);

    expect(view.plan).toMatchObject({ id: "plus", answersPerDay: 200, voiceMinutesPerDay: 240, storageBytes: 200_000_000 });
    expect(view.ai?.tokensPerDay).toBe(200 * TOKENS_PER_ANSWER);
    expect(view.storage?.limitBytes).toBe(200_000_000);
    // A plan's bundled packs are part of what it grants, so the screen must
    // list them: enforcement adds them in resolveAccess.
    expect(view.packs).toContain("qbank/bundle-a");
  });

  it("says nothing at all when the instance sells nothing", () => {
    const access = resolveAccess([], billing, 1_000);
    const view = planViewFor(access, 25_600_000);
    expect(view.plan).toBeNull();
    expect(view.packs).toEqual([]);
  });
});
