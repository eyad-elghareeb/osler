// The tombstone matrix, as a test.
//
// Every sync kind that can be deleted carries a tombstone or a two-phase
// counter, and the server merge honours it — checked per kind below. The one
// kind merged by UNION is `settings`, and a union merge cannot represent a
// deletion: a key removed on one device is re-added by the other forever. That
// is correct today only because nothing in the app removes a synced settings
// key; the guard at the bottom is what keeps it true, because the day someone
// adds "reset settings" every deleted preference comes back on the next sync
// and nothing else would notice.

import { describe, expect, it } from "vitest";
import { mergeKind } from "../sync-docs";
import settingsSource from "../../../../src/lib/osler/storage.ts?raw";

describe("a deleted record does not come back", () => {
  it("qbank: the tombstone out-ranks the live copy", () => {
    const remote = { "pack:q1": { uid: "pack", qid: "q1", timestamp: 100, attempts: 3 } };
    const local = { "pack:q1": { uid: "pack", qid: "q1", timestamp: 200, attempts: 0, deletedAt: 200 } };
    const merged = mergeKind(remote, local, "qbank");
    expect((merged.records["pack:q1"] as any).deletedAt).toBe(200);
  });

  it("flashcards: the tombstone wins the schedule and the counters do not regress", () => {
    const remote = { "deck:c1": { lastReviewed: 100, reviewCount: 9, correctCount: 7, ease: 2.5 } };
    const local = { "deck:c1": { lastReviewed: 200, reviewCount: 0, correctCount: 0, ease: 0, deletedAt: 200 } };
    const merged = mergeKind(remote, local, "flashcards");
    const card = merged.records["deck:c1"] as any;
    expect(card.deletedAt).toBe(200);
    // Monotonic counters: the merge refuses to lose ground the student earned.
    expect(card.reviewCount).toBe(9);
  });

  it("sessions: a deleted session stays deleted", () => {
    const remote = { s1: { id: "s1", completedAt: 100, score: 80 } };
    const local = { s1: { id: "s1", completedAt: 200, deletedAt: 200 } };
    const merged = mergeKind(remote, local, "sessions");
    expect((merged.records.s1 as any).deletedAt).toBe(200);
  });

  it("videoProgress: a cleared position stays cleared", () => {
    const remote = { v1: { t: 300, updatedAt: 100 } };
    const local = { v1: { t: 0, updatedAt: 200, deletedAt: 200 } };
    const merged = mergeKind(remote, local, "videoProgress");
    expect((merged.records.v1 as any).deletedAt).toBe(200);
  });

  it("tracker: a deleted board stays deleted", () => {
    const remote = { b1: { id: "b1", type: "board", updatedAt: 100 } };
    const local = { b1: { id: "b1", type: "board", updatedAt: 200, deletedAt: 200 } };
    const merged = mergeKind(remote, local, "tracker");
    expect((merged.records.b1 as any).deletedAt).toBe(200);
  });

  it("bookmarks: the delete counter out-ranks an older add", () => {
    const remote = { "/a.md": { a: 100 } };
    const local = { "/a.md": { a: 100, d: 200 } };
    const merged = mergeKind(remote, local, "bookmarks");
    const entry = merged.records["/a.md"] as any;
    expect(entry.d).toBe(200);
    expect(entry.a < entry.d).toBe(true);
  });
});

describe("settings is a union, so nothing may delete a synced key", () => {
  it("a changed value still wins (deletions INSIDE a value propagate)", () => {
    const remote = { theme: "light", "epub-highlights:book": [{ id: "h1" }, { id: "h2" }] };
    const local = { "epub-highlights:book": [{ id: "h1" }] };
    const merged = mergeKind(remote, local, "settings");
    expect((merged.records as any)["epub-highlights:book"]).toEqual([{ id: "h1" }]);
  });

  it("no code path removes a settings key, which is the only reason the union is safe", () => {
    // A union cannot express "this key was deleted": the other device's copy is
    // still there, so the key comes back. If a reset ever removes a synced
    // setting, it must tombstone it first — and this assertion is the thing
    // that will fail when someone tries.
    const removal = /(deleteCached|removeLocal|idbDelete)\(\s*["'`]settings:/;
    expect(removal.test(settingsSource)).toBe(false);
  });
});
