import { describe, it, expect } from "vitest";
import { planShed, type ShedCandidate } from "../analytics-shed";

/** Label a row with its shed class, mirroring how the ingest handler tags it. */
const row = (label: string, cls: ShedCandidate<string>["cls"]): ShedCandidate<string> => ({ item: label, cls });

const both = { analyticsAtCap: false, jsErrorAtCap: false, presenceAtCap: false };
const mainCap = { analyticsAtCap: true, jsErrorAtCap: false, presenceAtCap: false };
const errorCap = { analyticsAtCap: false, jsErrorAtCap: true, presenceAtCap: false };
const allCap = { analyticsAtCap: true, jsErrorAtCap: true, presenceAtCap: false };
const presenceCap = { analyticsAtCap: false, jsErrorAtCap: false, presenceAtCap: true };

describe("planShed", () => {
  it("keeps everything when no budget is spent", () => {
    const out = planShed([row("vital", null), row("ping", "ping")], both);
    expect(out.kept).toEqual(["vital", "ping"]);
    expect(out.droppedPings).toBe(0);
    expect(out.droppedJsErrors).toBe(0);
  });

  // This is the regression the module exists for. Events arrive in arbitrary
  // order, so a sheddable row can sit BEFORE a measurement. The previous
  // implementation counted sheddable rows and spliced the last N statements
  // off the batch, which on this exact input removed the web_vital and kept
  // the ping — the exact opposite of the intent, and silent.
  it("sheds the ping even when the ping arrives before the measurement", () => {
    const out = planShed([row("ping", "ping"), row("vital", null), row("ping", "ping")], mainCap);
    expect(out.kept).toEqual(["vital"]);
    expect(out.droppedPings).toBe(2);
  });

  it("never sheds a measurement when only the main budget is spent", () => {
    const out = planShed([row("vital", null), row("api", null), row("view", null)], mainCap);
    expect(out.kept).toEqual(["vital", "api", "view"]);
    expect(out.droppedPings).toBe(0);
  });

  it("sheds js_error only on its own sub-cap, not on the main cap", () => {
    const batch = [row("err", "js_error"), row("vital", null)];
    expect(planShed(batch, errorCap).kept).toEqual(["vital"]);
    // Main cap alone must NOT drop errors — they still fit their own budget.
    expect(planShed(batch, mainCap).kept).toEqual(["err", "vital"]);
  });

  it("preserves arrival order among the rows it keeps", () => {
    const out = planShed(
      [row("a", null), row("ping", "ping"), row("b", null), row("err", "js_error"), row("c", null)],
      allCap,
    );
    expect(out.kept).toEqual(["a", "b", "c"]);
    expect(out.droppedPings).toBe(1);
    expect(out.droppedJsErrors).toBe(1);
  });

  it("reports a fully sheddable batch as empty so the caller can refuse it", () => {
    const out = planShed([row("ping", "ping"), row("ping", "ping")], mainCap);
    expect(out.kept).toEqual([]);
    expect(out.droppedPings).toBe(2);
  });

  it("returns an empty plan for an empty batch", () => {
    expect(planShed([], allCap)).toEqual({ kept: [], droppedPings: 0, droppedJsErrors: 0 });
  });

  // Presence pings are shed on their OWN budget too: the events rows were
  // never their storage (they upsert analytics_presence), so the events cap
  // alone does not speak for them.
  it("sheds pings on the presence sub-cap, not the events cap", () => {
    const batch = [row("vital", null), row("ping", "ping")];
    const out = planShed(batch, presenceCap);
    expect(out.kept).toEqual(["vital"]);
    expect(out.droppedPings).toBe(1);
  });

  it("counts each shed class separately when both caps bind", () => {
    const out = planShed(
      [row("ping", "ping"), row("err", "js_error"), row("ping", "ping"), row("err", "js_error")],
      allCap,
    );
    expect(out.kept).toEqual([]);
    expect(out.droppedPings).toBe(2);
    expect(out.droppedJsErrors).toBe(2);
  });
});
