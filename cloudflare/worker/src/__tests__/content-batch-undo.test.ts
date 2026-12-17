import { describe, expect, it } from "vitest";
import { batchBackupKey, planUndo, undoDecision, type BatchItemFacts } from "../content-batch-undo";

// An undo has to be safe before it is useful: it restores only what the batch
// provably published, and refuses a file someone else has touched since. These
// tests pin both halves, because the failure mode of getting it wrong is a
// silent overwrite of another admin's work.

const item = (overrides: Partial<BatchItemFacts> = {}): BatchItemFacts => ({
  dstKey: "content-files/qbank/cardiology/q1.json",
  newEtag: "etag-new",
  backupKey: "content-batch-backup/b1/qbank/cardiology/q1.json",
  alreadyUndone: false,
  ...overrides,
});

const now = (overrides: Partial<{ exists: boolean; etag: string | null }> = {}) => ({ exists: true, etag: "etag-new", ...overrides });

describe("one item", () => {
  it("restores a file that is still exactly what the batch published", () => {
    expect(undoDecision(item(), now())).toEqual({ action: "restore" });
  });

  it("deletes a file the batch created", () => {
    expect(undoDecision(item({ backupKey: null }), now())).toEqual({ action: "delete" });
  });

  it("refuses a file that changed after the batch", () => {
    // Someone else published over it: reverting their work is worse than
    // refusing, so this is a conflict a person has to look at.
    expect(undoDecision(item(), now({ etag: "etag-theirs" }))).toEqual({ action: "conflict", reason: "changed_since_batch" });
  });

  it("refuses a file that vanished", () => {
    expect(undoDecision(item(), now({ exists: false, etag: null }))).toEqual({ action: "conflict", reason: "missing_now" });
  });

  it("does nothing for an item already undone", () => {
    expect(undoDecision(item({ alreadyUndone: true }), now())).toEqual({ action: "skip", reason: "already_undone" });
  });

  it("treats an item with no new etag as a failed publish, not a file to delete", () => {
    // The copy failed, so this batch published nothing here: whatever is at
    // the destination is not its to reverse, and it is not a conflict either.
    expect(undoDecision(item({ newEtag: null, backupKey: null }), now())).toEqual({ action: "skip", reason: "nothing_published" });
    expect(undoDecision(item({ newEtag: null }), now({ etag: "etag-theirs" }))).toEqual({ action: "skip", reason: "nothing_published" });
  });

  it("needs a recorded etag to prove ownership", () => {
    // An item with a new etag but a destination that differs is someone else's.
    expect(undoDecision(item(), now({ etag: "etag-theirs" })).action).toBe("conflict");
  });
});

describe("a whole batch", () => {
  it("splits into restore, delete, conflict and skip", () => {
    const plan = planUndo([
      { item: item(), current: now() },
      { item: item({ dstKey: "content-files/qbank/a/new.json", backupKey: null }), current: now() },
      { item: item({ dstKey: "content-files/qbank/a/theirs.json" }), current: now({ etag: "etag-theirs" }) },
      { item: item({ dstKey: "content-files/qbank/a/done.json", alreadyUndone: true }), current: now() },
    ]);
    expect(plan.restore.map((i) => i.dstKey)).toEqual(["content-files/qbank/cardiology/q1.json"]);
    expect(plan.delete.map((i) => i.dstKey)).toEqual(["content-files/qbank/a/new.json"]);
    expect(plan.conflicts.map((i) => i.dstKey)).toEqual(["content-files/qbank/a/theirs.json"]);
    expect(plan.skipped.map((i) => i.dstKey)).toEqual(["content-files/qbank/a/done.json"]);
    expect(plan.nothingToDo).toBe(false);
    expect(plan.verdict).toBe("partial_conflict");
  });

  it("says clean when everything can be reversed", () => {
    const plan = planUndo([{ item: item(), current: now() }]);
    expect(plan.verdict).toBe("clean");
    expect(plan.nothingToDo).toBe(false);
  });

  it("says all_conflict when nothing can be reversed because others moved on", () => {
    const plan = planUndo([{ item: item(), current: now({ etag: "etag-theirs" }) }]);
    expect(plan.nothingToDo).toBe(true);
    expect(plan.verdict).toBe("all_conflict");
  });

  it("says nothing_to_undo for a batch that is already reversed", () => {
    const plan = planUndo([{ item: item({ alreadyUndone: true }), current: now() }]);
    expect(plan.nothingToDo).toBe(true);
    expect(plan.verdict).toBe("nothing_to_undo");
  });

  it("keeps the backup key with the item that will be restored", () => {
    const plan = planUndo([{ item: item(), current: now() }]);
    expect(plan.restore[0].backupKey).toBe("content-batch-backup/b1/qbank/cardiology/q1.json");
  });
});

describe("backup keys", () => {
  it("parks a file's previous bytes under the batch that overwrote it", () => {
    expect(batchBackupKey("b1", "qbank/cardiology/q1.json")).toBe("content-batch-backup/b1/qbank/cardiology/q1.json");
  });

  it("keeps batches apart even for the same file", () => {
    expect(batchBackupKey("b1", "qbank/x.json")).not.toBe(batchBackupKey("b2", "qbank/x.json"));
  });
});
