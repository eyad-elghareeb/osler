import { describe, it, expect } from "vitest";
import { splitValidPushKinds, toSyncPushBody } from "../sync-store";

/**
 * The MCP write tools hand the worker "kind → { id: record }"; the push path
 * speaks "kind → { records: { id: record } }". The translation is what makes
 * the student MCP's writes land at all — without it every write is refused as
 * an invalid progress document.
 */
describe("toSyncPushBody", () => {
  it("wraps each kind's records the way the app pushes them", () => {
    const body = toSyncPushBody({ tracker: { "it-1": { title: "Card" } }, notes: { "nt-1": { title: "Note" } } });
    expect(body).toEqual({
      tracker: { records: { "it-1": { title: "Card" } } },
      notes: { records: { "nt-1": { title: "Note" } } },
    });
    // The wrapped body passes the worker's own structural gate.
    const { pushKinds, kindErrors } = splitValidPushKinds(body);
    expect(pushKinds).toEqual(["notes", "tracker"]);
    expect(kindErrors).toEqual({});
  });

  it("drops malformed kinds instead of pushing a broken container", () => {
    expect(toSyncPushBody({ tracker: null as any, notes: { "nt-1": {} } })).toEqual({ notes: { records: { "nt-1": {} } } });
    expect(toSyncPushBody({ tracker: ["it-1"] as any })).toEqual({});
  });
});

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

  it("ignores unknown body keys, and reports a known kind that is not an object", () => {
    // An unknown key is not a kind, so it cannot be reported as one. A KNOWN
    // kind carrying something that is not an object is a truncated or mangled
    // payload, and skipping it in silence made the response say the push
    // succeeded while that kind never synced.
    const { pushKinds, kindErrors } = splitValidPushKinds({
      garbage: { records: 42 },
      sessions: "not-an-object",
      settings: { records: {} },
    });
    expect(pushKinds).toEqual(["settings"]);
    expect(Object.keys(kindErrors)).toEqual(["sessions"]);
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
