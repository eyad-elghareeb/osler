import { describe, it, expect } from "vitest";
import { mergeQbank, mergeFlashcards, mergeKind, SYNC_KINDS, gzipString, gunzipString, gunzipBytes, gunzipBytesBounded } from "../sync-docs";

describe("mergeQbank", () => {
  it("adds new records from local", () => {
    const r = mergeQbank({}, { "u:q1": { uid: "u", qid: "q1", correct: true, timestamp: 100 } });
    expect(r.changed).toBe(true);
    expect(r.records["u:q1"].correct).toBe(true);
  });

  it("keeps the newer record on conflict", () => {
    const remote = { "u:q1": { uid: "u", qid: "q1", correct: false, timestamp: 100 } };
    const local = { "u:q1": { uid: "u", qid: "q1", correct: true, timestamp: 200 } };
    const r = mergeQbank(remote, local);
    expect(r.records["u:q1"].correct).toBe(true);
    expect(r.changed).toBe(true);
  });

  it("ignores older local records", () => {
    const remote = { "u:q1": { uid: "u", qid: "q1", correct: true, timestamp: 200 } };
    const local = { "u:q1": { uid: "u", qid: "q1", correct: false, timestamp: 100 } };
    const r = mergeQbank(remote, local);
    expect(r.records["u:q1"].correct).toBe(true);
    expect(r.changed).toBe(false);
  });

  it("reports no change when local is a no-op re-push", () => {
    const records = { "u:q1": { uid: "u", qid: "q1", correct: true, timestamp: 100 } };
    const r = mergeQbank(records, records);
    expect(r.changed).toBe(false);
  });

  it("preserves remote-only records", () => {
    const remote = { "u:q1": { uid: "u", qid: "q1", correct: true, timestamp: 100 } };
    const r = mergeQbank(remote, { "u:q2": { uid: "u", qid: "q2", correct: false, timestamp: 50 } });
    expect(r.records["u:q1"]).toBeDefined();
    expect(r.records["u:q2"]).toBeDefined();
  });
});

describe("mergeFlashcards", () => {
  it("merges on lastReviewed", () => {
    const remote = { "d:c1": { ease: 2.5, lastReviewed: 100 } };
    const local = { "d:c1": { ease: 2.7, lastReviewed: 200 } };
    const r = mergeFlashcards(remote, local);
    expect(r.records["d:c1"].ease).toBe(2.7);
    expect(r.changed).toBe(true);
  });

  it("never lets the counters go backwards when the newer record has fewer", () => {
    // The laptop pulled late: its record is newer but knows about 3 reviews,
    // while the phone's older record had counted 5.
    const remote = { "d:c1": { ease: 2.5, lastReviewed: 100, reviewCount: 5, correctCount: 4 } };
    const local = { "d:c1": { ease: 2.7, lastReviewed: 200, reviewCount: 3, correctCount: 2 } };
    const r = mergeFlashcards(remote, local);
    expect(r.records["d:c1"].ease).toBe(2.7);          // the newer schedule still wins
    expect(r.records["d:c1"].lastReviewed).toBe(200);
    expect(r.records["d:c1"].reviewCount).toBe(5);     // the count does not drop
    expect(r.records["d:c1"].correctCount).toBe(4);
  });

  it("ignores stale flashcards", () => {
    const remote = { "d:c1": { ease: 2.7, lastReviewed: 200 } };
    const local = { "d:c1": { ease: 2.0, lastReviewed: 50 } };
    const r = mergeFlashcards(remote, local);
    expect(r.records["d:c1"].ease).toBe(2.7);
    expect(r.changed).toBe(false);
  });
});

describe("mergeKind — a malformed timestamp cannot poison a record", () => {
  // Record bodies are attacker-controllable (P2P import, cloud PUT, restored
  // backup). NaN compares false against everything, so a poisoned record on the
  // remote side silently rejected EVERY later update to that key: one bad
  // timestamp froze a student's progress for that item permanently, and the
  // merge reported "unchanged" rather than failing.
  it("lets a real local update replace a remote record with a non-numeric time", () => {
    const remote = { q1: { timestamp: "not-a-number", done: true, score: 0 } };
    const local = { q1: { timestamp: 1_700_000_000_000, done: true, score: 9 } };
    const out = mergeKind(remote, local, "qbank");
    expect(out.records.q1).toEqual(local.q1);
    expect(out.changed).toBe(true);
  });

  it("does not let a non-numeric local time win over a real remote one", () => {
    const remote = { q1: { timestamp: 1_700_000_000_000, done: true, score: 9 } };
    const local = { q1: { timestamp: "later", done: true, score: 1 } };
    const out = mergeKind(remote, local, "qbank");
    expect(out.records.q1).toEqual(remote.q1);
  });

  it("treats two malformed times as a tie decided by content", () => {
    const remote = { n1: { updatedAt: null, body: "a" } };
    const local = { n1: { updatedAt: "x", body: "b" } };
    const out = mergeKind(remote, local, "notes");
    // Both coerce to 0, so the content differs and local wins deterministically.
    expect(out.records.n1.body).toBe("b");
    expect(out.changed).toBe(true);
  });

  it("survives numeric strings and Infinity without freezing", () => {
    const remote = { v1: { updatedAt: 1_700_000_000_000, pct: 40 } };
    const local = { v1: { updatedAt: "1700000000001", pct: 90 } };
    const out = mergeKind(remote, local, "videoProgress");
    expect(out.records.v1.pct).toBe(90);
  });
});

describe("mergeKind — sessions", () => {
  it("merges saved sessions on completedAt with startedAt fallback", () => {
    const remote = { "s1": { id: "s1", startedAt: 100, completedAt: 200, score: 60 } };
    const local = { "s1": { id: "s1", startedAt: 100, completedAt: 300, score: 80 } };
    const r = mergeKind(remote, local, "sessions");
    expect(r.records["s1"].score).toBe(80);
    expect(r.changed).toBe(true);
  });

  it("merges in-progress sessions via startedAt", () => {
    const remote = { "s2": { id: "s2", startedAt: 500 } };
    const local = { "s2": { id: "s2", startedAt: 600, currentIndex: 4 } };
    const r = mergeKind(remote, local, "sessions");
    expect(r.records["s2"].currentIndex).toBe(4);
  });

  it("ranks a post-completion edit by updatedAt, not the frozen completedAt", () => {
    // A flag toggle stamps updatedAt and leaves completedAt alone; a
    // tombstone stamps both at delete time. The later EDIT wins either
    // way round — ranking by completedAt alone dropped the toggle when
    // it was newer and dropped the deletion when it was newer.
    const toggle = { id: "s3", startedAt: 100, completedAt: 200, updatedAt: 900, flagged: { q1: true } };
    const tombstone = { id: "s3", startedAt: 100, completedAt: 500, updatedAt: 500, deletedAt: 500 };
    const toggleWins = mergeKind({ s3: tombstone }, { s3: toggle }, "sessions");
    expect(toggleWins.records["s3"].deletedAt).toBeUndefined();
    expect(toggleWins.records["s3"].flagged).toEqual({ q1: true });
    const deleteWins = mergeKind(
      { s3: { ...toggle, updatedAt: 300 } },
      { s3: tombstone },
      "sessions",
    );
    expect(deleteWins.records["s3"].deletedAt).toBe(500);
  });
});

describe("mergeKind — notes", () => {
  it("keeps the note with the latest updatedAt", () => {
    const remote = { "n1": { id: "n1", updatedAt: 100, text: "old" } };
    const local = { "n1": { id: "n1", updatedAt: 200, text: "new" } };
    const r = mergeKind(remote, local, "notes");
    expect(r.records["n1"].text).toBe("new");
    expect(r.changed).toBe(true);
  });
});

describe("mergeKind — articleHighlights (item-list kinds)", () => {
  it("merges item lists by id and keeps the newer item", () => {
    const remote = { "u:q1": [{ id: "h1", text: "a", createdAt: 100 }, { id: "h2", text: "b", createdAt: 150 }] };
    const local = { "u:q1": [{ id: "h1", text: "a edited", createdAt: 200 }], "u:q2": [{ id: "h3", text: "c", createdAt: 50 }] };
    const r = mergeKind(remote, local, "articleHighlights");
    expect(r.records["u:q1"]).toHaveLength(2);
    expect(r.records["u:q1"].find((h: any) => h.id === "h1").text).toBe("a edited");
    expect(r.records["u:q2"]).toHaveLength(1);
    expect(r.changed).toBe(true);
  });

  it("reports no change on a no-op re-push", () => {
    const doc = { "u:q1": [{ id: "h1", text: "a", createdAt: 100 }] };
    const r = mergeKind(doc, doc, "articleHighlights");
    expect(r.changed).toBe(false);
  });

  it("a tombstone (deletedAt) out-ranks the older live item on every replica", () => {
    // Device B deleted highlight h1 → its doc carries only the tombstone.
    const now = Date.now();
    const tombstone = { id: "h1", deletedAt: now - 1_000, updatedAt: now - 1_000 };
    const live = { id: "h1", text: "still there", color: "yellow", createdAt: now - 60_000 };
    // Push from the deleting device: server doc holds the live item.
    const pushed = mergeKind({ "u:q1": [live] }, { "u:q1": [tombstone] }, "articleHighlights");
    expect(pushed.records["u:q1"].find((h: any) => h.id === "h1").deletedAt).toBe(now - 1_000);
    expect(pushed.changed).toBe(true);
    // Another device that missed the deletion pushes its stale live copy —
    // the tombstone must win so the highlight is not resurrected.
    const stale = mergeKind({ "u:q1": [tombstone] }, { "u:q1": [live] }, "articleHighlights");
    expect(stale.records["u:q1"].find((h: any) => h.id === "h1").deletedAt).toBe(now - 1_000);
  });

  it("keeps live items created after the tombstone (re-highlight is not suppressed)", () => {
    const tombstone = { id: "h1", deletedAt: 5_000, updatedAt: 5_000 };
    const rehighlight = { id: "h1", text: "new", color: "green", createdAt: 9_000 };
    const r = mergeKind({ "u:q1": [tombstone] }, { "u:q1": [rehighlight] }, "articleHighlights");
    expect(r.records["u:q1"].find((h: any) => h.id === "h1").text).toBe("new");
  });

  it("propagates note deletion via a tombstone (updatedAt-ranked per-key merge)", () => {
    const now = Date.now();
    const live = { id: "n1", title: "t", body: "b", createdAt: now - 60_000, updatedAt: now - 60_000 };
    const tombstone = { id: "n1", title: "", body: "", createdAt: now - 60_000, updatedAt: now, deletedAt: now };
    // Deleting device pushes; server doc still has the live note.
    const pushed = mergeKind({ n1: live }, { n1: tombstone }, "notes");
    expect(pushed.records.n1.deletedAt).toBe(now);
    // A stale device re-pushes its live copy — the tombstone wins.
    const stale = mergeKind({ n1: tombstone }, { n1: live }, "notes");
    expect(stale.records.n1.deletedAt).toBe(now);
  });

  it("bookmarks: removal propagates via deletedAt and a later re-add revives", () => {
    const now = Date.now();
    // Device B removed the bookmark → its doc marks the tombstone.
    const removed = mergeKind({ "lib/a.md": { a: now - 60_000 } }, { "lib/a.md": { a: now - 60_000, d: now } }, "bookmarks");
    expect(removed.records["lib/a.md"].d).toBe(now);
    // Stale device still reports the bare add — stays removed.
    const stale = mergeKind({ "lib/a.md": { a: now - 60_000, d: now } }, { "lib/a.md": { a: now - 60_000 } }, "bookmarks");
    expect(stale.records["lib/a.md"].d).toBe(now);
    // Legacy `1` docs migrate: a deletion out-ranks an unknown-time add.
    const legacy = mergeKind({ "lib/b.md": 1 as any }, { "lib/b.md": { a: 0, d: now } }, "bookmarks");
    expect(legacy.records["lib/b.md"].d).toBe(now);
    // Re-adding on any device (newer a) revives the bookmark.
    const revived = mergeKind({ "lib/a.md": { a: now - 60_000, d: now } }, { "lib/a.md": { a: now + 1_000 } }, "bookmarks");
    expect(revived.records["lib/a.md"].d).toBe(now);
    expect(revived.records["lib/a.md"].a).toBe(now + 1_000);
  });

  it("prunes tombstones past the retention window", () => {
    const now = Date.now();
    const expired = { id: "h1", deletedAt: now - 91 * 86_400_000, updatedAt: now - 91 * 86_400_000 };
    const fresh = { id: "h2", deletedAt: now - 1_000, updatedAt: now - 1_000 };
    const r = mergeKind({}, { "u:q1": [expired, fresh] }, "articleHighlights");
    const ids = r.records["u:q1"].map((h: any) => h.id);
    expect(ids).not.toContain("h1");
    expect(ids).toContain("h2");
    expect(r.changed).toBe(true);
  });
});

describe("mergeKind — bookmarks", () => {
  it("unions bookmark paths and wins on add (two-phase LWW entries)", () => {
    const remote = { "physics/thermo": { a: 100 } };
    const local = { "cardio/mi": { a: 200 } };
    const r = mergeKind(remote, local, "bookmarks");
    expect(r.records).toEqual({ "physics/thermo": { a: 100 }, "cardio/mi": { a: 200 } });
    expect(r.changed).toBe(true);
  });

  it("reports no change when nothing new is added", () => {
    const remote = { "a": { a: 1 }, "b": { a: 2 } };
    const r = mergeKind(remote, { "b": { a: 2 } }, "bookmarks");
    expect(r.changed).toBe(false);
  });

  it("drops a non-finite deletedAt instead of storing NaN", () => {
    const r = mergeKind({ "a": { a: 100 } }, { "a": { a: 100, d: "abc" as any } }, "bookmarks");
    expect(r.records["a"]).toEqual({ a: 100 });
    expect(JSON.stringify(r.records)).not.toContain("null");
  });
});

describe("mergeKind — videos", () => {
  it("unions watched videos and keeps the newest mark/unmark counters", () => {
    const remote = { "vid-1": { a: 100 }, "vid-2": { a: 200, d: 300 } };
    const local = { "vid-2": { a: 400 }, "vid-3": { a: 500 } };
    const r = mergeKind(remote, local, "videos");
    expect(r.records["vid-1"]).toEqual({ a: 100 });
    expect(r.records["vid-2"]).toEqual({ a: 400, d: 300 });
    expect(r.records["vid-3"]).toEqual({ a: 500 });
    expect(r.changed).toBe(true);
  });

  it("reports no change on a no-op re-push", () => {
    const doc = { "vid-1": { a: 100 }, "vid-2": { a: 200, d: 300 } };
    const r = mergeKind(doc, doc, "videos");
    expect(r.changed).toBe(false);
  });
});

describe("mergeKind — account-scoped notifications", () => {
  const key = "osler-notifications-v1::account:user-1";

  it("keeps the read state when devices merge different arrays", () => {
    const remote = { [key]: JSON.stringify([{ id: "n1", createdAt: 1, readAt: null }]) };
    const local = { [key]: JSON.stringify([{ id: "n1", createdAt: 1, readAt: 200 }]) };
    const r = mergeKind(remote, local, "settings");
    expect(JSON.parse(r.records[key])[0].readAt).toBe(200);
    expect(r.changed).toBe(true);
  });

  it("unions dismissals and keeps the newest ticket snapshot", () => {
    const metaKey = "osler-notifications-meta-v1::account:user-1";
    const remote = { [metaKey]: JSON.stringify({ dismissedIds: ["n1"], ticketSnap: { t1: { status: "open", version: 1 } } }) };
    const local = { [metaKey]: JSON.stringify({ dismissedIds: ["n2"], ticketSnap: { t1: { status: "resolved", version: 2 } } }) };
    const r = mergeKind(remote, local, "settings");
    const merged = JSON.parse(r.records[metaKey]);
    expect(merged.dismissedIds).toEqual(["n1", "n2"]);
    expect(merged.ticketSnap.t1.status).toBe("resolved");
  });

  it("a stale device cannot regress the monotonic meta fields", () => {
    // seenExamResults is documented in notifications.ts as "unioned on
    // merge", examResultsSeeded only ever flips false -> true, and
    // lastEditEventSeq is a monotonic cursor. A device that has not seen
    // the newer meta yet pushes its older copy on every sync; taking its
    // fields wholesale re-alerts released exam results and replays
    // content-edit events the student was already told about.
    const metaKey = "osler-notifications-meta-v1::account:user-1";
    const remote = { [metaKey]: JSON.stringify({ dismissedIds: [], seenAnnouncementIds: [], ticketSnap: {}, seenExamResults: ["attempt-1"], examResultsSeeded: true, lastEditEventSeq: 42 }) };
    const stale = { [metaKey]: JSON.stringify({ dismissedIds: [], seenAnnouncementIds: [], ticketSnap: {}, seenExamResults: ["attempt-2"], examResultsSeeded: false, lastEditEventSeq: 7 }) };
    const r = mergeKind(remote, stale, "settings");
    const merged = JSON.parse(r.records[metaKey]);
    expect(merged.seenExamResults).toEqual(["attempt-1", "attempt-2"]);
    expect(merged.examResultsSeeded).toBe(true);
    expect(merged.lastEditEventSeq).toBe(42);
  });
});

describe("mergeKind — videoProgress", () => {
  it("keeps the newest position per video on updatedAt", () => {
    const remote = { "vid-1": { t: 120, updatedAt: 100 } };
    const local = { "vid-1": { t: 300, updatedAt: 200 } };
    const r = mergeKind(remote, local, "videoProgress");
    expect(r.records["vid-1"].t).toBe(300);
    expect(r.changed).toBe(true);
  });

  it("ignores stale positions and reports no change on a no-op re-push", () => {
    const remote = { "vid-1": { t: 300, updatedAt: 200 } };
    const stale = mergeKind(remote, { "vid-1": { t: 120, updatedAt: 100 } }, "videoProgress");
    expect(stale.records["vid-1"].t).toBe(300);
    expect(stale.changed).toBe(false);
  });

  it("a finish tombstone (newer updatedAt) clears the position on every replica", () => {
    const now = Date.now();
    const live = { t: 300, d: 600, updatedAt: now - 60_000 };
    const tombstone = { t: 0, updatedAt: now, deletedAt: now };
    const pushed = mergeKind({ "vid-1": live }, { "vid-1": tombstone }, "videoProgress");
    expect(pushed.records["vid-1"].deletedAt).toBe(now);
    expect(pushed.changed).toBe(true);
    // A stale device re-pushes its live copy — the tombstone wins.
    const stale = mergeKind({ "vid-1": tombstone }, { "vid-1": live }, "videoProgress");
    expect(stale.records["vid-1"].deletedAt).toBe(now);
  });

  it("a newer save after a finish revives the position", () => {
    const now = Date.now();
    const tombstone = { t: 0, updatedAt: now - 60_000, deletedAt: now - 60_000 };
    const resumed = { t: 45, updatedAt: now };
    const r = mergeKind({ "vid-1": tombstone }, { "vid-1": resumed }, "videoProgress");
    expect(r.records["vid-1"].t).toBe(45);
    expect(r.records["vid-1"].deletedAt).toBeUndefined();
  });
});

describe("SYNC_KINDS", () => {
  it("covers every kind merged by the worker (session-bound data rides in `sessions`)", () => {
    expect(SYNC_KINDS).toEqual(["qbank", "flashcards", "sessions", "notes", "articleHighlights", "bookmarks", "videos", "videoProgress", "achievements", "settings", "tracker", "annotations"]);
  });
});

describe("mergeKind — achievements", () => {
  it("merges on unlockedAt, keeping the later unlock", () => {
    const remote = { "first-steps": { id: "first-steps", unlockedAt: 100 } };
    const local = { "first-steps": { id: "first-steps", unlockedAt: 200 }, "marathon": { id: "marathon", unlockedAt: 300 } };
    const r = mergeKind(remote, local, "achievements");
    expect(r.records["first-steps"].unlockedAt).toBe(200);
    expect(r.records["marathon"].unlockedAt).toBe(300);
    expect(r.changed).toBe(true);
  });

  it("ignores older unlocks and reports no change on a no-op re-push", () => {
    const doc = { "first-steps": { id: "first-steps", unlockedAt: 100 } };
    const r = mergeKind(doc, doc, "achievements");
    expect(r.records["first-steps"].unlockedAt).toBe(100);
    expect(r.changed).toBe(false);
  });
});

describe("mergeKind — annotations", () => {
  it("keeps the newer edit of the same annotation", () => {
    const remote = { "ink-1": { id: "ink-1", updatedAt: 100, anchor: { kind: "ink" } } };
    const local = { "ink-1": { id: "ink-1", updatedAt: 200, anchor: { kind: "ink" } } };
    const r = mergeKind(remote, local, "annotations");
    expect(r.records["ink-1"].updatedAt).toBe(200);
    expect(r.changed).toBe(true);
  });

  it("keeps a delete that the other device never saw", () => {
    const remote = { "ink-1": { id: "ink-1", updatedAt: 100 } };
    const local = { "ink-1": { id: "ink-1", updatedAt: 300, deletedAt: 300 } };
    const r = mergeKind(remote, local, "annotations");
    expect(r.records["ink-1"].deletedAt).toBe(300);
  });

  it("lets a newer edit outrank an older delete", () => {
    const remote = { "ink-1": { id: "ink-1", updatedAt: 400 } };
    const local = { "ink-1": { id: "ink-1", updatedAt: 300, deletedAt: 300 } };
    const r = mergeKind(remote, local, "annotations");
    expect(r.records["ink-1"].updatedAt).toBe(400);
  });
});

describe("gzip codec", () => {
  it("round-trips a string through base64 gzip", async () => {
    const text = JSON.stringify({ a: 1, b: "hello", list: [1, 2, 3] });
    const compressed = await gzipString(text);
    const decompressed = await gunzipString(compressed);
    expect(decompressed).toBe(text);
  });

  it("round-trips raw bytes through gunzipBytes", async () => {
    const text = "some large payload ".repeat(1000);
    const compressed = await gzipString(text);
    const bytes = Uint8Array.from(atob(compressed), (c) => c.charCodeAt(0));
    expect(await gunzipBytes(bytes)).toBe(text);
  });

  it("gunzipBytesBounded returns content within the cap", async () => {
    const text = "some large payload ".repeat(1000);
    const compressed = await gzipString(text);
    const bytes = Uint8Array.from(atob(compressed), (c) => c.charCodeAt(0));
    expect(await gunzipBytesBounded(bytes, text.length)).toBe(text);
  });

  it("gunzipBytesBounded aborts when the cap is exceeded", async () => {
    const text = "some large payload ".repeat(1000);
    const compressed = await gzipString(text);
    const bytes = Uint8Array.from(atob(compressed), (c) => c.charCodeAt(0));
    await expect(gunzipBytesBounded(bytes, 100)).rejects.toThrow("Request body is too large");
  });

  it("gunzipBytesBounded accepts a stream and never buffers it whole", async () => {
    const text = "some large payload ".repeat(1000);
    const bytes = Uint8Array.from(atob(await gzipString(text)), (c) => c.charCodeAt(0));
    // A chunked request has no content-length, so the stream form is the only
    // way to bound the compressed bytes before they are read.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        // Deliberately dribbled out so a whole-body buffer would be required to
        // get past the first chunk.
        c.enqueue(bytes.subarray(0, 20));
        c.enqueue(bytes.subarray(20));
        c.close();
      },
    });
    expect(await gunzipBytesBounded(stream, text.length)).toBe(text);
  });

  it("gunzipBytesBounded rejects an oversized stream without decompressing it", async () => {
    // Incompressible bytes: the COMPRESSED size exceeds the cap, so the bound
    // must fire on the compressed meter rather than waiting for the output.
    const raw = new Uint8Array(4000).map((_, i) => (i * 2654435761) % 251);
    const gz = new Uint8Array(
      await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer(),
    );
    expect(gz.byteLength).toBeGreaterThan(100);
    await expect(gunzipBytesBounded(gz, 100)).rejects.toThrow("Request body is too large");
  });

  it("gunzipBytesBounded treats a NaN or non-positive cap as zero, not as no limit", async () => {
    // `total > NaN` is false for every total, so an unvalidated cap silently
    // disabled the entire bound — the one failure mode this function exists to
    // prevent.
    const bytes = Uint8Array.from(atob(await gzipString("payload ".repeat(500))), (c) => c.charCodeAt(0));
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      await expect(gunzipBytesBounded(bytes, bad)).rejects.toThrow("Request body is too large");
    }
  });

  it("gunzipBytesBounded still surfaces a corrupt gzip as itself, not as 'too large'", async () => {
    const bytes = Uint8Array.from(atob(await gzipString("hello ".repeat(200))), (c) => c.charCodeAt(0));
    bytes[12] = 0xff; // corrupt a mid-stream byte
    await expect(gunzipBytesBounded(bytes, 10_000)).rejects.toThrow();
    await expect(gunzipBytesBounded(bytes, 10_000)).rejects.not.toThrow("Request body is too large");
  });

  it("compresses repetitive content well below raw size", async () => {
    const text = JSON.stringify({ records: Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => [`u:q${i}`, { uid: "u", qid: `q${i}`, correct: i % 2 === 0, flagged: false, timestamp: 1_000_000_000 + i }]),
    ) });
    const compressed = await gzipString(text);
    const decoded = atob(compressed);
    expect(decoded.length).toBeLessThan(text.length / 3);
  });
});

describe("mergeKind — a far-future stamp cannot pin a record against deletion", () => {
  // A record stamped years ahead (a skewed clock, a crafted backup/P2P
  // import that then cloud-syncs) outranked every later edit and tombstone:
  // the deletion merged as "older" and the record resurrected on every pull,
  // permanently. The merge door heals such stamps to now, so the stored
  // record is never more than the skew allowance ahead and a present-day
  // tombstone stamped after the heal wins.
  const future = Date.now() + 10 * 365 * 86_400_000;

  it("heals a future-stamped note on entry, then a tombstone deletes it", () => {
    const entered = mergeKind({}, { n1: { id: "n1", text: "pinned", updatedAt: future } }, "notes");
    expect(entered.records.n1.updatedAt).toBeLessThanOrEqual(Date.now());
    const now = Date.now() + 1;
    const deleted = mergeKind(entered.records, { n1: { id: "n1", deletedAt: now, updatedAt: now } }, "notes");
    expect(deleted.records.n1.deletedAt).toBe(now);
  });

  it("heals a pre-poisoned stored note on the next push of its kind", () => {
    const healed = mergeKind({ n1: { id: "n1", text: "pinned", updatedAt: future } }, {}, "notes");
    expect(healed.changed).toBe(true);
    expect(healed.records.n1.updatedAt).toBeLessThanOrEqual(Date.now());
  });

  it("heals a future-stamped session, then a tombstone deletes it", () => {
    const entered = mergeKind({}, { s1: { id: "s1", completedAt: future } }, "sessions");
    expect(entered.records.s1.completedAt).toBeLessThanOrEqual(Date.now());
    const now = Date.now() + 1;
    const deleted = mergeKind(
      entered.records,
      { s1: { id: "s1", completedAt: now - 1000, updatedAt: now, deletedAt: now } },
      "sessions",
    );
    expect(deleted.records.s1.deletedAt).toBe(now);
  });

  it("heals a future-stamped flashcard, then a tombstone deletes it", () => {
    const entered = mergeKind({}, { "d:c1": { ease: 2.5, lastReviewed: future } }, "flashcards");
    expect(entered.records["d:c1"].lastReviewed).toBeLessThanOrEqual(Date.now());
    const now = Date.now() + 1;
    const deleted = mergeKind(entered.records, { "d:c1": { ease: 2.5, lastReviewed: now, deletedAt: now } }, "flashcards");
    expect(deleted.records["d:c1"].deletedAt).toBe(now);
  });

  it("heals a future bookmark add counter, then a removal beats it", () => {
    const entered = mergeKind({}, { "article-1": { a: future } }, "bookmarks");
    expect(entered.records["article-1"].a).toBeLessThanOrEqual(Date.now());
    const now = Date.now() + 1;
    const removed = mergeKind(entered.records, { "article-1": { a: now - 1000, d: now } }, "bookmarks");
    expect(removed.records["article-1"].a).toBeLessThanOrEqual(removed.records["article-1"].d);
  });

  it("heals a future-stamped highlight, then a tombstone deletes it", () => {
    const entered = mergeKind(
      {},
      { "u:q1": [{ id: "h1", text: "pinned", createdAt: future, updatedAt: future }] },
      "articleHighlights",
    );
    expect(entered.records["u:q1"][0].createdAt).toBeLessThanOrEqual(Date.now());
    const now = Date.now() + 1;
    const deleted = mergeKind(entered.records, { "u:q1": [{ id: "h1", deletedAt: now, updatedAt: now }] }, "articleHighlights");
    expect(deleted.records["u:q1"][0].deletedAt).toBe(now);
  });

  it("leaves stamps within the skew allowance alone", () => {
    const slightlyAhead = Date.now() + 60_000;
    const r = mergeKind({}, { n1: { id: "n1", text: "skewed", updatedAt: slightlyAhead } }, "notes");
    expect(r.records.n1.updatedAt).toBe(slightlyAhead);
  });
});
