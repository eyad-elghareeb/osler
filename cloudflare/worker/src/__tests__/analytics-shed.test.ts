import { describe, it, expect } from "vitest";
import { planShed, type ShedCandidate } from "../analytics-shed";

/** Label a row with its shed class, mirroring how the ingest handler tags it. */
const row = (label: string, cls: ShedCandidate<string>["cls"]): ShedCandidate<string> => ({ item: label, cls });

const both = { analyticsAtCap: false, jsErrorAtCap: false, presenceAtCap: false };
const mainCap = { analyticsAtCap: true, jsErrorAtCap: false, presenceAtCap: false };
const errorCap = { analyticsAtCap: false, jsErrorAtCap: true, presenceAtCap: false };
const presenceCap = { analyticsAtCap: false, jsErrorAtCap: false, presenceAtCap: true };
const allCap = { analyticsAtCap: true, jsErrorAtCap: true, presenceAtCap: true };
const shedBoth = { analyticsAtCap: false, jsErrorAtCap: true, presenceAtCap: true };

describe("planShed", () => {
  it("keeps everything when no budget is spent", () => {
    const out = planShed([row("vital", null), row("ping", "ping")], both);
    expect(out.kept).toEqual(["vital", "ping"]);
    expect(out.droppedPings).toBe(0);
    expect(out.droppedJsErrors).toBe(0);
    expect(out.droppedEvents).toBe(0);
  });

  // This is the regression the module exists for. Events arrive in arbitrary
  // order, so a sheddable row can sit BEFORE a measurement. The previous
  // implementation counted sheddable rows and spliced the last N statements
  // off the batch, which on this exact input removed the web_vital and kept
  // the ping — the exact opposite of the intent, and silent.
  it("sheds the ping even when the ping arrives before the measurement", () => {
    const out = planShed([row("ping", "ping"), row("vital", null), row("ping", "ping")], presenceCap);
    expect(out.kept).toEqual(["vital"]);
    expect(out.droppedPings).toBe(2);
    expect(out.droppedEvents).toBe(0);
  });

  it("does not touch measurements when only a shed class is at its cap", () => {
    const out = planShed([row("vital", null), row("api", null), row("view", null)], presenceCap);
    expect(out.kept).toEqual(["vital", "api", "view"]);
    expect(out.droppedPings).toBe(0);
    expect(out.droppedEvents).toBe(0);
  });

  // The main cap is the account's protection, not an advisory hint: it governs
  // every analytics_events row, measurements included, because D1 hard-fails
  // every query (auth, sync, content) once the account's write limit is hit.
  it("sheds measurements on the main cap and reports them as droppedEvents", () => {
    const out = planShed([row("vital", null), row("view", null), row("ping", "ping")], mainCap);
    expect(out.kept).toEqual([]);
    expect(out.droppedEvents).toBe(2);
    expect(out.droppedPings).toBe(1);
  });

  it("sheds js_error on its own sub-cap, and on the main cap too", () => {
    const batch = [row("err", "js_error"), row("vital", null)];
    const ownCap = planShed(batch, errorCap);
    expect(ownCap.kept).toEqual(["vital"]);
    expect(ownCap.droppedJsErrors).toBe(1);
    // Every event row shares the main budget, so the main cap stops errors
    // before they can push the account over the limit.
    const main = planShed(batch, mainCap);
    expect(main.kept).toEqual([]);
    expect(main.droppedJsErrors).toBe(1);
    expect(main.droppedEvents).toBe(1);
  });

  it("preserves arrival order among the rows it keeps", () => {
    const out = planShed(
      [row("a", null), row("ping", "ping"), row("b", null), row("err", "js_error"), row("c", null)],
      shedBoth,
    );
    expect(out.kept).toEqual(["a", "b", "c"]);
    expect(out.droppedPings).toBe(1);
    expect(out.droppedJsErrors).toBe(1);
  });

  it("reports a fully sheddable batch as empty so the caller can answer 200", () => {
    const out = planShed([row("ping", "ping"), row("ping", "ping")], presenceCap);
    expect(out.kept).toEqual([]);
    expect(out.droppedPings).toBe(2);
  });

  it("returns an empty plan for an empty batch", () => {
    expect(planShed([], allCap)).toEqual({ kept: [], droppedPings: 0, droppedJsErrors: 0, droppedEvents: 0 });
  });

  it("counts each shed class separately when both caps bind", () => {
    const out = planShed(
      [row("ping", "ping"), row("err", "js_error"), row("ping", "ping"), row("err", "js_error")],
      shedBoth,
    );
    expect(out.kept).toEqual([]);
    expect(out.droppedPings).toBe(2);
    expect(out.droppedJsErrors).toBe(2);
    expect(out.droppedEvents).toBe(0);
  });
});
