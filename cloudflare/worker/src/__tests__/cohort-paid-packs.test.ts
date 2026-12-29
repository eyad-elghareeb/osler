import { describe, expect, it } from "vitest";
import {
  hasPaidPacks,
  isPaidPack,
  packPriceLabel,
  paidPackIds,
  parseBillingSettings,
  protectionForPack,
  validateBillingSettings,
} from "../entitlements";
import { blockedPacksFor, packAccessFor } from "../pack-access";

// Eyad, 2026-12-29: paid access lives on the pack inside its batch
// workspace. Locking qbank/cardio in batch-61 must not lock the same
// pack id in batch-62, and the price/protection set there must not
// leak across either. The legacy instance-wide list keeps working.
const billing = parseBillingSettings({
  plans: [],
  paidPacks: ["qbank/legacy"],
  cohortPaidPacks: { "batch-61": ["qbank/cardio"] },
  packPrices: { "batch-61|qbank/cardio": "250 EGP", "qbank/legacy": "100 EGP" },
  packProtection: {
    "batch-61|qbank/cardio": { blockCopy: true, blockPrint: false, blockSelect: true, blockContextMenu: false },
  },
  protection: { blockCopy: false, blockPrint: false, blockSelect: false, blockContextMenu: false },
});

describe("cohort-scoped paid packs", () => {
  it("locks a pack only in its own cohort", () => {
    expect(isPaidPack(billing, "qbank/cardio", "batch-61")).toBe(true);
    expect(isPaidPack(billing, "qbank/cardio", "batch-62")).toBe(false);
    expect(isPaidPack(billing, "qbank/cardio", null)).toBe(false);
    expect(isPaidPack(billing, "qbank/legacy", "batch-62")).toBe(true);
    expect(paidPackIds(billing, "batch-61").sort()).toEqual(["qbank/cardio", "qbank/legacy"]);
    expect(paidPackIds(billing, "batch-62")).toEqual(["qbank/legacy"]);
    expect(hasPaidPacks(parseBillingSettings({ cohortPaidPacks: { b1: ["qbank/x"] } }))).toBe(true);
  });

  it("keeps price and protection per cohort pack", () => {
    expect(packPriceLabel(billing, "batch-61", "qbank/cardio")).toBe("250 EGP");
    expect(packPriceLabel(billing, "batch-62", "qbank/cardio")).toBe("");
    expect(protectionForPack(billing, "batch-61", "qbank/cardio").blockCopy).toBe(true);
    expect(protectionForPack(billing, "batch-62", "qbank/cardio").blockCopy).toBe(false);
  });

  it("refuses malformed cohort paid config on save", () => {
    expect(validateBillingSettings({ cohortPaidPacks: { "Batch 61": ["qbank/x"] } }).ok).toBe(false);
    expect(validateBillingSettings({ cohortPaidPacks: { b1: ["../x"] } }).ok).toBe(false);
    expect(validateBillingSettings({ packPrices: { "b1|qbank/x": "" } }).ok).toBe(false);
    expect(validateBillingSettings({ packProtection: { "b1|qbank/x": { blockCopy: "yes" } } }).ok).toBe(false);
    expect(validateBillingSettings({
      cohortPaidPacks: { b1: ["qbank/x"] },
      packPrices: { "b1|qbank/x": "10 EGP" },
      packProtection: { "b1|qbank/x": { blockCopy: true } },
    }).ok).toBe(true);
  });

  it("blocks the pack for a guest in its cohort, not in another", async () => {
    const guest = { kind: "guest" as const, userId: null, role: null, cohort: "batch-61" };
    const blocked61 = await blockedPacksFor({
      db: undefined as never, reader: guest, billing,
      scope: { cohortId: "batch-61", semesterId: null },
    });
    expect([...blocked61].sort()).toEqual(["qbank/cardio", "qbank/legacy"]);
    const blocked62 = await blockedPacksFor({
      db: undefined as never, reader: { ...guest, cohort: "batch-62" }, billing,
      scope: { cohortId: "batch-62", semesterId: null },
    });
    expect([...blocked62]).toEqual(["qbank/legacy"]);
    const verdict = await packAccessFor({
      db: undefined as never, reader: { ...guest, cohort: "batch-62" },
      contentPath: "qbank/cardio/01.json", billing,
      scope: { cohortId: "batch-62", semesterId: null },
    });
    expect(verdict).toEqual({ packId: "qbank/cardio", paid: false, allowed: true });
  });
});
