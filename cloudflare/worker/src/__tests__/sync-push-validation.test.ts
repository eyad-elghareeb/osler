import { describe, it, expect } from "vitest";
import { splitValidPushKinds } from "../index";

/**
 * The structural per-kind gate behind `PUT /v1/sync`. Locked-down behavior:
 * a body carrying one kind with a corrupt records container (null, array,
 * missing) no longer 400s the whole push — the valid kinds still apply and
 * the refused kind rides the response's `errors` map. Only a body where
 * NOTHING is valid is refused outright (now with honest per-kind detail
 * instead of the old blanket message).
 */
describe("splitValidPushKinds", () => {
  it("passes valid kinds through in SYNC_KINDS order", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({
      notes: { records: { n1: {} } },
      qbank: { records: { q1: {} } },
    });
    expect(pushKinds).toEqual(["qbank", "notes"]);
    expect(kindErrors).toEqual({});
  });

  it("isolates a null records container instead of rejecting the push", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({
      qbank: { records: { q1: {} } },
      notes: { records: null },
    });
    expect(pushKinds).toEqual(["qbank"]);
    expect(kindErrors).toEqual({ notes: "Invalid progress document: records must be a plain object" });
  });

  it("isolates array and missing records containers", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({
      qbank: { records: ["q1"] },
      flashcards: { updatedAt: 5 },
    });
    expect(pushKinds).toEqual([]);
    expect(Object.keys(kindErrors).sort()).toEqual(["flashcards", "qbank"]);
  });

  it("ignores unknown body keys and non-object entries entirely", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({
      garbage: { records: 42 },
      sessions: "not-an-object",
      settings: { records: {} },
    });
    expect(pushKinds).toEqual(["settings"]);
    expect(kindErrors).toEqual({});
  });

  it("reports every kind refused when nothing is valid", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({
      qbank: { records: [] },
      notes: { records: false },
    });
    expect(pushKinds).toEqual([]);
    expect(Object.keys(kindErrors).sort()).toEqual(["notes", "qbank"]);
  });
});

/**
 * The empty-body branch of `PUT /v1/sync` separates two zero-valid-kind
 * shapes: a CLEAN empty body (no kinds, no per-kind errors — e.g. a client
 * whose dirty set turned out to be a stale ghost) converges as a no-op 200,
 * while a body whose every kind is structurally garbage still refuses with
 * 400 + kindErrors. splitValidPushKinds is the exact input the branch keys
 * on, so both shapes are pinned here.
 */
describe("splitValidPushKinds · empty-body shapes", () => {
  it("a clean empty body produces no kinds and no errors → no-op 200", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({});
    expect(pushKinds).toEqual([]);
    expect(kindErrors).toEqual({});
  });

  it("a body with only unknown keys also stays clean → no-op 200", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({ junk: 7 });
    expect(pushKinds).toEqual([]);
    expect(kindErrors).toEqual({});
  });

  it("a garbage-only body errors every kind → still a 400, not a no-op", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({ tracker: { records: null } });
    expect(pushKinds).toEqual([]);
    expect(Object.keys(kindErrors)).toEqual(["tracker"]);
  });
});
