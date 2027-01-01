/**
 * Security lane C residuals (2027-01-01):
 *  - AI budget settlement: reserve-then-check only holds if the settle /
 *    refund delta also lands. Both rode the best-effort bump, which
 *    swallows D1 failures, so a sick ledger silently kept the estimate
 *    (refund lost) or lost the actual-over-estimate delta (settlement
 *    lost, next calls pass against an undercount). Settlement now uses
 *    the strict bump with one retry before giving up.
 *  - Plugin check-update: the park and auto-apply writes were
 *    unguarded, so a stale check racing a reinstall/approved update
 *    could overwrite the newer install (or park a pending update
 *    based on a manifest no longer installed). Apply-update already
 *    guards on manifest_hash; check-update and reject-update now do
 *    the same compare-and-swap.
 */
import { describe, expect, it } from "vitest";
import { recordUsage, refundUsage } from "../ai";
import pluginsSource from "../plugins.ts?raw";

describe("AI budget settlement", () => {
  it("refundUsage retries a failed strict bump once and lands", async () => {
    let strictCalls = 0;
    const landed: Array<readonly [string, number]> = [];
    const ctx = {
      env: {},
      bumpDailyCounter: async () => undefined,
      bumpDailyCounters: async () => {
        throw new Error("best-effort must not be the settlement path");
      },
      bumpDailyCountersStrict: async (_env: unknown, entries: Array<readonly [string, number]>) => {
        strictCalls += 1;
        if (strictCalls === 1) throw new Error("D1 unavailable");
        landed.push(...entries);
      },
    } as any;
    await refundUsage(ctx, "instance", "student-1", "tutor", { tokens: 100, micros: 50 });
    expect(strictCalls).toBe(2);
    expect(landed).toContainEqual(["ai_tokens_inst:student-1", -100]);
    expect(landed).toContainEqual(["ai_cost_micros_inst:student-1", -50]);
  });

  it("refundUsage never throws into the refusal path, even when both attempts fail", async () => {
    let strictCalls = 0;
    const ctx = {
      env: {},
      bumpDailyCounter: async () => undefined,
      bumpDailyCountersStrict: async () => {
        strictCalls += 1;
        throw new Error("D1 unavailable");
      },
    } as any;
    await expect(
      refundUsage(ctx, "instance", "student-1", "tutor", { tokens: 100, micros: 50 }),
    ).resolves.toBeUndefined();
    expect(strictCalls).toBe(2);
  });

  it("recordUsage settlement delta retries a failed strict bump once", async () => {
    let strictCalls = 0;
    const landed: Array<readonly [string, number]> = [];
    let waited: Promise<unknown> | null = null;
    const ctx = {
      env: {},
      bumpDailyCounter: async () => undefined,
      bumpDailyCounters: async () => {
        throw new Error("best-effort must not be the settlement path");
      },
      bumpDailyCountersStrict: async (_env: unknown, entries: Array<readonly [string, number]>) => {
        strictCalls += 1;
        if (strictCalls === 1) throw new Error("D1 unavailable");
        landed.push(...entries);
      },
      waitUntil: (promise: Promise<unknown>) => { waited = promise; },
    } as any;
    // Actual (300 tokens / $0.0002) over the reservation (100 / 50 micros):
    // the +200 / +150 delta is what the caps must see.
    recordUsage(ctx, "instance", "student-1",
      { input: 200, output: 100, costUsd: 0.0002 }, "tutor", { tokens: 100, micros: 50 });
    expect(waited).not.toBeNull();
    await waited;
    expect(strictCalls).toBe(2);
    expect(landed).toContainEqual(["ai_tokens_inst:student-1", 200]);
    expect(landed).toContainEqual(["ai_cost_micros_inst:student-1", 150]);
  });
});

describe("plugin update compare-and-swap", () => {
  it("check-update park and auto-apply guard on the installed manifest hash", () => {
    // Park: only over the install the reasons were computed against.
    expect(pluginsSource).toContain(
      '"UPDATE plugin_installs SET pending_json = ?, updated_at = ? WHERE id = ? AND user_id = ? AND manifest_hash = ?"',
    );
    // Auto-apply: never overwrite a newer install a racing tab landed.
    expect(pluginsSource).toContain(
      '"UPDATE plugin_installs SET version = ?, manifest_json = ?, manifest_hash = ?, permissions_json = ?, pending_json = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND manifest_hash = ?"',
    );
    // Reject: only clear the pending update the student actually saw.
    expect(pluginsSource).toContain(
      '"UPDATE plugin_installs SET pending_json = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND pending_json = ?"',
    );
  });
});
