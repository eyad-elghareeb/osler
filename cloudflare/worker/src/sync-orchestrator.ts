// Sync orchestrator — maps LOGICAL sync kinds (what clients and the realtime
// hub speak) onto PHYSICAL progress_documents rows. Large kinds (qbank,
// sessions) are segmented across multiple rows ("qbank:1", "qbank:2", …) so a
// single kind can exceed D1's 2MB per-row limit; every other kind stays
// one-row-one-kind.
// The mapping is invisible to clients: they keep pushing and pulling whole
// logical kinds, and the realtime hub keeps poking per logical kind — a
// segmented push costs exactly one poke, never one per segment.
//
// Packing fills segments one by one and starts a new one once the current one
// approaches capacity (85% of MAX_DOCUMENT_BYTES of raw serialization), so a
// segment keeps 15% headroom for growth between re-packs. Records are packed
// in insertion order and every re-pack rebuilds the whole layout, so a record
// may move between segments — the caller rewrites all segment rows of the
// kind atomically in one D1 batch. Pure module: no I/O, no env — the /v1/sync
// endpoint owns the queries; unit tests live in __tests__/sync-orchestrator.test.ts.

import { MAX_DOCUMENT_BYTES } from "./sync-docs";

/** Kinds whose documents are segmented across multiple rows. Every per-user
 *  kind that grows with use lives here: an unsegmented kind whose merged
 *  document passes MAX_DOCUMENT_BYTES can never sync again — the write 400s
 *  mid-loop before ANY kind of the batch is stored, and because the merge only
 *  ever unions records, the document cannot shrink itself back under the cap.
 *  The student's new records then never reach the server until they delete
 *  enough to write tombstones, and the client quarantines the kind with a
 *  visible sync error in the meantime.
 *
 *  Annotations reach the ceiling sooner than they sound like they should: one
 *  stroke of 120 points is about 2,180 bytes as a record, a densely written
 *  page of 40 of them about 87,000, so 2,000,000 bytes is roughly 23 pages.
 *  That is one student's week, and the failure it caused was their whole sync
 *  stopping, not their marks going unsynced. Notes and flashcards have the
 *  same shape over a longer horizon (a few hundred long notes), which is why
 *  every kind is here now rather than only the four that bit first.
 *
 *  Add further kinds here and their rows follow the same packing rules. */
export const SEGMENTED_KINDS: ReadonlySet<string> = new Set([
  "qbank",
  "sessions",
  "tracker",
  "annotations",
  "notes",
  "flashcards",
  "articleHighlights",
  "bookmarks",
  "videos",
  "videoProgress",
  "achievements",
  "settings",
]);

/** Kinds that stay on their plain row while everything fits in one segment.
 *
 *  qbank, sessions and tracker were segmented before this existed, so their
 *  rows are already `base:1` and keep that shape: renaming them back would
 *  rewrite every user's rows for no gain. Every other kind was plain until it
 *  was added to SEGMENTED_KINDS, so a document that fits in one segment keeps
 *  exactly the row it has today and only grows a numbered sibling when the
 *  first one fills — no rewrite of every existing user's rows, and a light
 *  document is stored exactly as it was before segmentation. */
export const PLAIN_ROW_WHILE_SINGLE: ReadonlySet<string> = new Set([
  "annotations",
  "notes",
  "flashcards",
  "articleHighlights",
  "bookmarks",
  "videos",
  "videoProgress",
  "achievements",
  "settings",
]);

export const SEGMENT_SEPARATOR = ":";

/** "Approaching full" on a segment: at 85% occupancy the orchestrator starts
 *  filling the next segment, leaving 15% headroom so a segment does not
 *  immediately overflow after small edits. */
export const SEGMENT_SOFT_CAP_BYTES = Math.floor(MAX_DOCUMENT_BYTES * 0.85);

/** "qbank" + 2 → "qbank:2". */
export function segmentKind(base: string, index: number): string {
  return `${base}${SEGMENT_SEPARATOR}${index}`;
}

/** "qbank:2" → { base: "qbank", index: 2 }; plain kinds → null. */
export function splitSegmentKind(kind: string): { base: string; index: number } | null {
  const sep = kind.lastIndexOf(SEGMENT_SEPARATOR);
  if (sep <= 0) return null;
  const base = kind.slice(0, sep);
  const index = Number(kind.slice(sep + 1));
  return Number.isInteger(index) && index >= 1 ? { base, index } : null;
}

/** True when `kind` names one segment row of a segmented kind. */
export function isSegmentRow(kind: string): boolean {
  const split = splitSegmentKind(kind);
  return split !== null && SEGMENTED_KINDS.has(split.base);
}

/** The logical kind a physical row belongs to ("qbank:2" → "qbank";
 *  plain rows pass through). */
export function baseKindOfRow(kind: string): string {
  return splitSegmentKind(kind)?.base ?? kind;
}

/**
 * The WHERE fragment that selects every row of one logical kind.
 *
 * Every scan over `progress_documents` has to go through this. Segmentation
 * made `kind = 'x'` a LIE for every segmented kind: the rows are `x:1`, `x:2`,
 * …, so a scan written the obvious way matches nothing at all — and it does it
 * silently, which is the worst failure shape for a query (no error, no empty
 * page a person would notice, just a number that has been zero since the day
 * the kind was segmented). Two such scans shipped that way: the question-
 * quality backfill read `kind = 'sessions'` and the content-analytics rollup
 * read `kind = 'flashcards'`.
 *
 * Plain kinds stay one row, so their predicate is the equality. Retired kinds
 * are never segmented either, so they take the same branch — which is why the
 * lazy delete in the sync PUT can still name `highlights` exactly.
 *
 * Returns the fragment (already parenthesised, so it can be ANDed into a
 * larger WHERE) plus its bindings in order.
 */
export function kindRowPredicate(kind: string): { sql: string; binds: string[] } {
  return SEGMENTED_KINDS.has(kind)
    ? { sql: "(kind = ? OR kind LIKE ?)", binds: [kind, `${kind}${SEGMENT_SEPARATOR}%`] }
    : { sql: "kind = ?", binds: [kind] };
}

/** The same predicate as kindRowPredicate, evaluated on a row name already
 *  in hand: the plain row, or any `base:` sibling. The sibling test mirrors
 *  SQLite's LIKE, which is ASCII case-insensitive — `NOTES:3` is served by
 *  a notes read, so it is a notes row for cleanup purposes too, while the
 *  plain-row equality stays exact, as `kind = ?` is. Malformed suffixes
 *  (`notes:abc`, `notes:0`, `notes:`) match on purpose: the read serves
 *  them, so a re-pack that cannot name them can never delete them. */
export function isKindRowName(base: string, rowKind: string): boolean {
  return rowKind === base || rowKind.toLowerCase().startsWith(`${base.toLowerCase()}${SEGMENT_SEPARATOR}`);
}

/** Several kinds in one scan (the content-analytics rollup reads qbank and
 *  flashcards together). ORs the per-kind predicates and wraps the whole
 *  thing, so the caller can append `AND ...` without precedence surprises. */
export function kindRowsPredicate(kinds: readonly string[]): { sql: string; binds: string[] } {
  const parts = kinds.map((kind) => kindRowPredicate(kind));
  return { sql: `(${parts.map((part) => part.sql).join(" OR ")})`, binds: parts.flatMap((part) => part.binds) };
}

export interface KindSegment {
  kind: string;
  records: Record<string, unknown>;
  /** Raw JSON serialization of the segment's records. */
  json: string;
}

/** Pack a logical kind's merged records into sequential segment rows. Fills
 *  segment 1 until adding the next record would cross the soft cap, then
 *  moves on to segment 2, and so on — a lone oversized record forms its own
 *  segment and is rejected later by the caller's stored-size guard.
 *
 *  `existingRowKinds` names the rows the user currently has (any kinds —
 *  only this kind's are considered). Every existing row the read predicate
 *  would serve for this kind (see isKindRowName) that is not part of the
 *  new layout comes back in `deleteKinds`, by its actual name. Counting
 *  rows instead assumed the segments were contiguous from 1: a gapped
 *  `notes:3` zombie counted as one row, so the cleanup deleted the
 *  nonexistent `notes:1` and the zombie — still served by every read —
 *  resurrected its records after each re-pack, and a malformed sibling
 *  (`notes:abc`) was never counted at all. The pre-segmentation plain
 *  `<base>` row is covered by the same rule: it is deleted exactly when
 *  the new layout is numbered, and kept when it IS the layout. */
export function packKindSegments(
  base: string,
  records: Record<string, unknown>,
  existingRowKinds: readonly string[] = [],
): { segments: KindSegment[]; deleteKinds: string[] } {
  const encoder = new TextEncoder();
  const segments: KindSegment[] = [];
  let current: Record<string, unknown> = {};
  let currentBytes = 0;
  let index = 1;
  const flush = () => {
    if (currentBytes === 0) return;
    segments.push({ kind: segmentKind(base, index), records: current, json: JSON.stringify(current) });
    index += 1;
    current = {};
    currentBytes = 0;
  };
  for (const [key, value] of Object.entries(records)) {
    // Per-record serialization cost: the value's JSON plus the key and the
    // record's share of object punctuation. Summed across a kind this is one
    // full stringify — the same CPU the old single-row path paid.
    const bytes = encoder.encode(JSON.stringify(value)).length + encoder.encode(key).length + 8;
    if (currentBytes > 0 && currentBytes + bytes > SEGMENT_SOFT_CAP_BYTES) flush();
    current[key] = value;
    currentBytes += bytes;
  }
  flush();
  if (segments.length === 1 && PLAIN_ROW_WHILE_SINGLE.has(base)) {
    // One segment's worth of records is the plain document again: same row, no
    // numbered sibling, so a light page is stored exactly as it was before the
    // kind was segmented. Any numbered rows an earlier, denser document left
    // behind are deleted below, or they would serve a stale copy and be
    // counted twice against the user's quota.
    segments[0] = { ...segments[0], kind: base };
  }
  const keptKinds = new Set(segments.map((segment) => segment.kind));
  const deleteKinds = [...new Set(existingRowKinds)].filter(
    (rowKind) => isKindRowName(base, rowKind) && !keptKinds.has(rowKind),
  );
  return { segments, deleteKinds };
}

/**
 * Which freshly-packed segments are already stored byte-for-byte, so the
 * caller can skip their gzip + write.
 *
 * `storedJsonByKind` maps physical segment row → the row's CURRENT raw JSON
 * (gunzipped by the caller). Comparison is plain string equality on the
 * segment JSON: packing is prefix-stable — merge preserves stored key order
 * and appends new keys (see mergeBy in sync-docs.ts), and packKindSegments is
 * deterministic — so an appended record leaves every earlier segment
 * byte-identical, and those segments skip.
 *
 * Two properties make this safe rather than merely likely:
 *  - comparison is against STORED bytes, never a recomputed layout. A stored
 *    row from a legacy layout (or record moves across a boundary) simply
 *    compares unequal and is rewritten, exactly as today.
 *  - a missed skip only costs a write (today's behavior); a false skip is
 *    unrepresentable, because only equal strings are skipped.
 * Corrupt/unreadable stored rows are absent from the map, so they always
 * rewrite — the full-rewrite self-healing is preserved.
 */
export function unchangedSegmentKinds(
  newSegments: readonly KindSegment[],
  storedJsonByKind: ReadonlyMap<string, string>,
): Set<string> {
  const unchanged = new Set<string>();
  for (const seg of newSegments) {
    if (storedJsonByKind.get(seg.kind) === seg.json) unchanged.add(seg.kind);
  }
  return unchanged;
}

/**
 * Project the user's total stored raw bytes after a push.
 *
 * The quota panel must show what is actually on disk, so the arithmetic has
 * three parts:
 *
 *  - rows whose logical kind is NOT in the push body: counted at face value;
 *  - rows the same request DELETES (retired kinds): counted nowhere, because
 *    they will be gone;
 *  - rows whose kind IS in the push body: excluded from the baseline, because
 *    `changedKinds` supplies their new size — EXCEPT for a kind whose merge
 *    turned out to be a no-op. No write follows such a kind, and its stored
 *    bytes are still very much real, so its current size is added back.
 *
 * That last clause is the whole reason this is a function: a "Sync Now" pushes
 * every kind, and without it a push that changed nothing reported ~0 used
 * bytes — the client's storage bar emptied itself on a successful sync.
 */
export function projectUserStorageBytes(opts: {
  /** `kind`/`raw_bytes` of every row the user currently has. */
  rows: ReadonlyArray<{ kind?: string | null; raw_bytes?: number | null }>;
  /** Logical kinds present in the push body. */
  pushedKinds: ReadonlySet<string>;
  /** Physical kinds this request deletes outright. */
  retiredKinds: ReadonlySet<string>;
  /** The new size of each kind that actually got written. */
  changedKindBytes: ReadonlyMap<string, number>;
}): number {
  // A row belongs to a pushed kind by the same predicate the delete path
  // uses (isKindRowName), not by baseKindOfRow: a malformed zombie row
  // ("notes:abc", "NOTES:3") is deleted by the push that re-packs its kind,
  // so counting it in the baseline AND adding the kind's new bytes
  // double-counted it and could 413 a push that actually shrinks storage.
  const belongsToPushed = (physicalKind: string) => {
    for (const kind of opts.pushedKinds) if (isKindRowName(kind, physicalKind)) return true;
    return false;
  };

  let total = 0;
  for (const row of opts.rows) {
    const physicalKind = row?.kind ?? "";
    const base = baseKindOfRow(physicalKind);
    const bytes = Number(row?.raw_bytes) || 0;
    if (opts.retiredKinds.has(physicalKind) || opts.retiredKinds.has(base)) continue;
    if (belongsToPushed(physicalKind)) continue; // supplied by changedKindBytes, or by the no-op fallback below
    total += bytes;
  }

  for (const [kind, bytes] of opts.changedKindBytes) total += bytes;

  // A pushed kind with no write behind it keeps occupying its current rows.
  for (const kind of opts.pushedKinds) {
    if (opts.changedKindBytes.has(kind)) continue;
    for (const row of opts.rows) {
      if (isKindRowName(kind, row?.kind ?? "")) total += Number(row?.raw_bytes) || 0;
    }
  }

  return total;
}
