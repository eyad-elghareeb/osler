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
  type Annotation,
  type AnnotationAnchor,
  type AnnotationKind,
  type AnnotationSource,
  liveAnnotations,
  mergeAnnotations,
} from "./annotations";

const STORE = "annotations";

/** Fired after any write, so an open reader or the Notes page re-reads. */
export const ANNOTATIONS_CHANGED = "osler-annotations-changed";

let cache: Annotation[] | null = null;

async function load(): Promise<Annotation[]> {
  if (cache) return cache;
  const rows = await idbGetAll<{ key: string; value: Annotation }>(STORE);
  cache = (rows ?? [])
    .map((row) => row?.value)
    .filter((value): value is Annotation => Boolean(value) && typeof value === "object");
  return cache;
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
    return (await annotationsStore.list()).filter((item) => item.source.path === path);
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
    const existing = all.find((item) => item.id === input.id);
    const now = Date.now();
    const next: Annotation = {
      schema: ANNOTATION_SCHEMA,
      id: input.id,
      kind: input.kind,
      source: input.source,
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

  /** Test seam: forget the in-memory copy so the next read hits IndexedDB. */
  resetCacheForTests(): void {
    cache = null;
  },
};
