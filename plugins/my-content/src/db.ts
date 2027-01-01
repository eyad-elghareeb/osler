/**
 * My Content storage — a dedicated IndexedDB database on this device.
 *
 * Deliberately NOT the main Osler database (its hydration loads every
 * store into memory; image blobs must never ride that) and NOT
 * plugin.data (server-side, per account, 64 KiB per value / 1 MiB total).
 * Content here is local-only and shared on the device across accounts —
 * the student's explicit choice, disclosed at consent. It never syncs;
 * JSON export is the backup. Uninstalling deletes this database.
 * Sharing the library does not share the consent: the offline enabled
 * flag below is bound to the account that enabled it (and expires),
 * so the next account on this device — or a kill-switched plugin —
 * cannot reach the library through a stale device flag.
 *
 * Connection/transaction handling follows src/lib/osler/idb-cache.ts:
 * writes settle on transaction completion (not request success, which a
 * quota abort can still follow), aborts reject, versionchange/close drop
 * the cached handle, and a VersionError from a stale tab reopens without
 * a version instead of dying.
 */

import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import {
  CAPS, MY_CONTENT_CHANGED_EVENT, cleanFolderName, itemBytes,
  type MyFolder, type MyItem,
} from "./model";

export const MY_CONTENT_DB = "osler-my-content";
const DB_VERSION = 1;
const ENABLED_FLAG_KEY = "osler-my-content-enabled-v1";

export class MyContentQuotaError extends Error {
  readonly code = "my_content_quota";
  constructor(message = "My Content storage limit reached") {
    super(message);
    this.name = "MyContentQuotaError";
  }
}

export function newId(prefix: string): string {
  const uuid = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${uuid}`;
}

/** Last known install state, so search rows vanish after
 *  disable/uninstall even when the plugins state cannot be fetched
 *  (offline). The server state wins whenever it is known. Bound to
 *  the signed-in account and expiring after 14 days — the same
 *  contract as the calculator/Upsilon install snapshots — because a
 *  bare device flag let the NEXT account on a shared device (never
 *  installed, or kill-switched) open the previous student's library
 *  offline. A legacy unbound "1"/"0" proves no owner and reads as
 *  unknown; the flag is rewritten on the next known server state. */
const ENABLED_FLAG_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function setMyContentEnabledFlag(enabled: boolean | null): void {
  const userId = currentCloudUserId();
  if (enabled === null || !userId) {
    removeLocal(ENABLED_FLAG_KEY);
    return;
  }
  writeLocal(ENABLED_FLAG_KEY, JSON.stringify({ userId, enabled, at: Date.now() }));
}

export function myContentEnabledFlag(): boolean | null {
  try {
    const userId = currentCloudUserId();
    if (!userId) return null;
    const raw = readLocal(ENABLED_FLAG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      userId?: string; enabled?: boolean; at?: number;
    };
    if (parsed.userId !== userId || typeof parsed.enabled !== "boolean") return null;
    if (!parsed.at || Date.now() - parsed.at > ENABLED_FLAG_MAX_AGE_MS) return null;
    return parsed.enabled;
  } catch {
    return null;
  }
}

function dispatchChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(MY_CONTENT_CHANGED_EVENT));
  }
}

let dbInstance: IDBDatabase | null = null;
let dbReady: Promise<IDBDatabase> | null = null;

function hookConnection(db: IDBDatabase): IDBDatabase {
  dbInstance = db;
  db.onversionchange = () => {
    if (dbInstance === db) dbInstance = null;
    dbReady = null;
    try { db.close(); } catch { /* already closed */ }
  };
  db.onclose = () => {
    if (dbInstance === db) dbInstance = null;
    dbReady = null;
  };
  return db;
}

function openDb(): Promise<IDBDatabase> {
  if (dbInstance) return Promise.resolve(dbInstance);
  if (dbReady) return dbReady;
  dbReady = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof window === "undefined" || !("indexedDB" in window)) {
      dbReady = null;
      reject(new Error("IndexedDB is not available"));
      return;
    }
    const fail = (error: unknown) => {
      dbReady = null;
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const req = indexedDB.open(MY_CONTENT_DB, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("items")) db.createObjectStore("items", { keyPath: "id" });
      if (!db.objectStoreNames.contains("folders")) db.createObjectStore("folders", { keyPath: "id" });
      if (!db.objectStoreNames.contains("images")) db.createObjectStore("images", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(hookConnection(req.result));
    // An upgrade blocked by another tab must surface, not hang forever.
    req.onblocked = () => fail(new Error("My Content database is blocked by another tab"));
    req.onerror = () => {
      if (req.error?.name === "VersionError") {
        // A newer bundle upgraded the database; reopen versionless.
        try {
          const retry = indexedDB.open(MY_CONTENT_DB);
          retry.onsuccess = () => resolve(hookConnection(retry.result));
          retry.onerror = () => fail(retry.error);
          retry.onblocked = () => fail(new Error("My Content database is blocked by another tab"));
          return;
        } catch (error) {
          fail(error);
          return;
        }
      }
      fail(req.error);
    };
  });
  return dbReady;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Run one transaction and settle on its completion. `run` may only await
 * IndexedDB requests (awaiting anything else lets the transaction
 * auto-commit underneath it).
 */
async function transact<T>(
  stores: string[],
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result: T;
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      const name = (error as { name?: string } | null)?.name;
      reject(name === "QuotaExceededError"
        ? new MyContentQuotaError("This device refused the write: storage quota exceeded")
        : error instanceof Error ? error : new Error(String(error)));
    };
    tx.oncomplete = () => {
      if (!settled) { settled = true; resolve(result); }
    };
    tx.onerror = () => fail(tx.error);
    // Quota aborts arrive without a request error; without this the
    // promise would never settle and the write would hang silently.
    tx.onabort = () => fail(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
    run(tx).then(
      (value) => { result = value; },
      (error) => {
        try { tx.abort(); } catch { /* already finished */ }
        fail(error);
      },
    );
  });
}

interface MetaRecord { key: string; bytes: number; generation: number }

async function readMeta(tx: IDBTransaction): Promise<MetaRecord> {
  const meta = await request(tx.objectStore("meta").get("usage")) as MetaRecord | undefined;
  return meta ?? { key: "usage", bytes: 0, generation: 0 };
}

export interface MyContentLibrary {
  items: MyItem[];
  folders: MyFolder[];
  usageBytes: number;
  generation: number;
}

export async function listMyContent(): Promise<MyContentLibrary> {
  return transact(["items", "folders", "meta"], "readonly", async (tx) => {
    const [rawItems, rawFolders, meta] = await Promise.all([
      request(tx.objectStore("items").getAll()) as Promise<MyItem[]>,
      request(tx.objectStore("folders").getAll()) as Promise<MyFolder[]>,
      readMeta(tx),
    ]);
    // One malformed record (interrupted write, older bundle) must not
    // crash the whole library on every open: drop unidentifiable rows
    // and default the array fields readers iterate unconditionally.
    const items = rawItems
      .filter((i) => i && typeof i.id === "string"
        && (i.kind === "question" || i.kind === "article"))
      .map((i) => ({
        ...i,
        title: typeof i.title === "string" ? i.title : "",
        stem: typeof i.stem === "string" ? i.stem : "",
        tags: Array.isArray(i.tags) ? i.tags.filter((t) => typeof t === "string") : [],
        images: Array.isArray(i.images) ? i.images : [],
        explanationImages: Array.isArray(i.explanationImages) ? i.explanationImages : [],
        subs: Array.isArray(i.subs)
          ? i.subs.map((s) => ({ ...s, images: Array.isArray(s?.images) ? s.images : [] }))
          : i.subs,
        folderId: typeof i.folderId === "string" ? i.folderId : null,
        updatedAt: typeof i.updatedAt === "number" ? i.updatedAt : 0,
      }));
    const folders = rawFolders.filter(
      (f) => f && typeof f.id === "string" && typeof f.name === "string" && f.name,
    );
    items.sort((a, b) => b.updatedAt - a.updatedAt);
    folders.sort((a, b) => a.name.localeCompare(b.name));
    return { items, folders, usageBytes: meta.bytes, generation: meta.generation };
  });
}

export interface MyContentStats { questions: number; articles: number; folders: number; bytes: number }

export async function myContentStats(): Promise<MyContentStats> {
  const { items, folders, usageBytes } = await listMyContent();
  return {
    questions: items.filter((i) => i.kind === "question").length,
    articles: items.filter((i) => i.kind === "article").length,
    folders: folders.length,
    bytes: usageBytes,
  };
}

function imageIdsOf(item: MyItem): string[] {
  // Defensive: `previous` comes straight from the store, and a malformed
  // record must still be deletable/replaceable, not crash the write.
  const ids = (list: unknown) => (Array.isArray(list)
    ? list.flatMap((i) => (i && typeof i.id === "string" ? [i.id] : []))
    : []);
  return [
    ...ids(item.images),
    ...ids(item.explanationImages),
    ...(Array.isArray(item.subs) ? item.subs.flatMap((s) => ids(s?.images)) : []),
  ];
}

/** Insert or replace one item with its image blobs, atomically. Image
 *  blobs not in `blobs` are kept as already stored; stored images the new
 *  item no longer references are deleted in the same transaction. */
export async function putMyItem(item: MyItem, blobs: Map<string, Blob>): Promise<void> {
  await transact(["items", "images", "meta"], "readwrite", async (tx) => {
    const items = tx.objectStore("items");
    const images = tx.objectStore("images");
    const previous = await request(items.get(item.id)) as MyItem | undefined;
    if (!previous && await request(items.count()) >= CAPS.libraryItems) {
      throw new MyContentQuotaError(
        `My Content is limited to ${CAPS.libraryItems} items on this device`,
      );
    }
    const meta = await readMeta(tx);
    const nextBytes = meta.bytes - (previous ? itemBytes(previous) : 0) + itemBytes(item);
    if (nextBytes > CAPS.libraryBytes) {
      throw new MyContentQuotaError(
        `My Content is limited to ${Math.round(CAPS.libraryBytes / 1024 / 1024)} MB on this device`,
      );
    }
    const keep = new Set(imageIdsOf(item));
    for (const oldId of previous ? imageIdsOf(previous) : []) {
      if (!keep.has(oldId)) images.delete(oldId);
    }
    for (const [id, blob] of blobs) {
      if (keep.has(id)) images.put({ id, blob, mime: blob.type, bytes: blob.size });
    }
    items.put(item);
    tx.objectStore("meta").put({ ...meta, bytes: Math.max(0, nextBytes), generation: meta.generation + 1 });
  });
  dispatchChanged();
}

export async function deleteMyItem(id: string): Promise<void> {
  await transact(["items", "images", "meta"], "readwrite", async (tx) => {
    const items = tx.objectStore("items");
    const previous = await request(items.get(id)) as MyItem | undefined;
    if (!previous) return;
    const meta = await readMeta(tx);
    for (const imageId of imageIdsOf(previous)) tx.objectStore("images").delete(imageId);
    items.delete(id);
    tx.objectStore("meta").put({
      ...meta,
      bytes: Math.max(0, meta.bytes - itemBytes(previous)),
      generation: meta.generation + 1,
    });
  });
  dispatchChanged();
}

export async function putMyFolder(folder: MyFolder): Promise<void> {
  const name = cleanFolderName(folder.name);
  if (!name) throw new Error("folder name is required");
  await transact(["folders", "meta"], "readwrite", async (tx) => {
    const folders = tx.objectStore("folders");
    const previous = await request(folders.get(folder.id)) as MyFolder | undefined;
    if (!previous && await request(folders.count()) >= CAPS.libraryFolders) {
      throw new MyContentQuotaError(
        `My Content is limited to ${CAPS.libraryFolders} folders on this device`,
      );
    }
    const meta = await readMeta(tx);
    folders.put({ ...folder, name });
    tx.objectStore("meta").put({ ...meta, generation: meta.generation + 1 });
  });
  dispatchChanged();
}

/** Delete a folder; its items become unfiled in the same transaction. */
export async function deleteMyFolder(id: string): Promise<void> {
  await transact(["folders", "items", "meta"], "readwrite", async (tx) => {
    const meta = await readMeta(tx);
    const items = await request(tx.objectStore("items").getAll()) as MyItem[];
    for (const item of items) {
      if (item.folderId === id) tx.objectStore("items").put({ ...item, folderId: null });
    }
    tx.objectStore("folders").delete(id);
    tx.objectStore("meta").put({ ...meta, generation: meta.generation + 1 });
  });
  dispatchChanged();
}

/**
 * Atomic import: every folder, item and image blob lands in one
 * transaction, or none does. Byte accounting is checked against the
 * library soft cap inside the same transaction, so a concurrent tab
 * cannot race two imports past the cap.
 */
export async function importMyContent(
  folders: MyFolder[],
  items: MyItem[],
  blobs: Map<string, Blob>,
): Promise<void> {
  // Duplicate ids in one batch would overwrite each other in the store
  // while byte accounting counted both; last write wins, counted once.
  const uniqueItems = [...new Map(items.map((i) => [i.id, i])).values()];
  const cleanedFolders = [...new Map(folders.map((f) => [f.id, f])).values()]
    .map((folder) => ({ ...folder, name: cleanFolderName(folder.name) }));
  if (cleanedFolders.some((folder) => !folder.name)) {
    throw new Error("every folder needs a name");
  }
  await transact(["items", "folders", "images", "meta"], "readwrite", async (tx) => {
    // Library-wide count caps, checked in the same transaction as the
    // byte cap so concurrent tabs cannot race past either.
    const [itemCount, folderCount] = await Promise.all([
      request(tx.objectStore("items").count()),
      request(tx.objectStore("folders").count()),
    ]);
    if (itemCount + uniqueItems.length > CAPS.libraryItems) {
      throw new MyContentQuotaError(
        `This import would pass the ${CAPS.libraryItems}-item My Content limit on this device`,
      );
    }
    if (folderCount + cleanedFolders.length > CAPS.libraryFolders) {
      throw new MyContentQuotaError(
        `This import would pass the ${CAPS.libraryFolders}-folder My Content limit on this device`,
      );
    }
    const meta = await readMeta(tx);
    const added = uniqueItems.reduce((sum, item) => sum + itemBytes(item), 0);
    if (meta.bytes + added > CAPS.libraryBytes) {
      throw new MyContentQuotaError(
        `This import would pass the ${Math.round(CAPS.libraryBytes / 1024 / 1024)} MB My Content limit on this device`,
      );
    }
    for (const folder of cleanedFolders) tx.objectStore("folders").put(folder);
    for (const item of uniqueItems) tx.objectStore("items").put(item);
    for (const [id, blob] of blobs) {
      tx.objectStore("images").put({ id, blob, mime: blob.type, bytes: blob.size });
    }
    tx.objectStore("meta").put({
      ...meta, bytes: meta.bytes + added, generation: meta.generation + 1,
    });
  });
  dispatchChanged();
}

export async function myImageBlobs(ids: string[]): Promise<Map<string, Blob>> {
  const out = new Map<string, Blob>();
  if (ids.length === 0) return out;
  await transact(["images"], "readonly", async (tx) => {
    const store = tx.objectStore("images");
    await Promise.all(ids.map(async (id) => {
      const record = await request(store.get(id)) as { blob: Blob } | undefined;
      if (record?.blob) out.set(id, record.blob);
    }));
  });
  return out;
}

/**
 * Delete the whole database (uninstall / reset-all-local-data).
 * Returns false when another tab blocks the deletion, so the caller can
 * say so honestly instead of claiming the data is gone.
 */
export function purgeMyContent(): Promise<boolean> {
  const stale = dbInstance;
  dbInstance = null;
  dbReady = null;
  try { stale?.close(); } catch { /* already closed */ }
  setMyContentEnabledFlag(false);
  return new Promise((resolve) => {
    if (typeof window === "undefined" || !("indexedDB" in window)) {
      resolve(true);
      return;
    }
    const req = indexedDB.deleteDatabase(MY_CONTENT_DB);
    req.onsuccess = () => { dispatchChanged(); resolve(true); };
    req.onerror = () => resolve(false);
    req.onblocked = () => resolve(false);
  });
}
