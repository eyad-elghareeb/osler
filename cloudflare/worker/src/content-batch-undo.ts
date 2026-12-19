// ---------------------------------------------------------------------------
// Undoing a publish batch.
//
// A batch records, per file, what was published before it ran and what it
// published. Undoing means putting the earlier object back — and the decision
// about whether that is still the right thing to do is the interesting part.
//
// The rule: an undo restores only what it can prove it owns. If the file on the
// server is still exactly what this batch published, the undo is safe. If it is
// anything else, someone else has published over it, and silently reverting
// their work is worse than refusing: the conflict is reported and left alone.
//
// This module is pure. The caller does the R2 reads and copies; these functions
// decide what to do and what to tell the admin.
// ---------------------------------------------------------------------------

export interface BatchItemFacts {
  /** The student-facing key the batch wrote. */
  dstKey: string;
  /** Etag of what this batch published, recorded right after the copy. */
  newEtag: string | null;
  /** Where the previous object was copied before being overwritten, if there
   *  was one. NULL means the batch created this file. */
  backupKey: string | null;
  /** The item has already been undone (a retried undo, or a partial run). */
  alreadyUndone: boolean;
}

/** What is at the destination right now. */
export interface DestinationFacts {
  exists: boolean;
  etag: string | null;
}

export type UndoAction = "restore" | "delete" | "conflict" | "skip";

export interface UndoDecision {
  action: UndoAction;
  /** Why, as a code: the admin screen is translated. */
  reason?: "changed_since_batch" | "missing_now" | "already_undone" | "nothing_published";
}

/**
 * Decide what undoing one item means.
 *
 *   restore  the previous object is still in the backup, and the destination
 *            is still what this batch put there
 *   delete   the batch created this file and it is still untouched
 *   conflict the destination changed after the batch — leave it alone
 *   skip     nothing to do: already undone, or the destination vanished and
 *            there is no backup to put back
 */
export function undoDecision(item: BatchItemFacts, current: DestinationFacts): UndoDecision {
  if (item.alreadyUndone) return { action: "skip", reason: "already_undone" };

  // No etag recorded for what the batch published means it published nothing
  // here (a failed copy). Whatever is at the destination is not this batch's
  // to reverse, and calling it a conflict would alarm the admin about a file
  // this batch never touched.
  if (item.newEtag === null) return { action: "skip", reason: "nothing_published" };

  const untouched = item.newEtag !== null && current.exists && current.etag === item.newEtag;
  if (!untouched) {
    // Either the file changed after the batch, or it is gone. Both are states
    // this batch did not leave behind, so neither is its to reverse.
    return { action: "conflict", reason: current.exists ? "changed_since_batch" : "missing_now" };
  }

  // No backup means the batch created the file, so undoing removes it.
  return item.backupKey ? { action: "restore" } : { action: "delete" };
}

export interface UndoPlanItem {
  dstKey: string;
  action: UndoAction;
  reason?: UndoDecision["reason"];
  backupKey: string | null;
}

export interface UndoPlan {
  /** Items that will actually touch storage. */
  restore: UndoPlanItem[];
  delete: UndoPlanItem[];
  conflicts: UndoPlanItem[];
  skipped: UndoPlanItem[];
  /** True when nothing will change: every item is a conflict or a skip. */
  nothingToDo: boolean;
  /** The sentence a screen leads with, as a code. */
  verdict: "clean" | "partial_conflict" | "all_conflict" | "nothing_to_undo";
}

/** Turn per-item decisions into the plan an undo executes, in one pass. */
export function planUndo(items: Array<{ item: BatchItemFacts; current: DestinationFacts }>): UndoPlan {
  const plan: UndoPlan = { restore: [], delete: [], conflicts: [], skipped: [], nothingToDo: true, verdict: "clean" };
  for (const { item, current } of items) {
    const decision = undoDecision(item, current);
    const entry: UndoPlanItem = { dstKey: item.dstKey, action: decision.action, reason: decision.reason, backupKey: item.backupKey };
    if (decision.action === "restore") plan.restore.push(entry);
    else if (decision.action === "delete") plan.delete.push(entry);
    else if (decision.action === "conflict") plan.conflicts.push(entry);
    else plan.skipped.push(entry);
  }
  const touched = plan.restore.length + plan.delete.length;
  plan.nothingToDo = touched === 0;
  plan.verdict =
    touched === 0
      ? plan.conflicts.length > 0
        ? "all_conflict"
        : "nothing_to_undo"
      : plan.conflicts.length > 0
        ? "partial_conflict"
        : "clean";
  return plan;
}

/**
 * The categories an undo touched, derived from the keys it changed.
 *
 * An undo is a publish in reverse, and the manifest is what says what is
 * published: the tree lists the files a category holds, and the search index is
 * synced from that tree. Writing R2 and leaving the tree alone would leave the
 * manifest describing a file this undo deleted — clients request it and get
 * nothing — and the index still answering with a stem that is gone. So the
 * caller regenerates the manifest for exactly these categories, which is the
 * one funnel that also syncs the index (see regenerateManifestForCategory).
 *
 * Keys outside `content-files/<category>/` are not manifest material and are
 * ignored rather than guessed at.
 */
export function undoCategories(entries: Array<{ dstKey: string }>): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    const match = /^content-files\/([^/]+)\//.exec(entry.dstKey);
    const category = match?.[1];
    if (category && !out.includes(category)) out.push(category);
  }
  return out;
}

/** Where a file's previous bytes are parked while a batch is in force. */
export function batchBackupKey(batchId: string, relative: string): string {
  return `content-batch-backup/${batchId}/${relative}`;
}
