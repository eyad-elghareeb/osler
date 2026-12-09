/**
 * Note-folder tree helpers.
 *
 * Extracted from `storage.ts` so the cycle guard can be tested directly: it is
 * the one walk in the notes tree that can loop forever, and a loop is invisible
 * to a same-session manual test (the app simply freezes).
 */

/** The shape the guard needs: a folder id and its parent, nothing else. */
export interface FolderLink {
  id: string;
  parentId?: string | null;
}

/**
 * True when `ancestorId` is an ancestor of (or equal to) `id` — guards the
 * folder tree against move cycles.
 *
 * `seen` is what makes this safe against data the guard itself never wrote. The
 * move path rejects a cycle at the moment it is requested, so one cannot be
 * created through the app; but two devices can move X under Y and Y under X
 * while both are offline, and the sync merge then keeps both records. Walking
 * that tree with no memory would spin forever and freeze the tab, so a node
 * seen twice ends the walk: an unreachable ancestor is reported as "not an
 * ancestor", which is the only answer that cannot make the corruption worse.
 */
export function folderContains(folders: FolderLink[], id: string, ancestorId: string): boolean {
  const seen = new Set<string>();
  let cur: string | null = id;
  while (cur) {
    if (cur === ancestorId) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    cur = folders.find((f) => f.id === cur)?.parentId ?? null;
  }
  return false;
}
