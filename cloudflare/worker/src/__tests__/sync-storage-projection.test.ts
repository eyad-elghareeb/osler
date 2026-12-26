import { describe, it, expect } from "vitest";
import { projectUserStorageBytes } from "../sync-orchestrator";

/**
 * The quota projection behind `PUT /v1/sync`'s `quota.usedBytes`, which the
 * client's "Cloud storage used" bar renders.
 *
 * The bug these lock down: a pushed kind is excluded from the baseline
 * because `changedKindBytes` is supposed to supply its new size — but a kind
 * whose merge is a no-op gets no write and no entry in that map, so its real
 * stored bytes vanished from the total. "Sync Now" pushes every kind, so a
 * sync that changed nothing reported ~0 used bytes and the bar emptied itself
 * on success.
 */
describe("projectUserStorageBytes", () => {
  const rows = [
    { kind: "qbank:1", raw_bytes: 1000 },
    { kind: "qbank:2", raw_bytes: 500 },
    { kind: "flashcards", raw_bytes: 200 },
    { kind: "notes", raw_bytes: 50 },
    { kind: "highlights", raw_bytes: 999 },
  ];

  it("counts a full push that changed nothing as the real total", () => {
    const total = projectUserStorageBytes({
      rows,
      // "Sync Now" marks every kind dirty.
      pushedKinds: new Set(["qbank", "flashcards", "notes"]),
      retiredKinds: new Set(),
      changedKindBytes: new Map(),
    });
    // qbank segments 1000 + 500, flashcards 200, notes 50. The retired
    // "highlights" row is not in the push body and so is counted here; a real
    // request lists it in retiredKinds, which the next test covers.
    expect(total).toBe(1000 + 500 + 200 + 50 + 999);
  });

  it("keeps a no-op pushed kind's bytes even when other kinds change", () => {
    const total = projectUserStorageBytes({
      rows,
      pushedKinds: new Set(["qbank", "flashcards", "notes"]),
      retiredKinds: new Set(["highlights"]),
      // Only qbank actually changed; flashcards and notes were no-ops.
      changedKindBytes: new Map([["qbank", 1700]]),
    });
    // New qbank size + the untouched stored size of the two no-op kinds.
    expect(total).toBe(1700 + 200 + 50);
  });

  it("never counts a row the same request deletes", () => {
    const total = projectUserStorageBytes({
      rows,
      pushedKinds: new Set(["qbank"]),
      retiredKinds: new Set(["highlights"]),
      changedKindBytes: new Map([["qbank", 4000]]),
    });
    expect(total).toBe(4000 + 200 + 50);
  });

  it("folds segment rows into their logical kind", () => {
    const total = projectUserStorageBytes({
      rows: [{ kind: "qbank:1", raw_bytes: 10 }, { kind: "qbank:2", raw_bytes: 15 }],
      pushedKinds: new Set(["qbank"]),
      retiredKinds: new Set(),
      changedKindBytes: new Map(),
    });
    expect(total).toBe(25);
  });

  it("does not double-count malformed zombie rows the push deletes", () => {
    // "notes:abc" / "NOTES:3" are served by a notes read and deleted by the
    // re-pack, so they belong to the pushed kind — baseline + new bytes
    // would count them twice and could 413 a shrinking push.
    const total = projectUserStorageBytes({
      rows: [
        { kind: "notes:1", raw_bytes: 100 },
        { kind: "notes:abc", raw_bytes: 900 },
        { kind: "NOTES:3", raw_bytes: 800 },
        { kind: "flashcards", raw_bytes: 200 },
      ],
      pushedKinds: new Set(["notes"]),
      retiredKinds: new Set(),
      changedKindBytes: new Map([["notes", 120]]),
    });
    expect(total).toBe(120 + 200);
  });

  it("is empty for a user with no rows", () => {
    expect(
      projectUserStorageBytes({
        rows: [],
        pushedKinds: new Set(["qbank"]),
        retiredKinds: new Set(),
        changedKindBytes: new Map(),
      }),
    ).toBe(0);
  });

  it("tolerates a null/NaN raw_bytes without poisoning the total", () => {
    const total = projectUserStorageBytes({
      rows: [{ kind: "notes", raw_bytes: null }, { kind: "settings", raw_bytes: 120 }],
      pushedKinds: new Set(["notes"]),
      retiredKinds: new Set(),
      changedKindBytes: new Map(),
    });
    expect(total).toBe(120);
  });
});
