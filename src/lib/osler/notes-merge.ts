/**
 * Merging notes from another device without eating anyone's words.
 *
 * A note merges per id by `updatedAt`, newest wins. That is right for a
 * deleted flag and wrong for text: two devices that both edited the same note
 * leave the older body with nothing to recover it, and the student's own
 * writing is the thing they trust most. So before an incoming note replaces a
 * local one with DIFFERENT text, the local text is kept as its own note, a
 * "conflicted copy" that points at the original.
 *
 * The copy's id is derived from the note it preserves (`<id>::conflict::<updatedAt>`),
 * so two devices that run the same merge produce the SAME copy instead of two
 * copies of the same paragraph. Nothing here decides which text is "right": the
 * newest body stays on the original, the other survives beside it, and the UI
 * marks it so the student can choose.
 */

/** The fields this merge needs. Structural, so it works on NoteRecord. */
export interface MergeableNote {
  id: string;
  title: string;
  body: string;
  updatedAt: number;
  createdAt?: number;
  deletedAt?: number;
  conflictOf?: string;
}

export interface NotesMergeResult<T extends MergeableNote> {
  /** The merged list: newest body per id, plus any conflicted copies. */
  merged: T[];
  /** The copies this merge created (already included in `merged`). */
  conflicts: T[];
}

function isLive(note: MergeableNote): boolean {
  return note.deletedAt == null;
}

/**
 * Merge `incoming` over `current`, keeping the losing text as a conflicted copy.
 *
 * A copy is only made when both sides hold a live note with the same id and
 * their bodies actually differ; an identical body is the same note arriving
 * twice, which is the normal case and must stay silent.
 */
export function mergeNotesWithConflicts<T extends MergeableNote>(
  current: T[],
  incoming: T[],
): NotesMergeResult<T> {
  const byId = new Map<string, T>();
  for (const note of current) {
    if (note && typeof note === "object" && typeof note.id === "string") byId.set(note.id, note);
  }
  const conflicts: T[] = [];

  for (const inc of incoming) {
    if (!inc || typeof inc !== "object" || typeof inc.id !== "string") continue;
    const existing = byId.get(inc.id);
    if (!existing) {
      byId.set(inc.id, inc);
      continue;
    }
    const incomingWins = (inc.updatedAt ?? 0) >= (existing.updatedAt ?? 0);
    if (!incomingWins) continue; // local copy is newer: it stays, nothing lost
    if (
      isLive(existing) &&
      isLive(inc) &&
      existing.body !== inc.body &&
      existing.body.trim().length > 0
    ) {
      const conflictId = `${existing.id}::conflict::${existing.updatedAt}`;
      if (!byId.has(conflictId)) {
        const copy = {
          ...existing,
          id: conflictId,
          conflictOf: existing.id,
          // Kept at its own timestamp so both devices derive the same record.
          updatedAt: existing.updatedAt,
        } as T;
        byId.set(conflictId, copy);
        conflicts.push(copy);
      }
    }
    byId.set(inc.id, inc);
  }

  return { merged: Array.from(byId.values()), conflicts };
}
