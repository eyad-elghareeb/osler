/**
 * Annotation storage — IndexedDB, local to this device in the draft.
 *
 * The record shape and every decision about where an annotation belongs live
 * in `annotations.ts`. This file only persists them, in the same generic
 * `{ key, value }` shape the rest of the app's stores use, so the existing
 * cache, backup and hydration plumbing can pick them up unchanged.
 *
 * Synced as the `annotations` kind. The worker's SYNC_KINDS list is the other
 * half of that contract (`cloudflare/worker/src/sync-docs.ts`): the two must
 * change together, or a client that pushes a kind the worker does not accept
 * loses the write. Merging is newest-`updatedAt`-wins per record with
 * tombstones, so a delete on one device outranks the copy on the other.
 */

import {
  idbDelete,
  idbGetAll,
  idbPut,
  dispatchChange,
} from "./idb-cache";
import {
  ANNOTATION_SCHEMA,
  canonicalSourcePath,
  migrateSourceIdentity,
  splitPageInkRecord,
  type Annotation,
  type AnnotationAnchor,
  type AnnotationKind,
  type AnnotationSource,
  liveAnnotations,
  mergeAnnotations,
} from "./annotations";

const STORE = "annotations";

/** A stroke's own id, minted once and then carried in its record id. */
function mintStrokeId(): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
      : Math.random().toString(36).slice(2, 12);
  return `s${random}`;
}

/** Fired after any write, so an open reader or the Notes page re-reads. */
export const ANNOTATIONS_CHANGED = "osler-annotations-changed";

let cache: Annotation[] | null = null;
/** The load in flight, so two callers arriving together share one pass. Two
 *  passes at once each read the same rows and each migrate them, which is how
 *  a page record ended up split twice and the duplicate pair tombstoned in the
 *  same breath. */
let loading: Promise<Annotation[]> | null = null;

function load(): Promise<Annotation[]> {
  if (cache) return Promise.resolve(cache);
  if (!loading) loading = readAll().finally(() => { loading = null; });
  return loading;
}

async function readAll(): Promise<Annotation[]> {
  if (cache) return cache;
  const rows = await idbGetAll<{ key: string; value: Annotation }>(STORE);
  const stored = (rows ?? [])
    .map((row) => row?.value)
    .filter((value): value is Annotation => Boolean(value) && typeof value === "object");
  // Records written before sources had a stable identity carry the URL the
  // reader happened to load. Move them onto the file's own path once, here,
  // so every read after this one is looking at one name per document.
  const moved = new Map<string, Annotation>();
  for (const item of stored) {
    const next = migrateSourceIdentity(item);
    if (next) moved.set(item.id, next);
  }
  if (moved.size) {
    for (const [oldId, next] of moved) {
      await idbPut(STORE, next.id, next);
      if (next.id !== oldId) await idbDelete(STORE, oldId);
    }
    console.info(`annotations: moved ${moved.size} record(s) onto their file's path`);
  }
  const withIdentity = stored.map((item) => moved.get(item.id) ?? item);
  // Ink used to be one record per page. Split those into one record per stroke
  // once, so the sync merges strokes instead of whole pages from here on. The
  // page record stays behind as a tombstone: a second device that has not seen
  // this split must not resurrect the page it was.
  const extra: Annotation[] = [];
  const replaced = new Map<string, Annotation>();
  for (const item of withIdentity) {
    if (item.deletedAt) continue;
    const parts = splitPageInkRecord(item, mintStrokeId);
    if (!parts) continue;
    const now = Date.now();
    extra.push(...parts);
    replaced.set(item.id, { ...item, note: "", updatedAt: now, deletedAt: now });
  }
  if (extra.length) {
    for (const item of extra) await idbPut(STORE, item.id, item);
    for (const [oldId, tombstone] of replaced) await idbPut(STORE, oldId, tombstone);
    console.info(`annotations: split ${replaced.size} page record(s) into ${extra.length} stroke record(s)`);
  }
  const migrated = withIdentity.map((item) => replaced.get(item.id) ?? item).concat(extra);
  const deduped = await collapseDuplicateStrokes(migrated);
  cache = deduped;
  return cache;
}

/** One stroke's identity for the purpose of spotting copies of it: the same
 *  source, the same page, the same colour, the same creation time and the same
 *  points. A split copies the record it came from, so its copies share every
 *  one of those; two strokes a student drew separately do not share the
 *  creation time, however alike they look. */
function strokeFingerprint(item: Annotation): string | null {
  if (item.kind !== "ink" || item.anchor.kind !== "ink" || item.deletedAt) return null;
  const strokes = item.anchor.strokes ?? [];
  if (strokes.length !== 1) return null;
  const stroke = strokes[0];
  const points = stroke?.points ?? [];
  let sum = 0;
  for (const value of points) sum += value;
  return [
    canonicalSourcePath(item.source.path) || item.source.path,
    item.anchor.page,
    item.color ?? "",
    item.createdAt ?? 0,
    points.length,
    sum.toFixed(3),
  ].join("|");
}

/**
 * The old split minted a new id every time a document was opened, so a device
 * that has been used since holds the same stroke under several ids, and sync
 * has carried them to every other device. Stopping the split does not clean
 * that up: this collapses each set of copies to the earliest one and leaves a
 * tombstone for the rest, so the deletion travels the same way the copies did.
 */
async function collapseDuplicateStrokes(items: Annotation[]): Promise<Annotation[]> {
  const byFingerprint = new Map<string, Annotation[]>();
  for (const item of items) {
    const key = strokeFingerprint(item);
    if (!key) continue;
    const group = byFingerprint.get(key);
    if (group) group.push(item);
    else byFingerprint.set(key, [item]);
  }
  const dropped = new Map<string, Annotation>();
  const now = Date.now();
  for (const group of byFingerprint.values()) {
    if (group.length < 2) continue;
    // Earliest wins; the id breaks a tie so the same copy survives on every
    // device that runs this.
    const [keep, ...rest] = group.slice().sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id));
    for (const item of rest) {
      if (item.id === keep.id) continue;
      dropped.set(item.id, { ...item, note: "", updatedAt: now, deletedAt: now });
    }
  }
  if (!dropped.size) return items;
  for (const tombstone of dropped.values()) await idbPut(STORE, tombstone.id, tombstone);
  console.info(`annotations: collapsed ${dropped.size} duplicate stroke record(s)`);
  return items.map((item) => dropped.get(item.id) ?? item);
}

function notify(): void {
  dispatchChange(ANNOTATIONS_CHANGED);
}

export interface NewAnnotation {
  id: string;
  kind: AnnotationKind;
  source: AnnotationSource;
  anchor: AnnotationAnchor;
  color?: string;
  note?: string;
}

export const annotationsStore = {
  async list(): Promise<Annotation[]> {
    const all = await load();
    return liveAnnotations(all).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  },

  async listForSource(path: string): Promise<Annotation[]> {
    // Compared by identity, not by the string a caller happens to hold: a
    // stored record may still name its source by a URL.
    const wanted = canonicalSourcePath(path);
    return (await annotationsStore.list()).filter(
      (item) => canonicalSourcePath(item.source.path) === wanted,
    );
  },

  async get(id: string): Promise<Annotation | null> {
    const all = await load();
    return all.find((item) => item.id === id) ?? null;
  },

  /** Create or replace. An existing record keeps its `createdAt` and its note
   *  when the caller does not pass one, so re-mirroring a highlight can never
   *  wipe words the student wrote. */
  async save(input: NewAnnotation): Promise<Annotation> {
    const all = await load();
    // Write the identity, never the URL a page was served from.
    const path = canonicalSourcePath(input.source.path) || input.source.path;
    const rawPath = input.source.path;
    const id =
      rawPath && input.id.startsWith(`${rawPath}#`) ? `${path}${input.id.slice(rawPath.length)}` : input.id;
    const existing = all.find((item) => item.id === id);
    const now = Date.now();
    const next: Annotation = {
      schema: ANNOTATION_SCHEMA,
      id,
      kind: input.kind,
      source: { ...input.source, path },
      anchor: input.anchor,
      color: input.color,
      note: input.note ?? existing?.note,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await idbPut(STORE, next.id, next);
    if (cache) {
      const index = cache.findIndex((item) => item.id === next.id);
      if (index >= 0) cache[index] = next;
      else cache.push(next);
    } else {
      cache = [next];
    }
    notify();
    return next;
  },

  async updateNote(id: string, note: string): Promise<Annotation | null> {
    const existing = await annotationsStore.get(id);
    if (!existing) return null;
    return annotationsStore.save({
      id: existing.id,
      kind: existing.kind,
      source: existing.source,
      anchor: existing.anchor,
      color: existing.color,
      note,
    });
  },

  /** Tombstone, not a delete: the same rule the notes store uses, so a future
   *  sync cannot bring a removed annotation back from another device. */
  async remove(id: string): Promise<void> {
    const all = await load();
    const existing = all.find((item) => item.id === id);
    if (!existing || existing.deletedAt) return;
    const now = Date.now();
    const tombstone: Annotation = {
      ...existing,
      note: "",
      updatedAt: now,
      deletedAt: now,
    };
    await idbPut(STORE, tombstone.id, tombstone);
    if (cache) {
      const index = cache.findIndex((item) => item.id === id);
      if (index >= 0) cache[index] = tombstone;
      else cache.push(tombstone);
    }
    notify();
  },

  /** Union merge, for a restore or a future sync pull. */
  async importAll(items: Annotation[]): Promise<Annotation[]> {
    const current = await load();
    const merged = mergeAnnotations(current, items);
    for (const item of merged) {
      const before = current.find((existing) => existing.id === item.id);
      if (before && (before.updatedAt ?? 0) >= (item.updatedAt ?? 0)) continue;
      await idbPut(STORE, item.id, item);
    }
    cache = merged;
    notify();
    return liveAnnotations(merged);
  },

  /**
   * Every record, tombstones included, keyed by id: the shape the sync
   * protocol stores per kind. Reads the cache the app already loaded, so a
   * push never waits on IndexedDB.
   */
  exportRecords(): Record<string, Annotation> {
    const out: Record<string, Annotation> = {};
    for (const item of cache ?? []) out[item.id] = item;
    return out;
  },

  /** Make sure the cache is warm before an export. */
  async ready(): Promise<void> {
    await load();
  },

  /**
   * Merge a snapshot from another device: newest `updatedAt` wins per record,
   * tombstones included, so a delete on the iPad is not resurrected by the
   * laptop that never saw it. Returns true when anything changed locally.
   */
  async mergeRecords(records: Record<string, Annotation>): Promise<boolean> {
    const current = await load();
    const byId = new Map(current.map((item) => [item.id, item]));
    const writes: Annotation[] = [];
    for (const [id, incoming] of Object.entries(records)) {
      if (!incoming || typeof incoming !== "object") continue;
      if (!incoming.id) continue;
      const local = byId.get(id);
      if (local && (local.updatedAt ?? 0) >= (incoming.updatedAt ?? 0)) continue;
      byId.set(id, incoming);
      writes.push(incoming);
    }
    if (!writes.length) return false;
    for (const item of writes) await idbPut(STORE, item.id, item);
    cache = Array.from(byId.values());
    notify();
    return true;
  },

  /** Every record, tombstones included: the backup file, in one call. */
  async backup(): Promise<Annotation[]> {
    await load();
    return (cache ?? []).slice();
  },

  /** Test seam: forget the in-memory copy so the next read hits IndexedDB. */
  resetCacheForTests(): void {
    cache = null;
  },
};
