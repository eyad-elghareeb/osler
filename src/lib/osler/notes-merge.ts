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
  kind?: "text" | "drawing";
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

/* ── Record normalization (the storage boundary) ─────────────────────
 *
 * Note and folder records arrive from IndexedDB, cloud sync, and backup
 * imports — none of which guarantee the shape the UI casts them to. One
 * malformed record (a `tags` object from a buggy client, a folder `name`
 * that is not a string) used to crash the whole Notes screen on every
 * visit, retry included, because the bad record was still there. Every
 * record is therefore coerced here, at each entry point: good text
 * survives verbatim, bad fields read as empty/unfiled/epoch, a record
 * without a usable id is dropped, and a non-numeric tombstone never
 * deletes a live note. Unknown extra fields ride through untouched so a
 * newer client's fields survive an older client's merge. */

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asEpoch(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asOptionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Coerce one untrusted value into a note record, or null if it has no id. */
export function normalizeNoteRecord<T extends MergeableNote>(raw: unknown): T | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0) return null;
  // Already clean: return the record itself so merge callers comparing by
  // identity do not rewrite every note on every sync.
  if (
    typeof r.title === "string" && typeof r.body === "string" &&
    Array.isArray(r.tags) && r.tags.every((t) => typeof t === "string") &&
    asEpoch(r.createdAt) === r.createdAt && asEpoch(r.updatedAt) === r.updatedAt &&
    (r.deletedAt === undefined || (typeof r.deletedAt === "number" && r.deletedAt > 0)) &&
    (r.folderId === undefined || r.folderId === null || typeof r.folderId === "string") &&
    [r.packUid, r.packTitle, r.engine, r.itemId, r.conflictOf].every((v) => v === undefined || typeof v === "string") &&
    (r.kind === undefined || r.kind === "text" || r.kind === "drawing") &&
    (r.questionIdx === undefined || (typeof r.questionIdx === "number" && Number.isFinite(r.questionIdx)))
  ) return raw as T;
  const deletedAt = asEpoch(r.deletedAt);
  return {
    ...r,
    id: r.id,
    // Unknown kinds read as text notes; a drawing marker survives an
    // older client's merge/title edit because unknown fields ride
    // through the spread above.
    kind: r.kind === "drawing" ? "drawing" : r.kind === "text" ? "text" : undefined,
    title: asText(r.title),
    body: asText(r.body),
    tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === "string") : [],
    packUid: asOptionalText(r.packUid),
    packTitle: asOptionalText(r.packTitle),
    questionIdx: typeof r.questionIdx === "number" && Number.isFinite(r.questionIdx) ? r.questionIdx : undefined,
    engine: asOptionalText(r.engine),
    itemId: asOptionalText(r.itemId),
    folderId: typeof r.folderId === "string" && r.folderId.length > 0 ? r.folderId : null,
    createdAt: asEpoch(r.createdAt),
    updatedAt: asEpoch(r.updatedAt),
    deletedAt: deletedAt > 0 ? deletedAt : undefined,
    conflictOf: asOptionalText(r.conflictOf),
  } as unknown as T;
}

/** The fields a note folder needs. Structural, so it works on NoteFolderRecord. */
export interface MergeableNoteFolder {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

/** Coerce one untrusted value into a folder record, or null if it has no id. */
export function normalizeNoteFolderRecord<T extends MergeableNoteFolder>(raw: unknown): T | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0) return null;
  if (
    typeof r.name === "string" &&
    (r.parentId === null || typeof r.parentId === "string") &&
    asEpoch(r.createdAt) === r.createdAt && asEpoch(r.updatedAt) === r.updatedAt &&
    (r.deletedAt === undefined || (typeof r.deletedAt === "number" && r.deletedAt > 0))
  ) return raw as T;
  const deletedAt = asEpoch(r.deletedAt);
  return {
    ...r,
    id: r.id,
    name: asText(r.name),
    parentId: typeof r.parentId === "string" && r.parentId.length > 0 ? r.parentId : null,
    createdAt: asEpoch(r.createdAt),
    updatedAt: asEpoch(r.updatedAt),
    deletedAt: deletedAt > 0 ? deletedAt : undefined,
  } as unknown as T;
}

/** Key-order-insensitive equality for two note records. A sync pull hands
 *  back fresh objects for notes this device already holds verbatim; without
 *  this check the equal-timestamp tie-break replaced every one of them, so
 *  the storage layer saw every note as changed and rewrote the whole notes
 *  store on every pull (measured round 10: 2,000 identical notes in, 2,000
 *  identity changes out). Records are JSON-shaped, so a sorted stringify is
 *  exact; undefined fields read as absent, as they do after a JSON trip. */
function sameRecord(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameRecord(v, b[i]));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keysA = Object.keys(ra).filter((k) => ra[k] !== undefined);
  const keysB = Object.keys(rb).filter((k) => rb[k] !== undefined);
  return (
    keysA.length === keysB.length &&
    keysA.every((k) => Object.prototype.hasOwnProperty.call(rb, k) && sameRecord(ra[k], rb[k]))
  );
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
    const normalized = normalizeNoteRecord<T>(note);
    if (normalized) byId.set(normalized.id, normalized);
  }
  const conflicts: T[] = [];

  for (const rawInc of incoming) {
    const inc = normalizeNoteRecord<T>(rawInc);
    if (!inc) continue;
    const existing = byId.get(inc.id);
    if (!existing) {
      byId.set(inc.id, inc);
      continue;
    }
    const incomingWins = (inc.updatedAt ?? 0) >= (existing.updatedAt ?? 0);
    if (!incomingWins) continue; // local copy is newer: it stays, nothing lost
    // The same note arriving again (the normal pull): keep the local
    // object so identity-based change detection downstream stays silent.
    // An equal timestamp with ANY field different still goes to the
    // incoming copy — that is the worker's tie-break, and rejecting it
    // would re-push the stale local note over the remote edit.
    if (
      (inc.updatedAt ?? 0) === (existing.updatedAt ?? 0) &&
      // Stringify first: the normal pull round-trips this device's own
      // key order, and it measured ~7x faster than the deep walk.
      (JSON.stringify(existing) === JSON.stringify(inc) || sameRecord(existing, inc))
    ) continue;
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

/**
 * Did the stored note move underneath the editor?
 *
 * `baseline` is the last version this editor loaded or saved itself. It is
 * the only honest comparison point: the store stamps a fresh `updatedAt` on
 * every save, so after the editor's own autosave the stored copy is newer
 * than the version it loaded, and while the student keeps typing its text
 * differs from what is on screen too. Comparing storage against the open
 * (still-being-typed) note therefore flags the student's own typing as
 * "changed on another device" (measured in a real browser, QC flows r2:
 * a fresh note grew the conflict banner mid-sentence, and autosave then
 * stopped, so the rest of the sentence never reached storage).
 *
 * It is an external change only when storage now holds something NEWER than
 * the baseline whose text actually differs from the baseline - a newer
 * timestamp with the baseline's text is the editor's own save coming back,
 * or a metadata-only touch. Without a baseline, the open note is the
 * baseline (the version the editor loaded).
 */
export function isExternalNoteChange(
  open: MergeableNote | null | undefined,
  stored: MergeableNote | null | undefined,
  baseline?: MergeableNote | null | undefined,
): boolean {
  if (!open || !stored) return false;
  if (open.id !== stored.id) return false;
  if (stored.deletedAt != null) return false;
  const base = baseline && baseline.id === open.id ? baseline : open;
  if ((stored.updatedAt ?? 0) <= (base.updatedAt ?? 0)) return false;
  return stored.body !== base.body || stored.title !== base.title;
}
