/**
 * IndexedDB plumbing shared by the storage layer and the feature modules that
 * live in their own files (article bookmarks, video watch state, ...).
 *
 * Extracted verbatim from storage.ts (behaviour unchanged): connection
 * management with the Safari/WebKit recovery paths, the generic `{ key, value }`
 * record helpers, the in-memory cache that makes reads synchronous, and the
 * change-event dispatcher. A feature module can now persist a record and notify
 * the UI without importing storage.ts. That matters because storage.ts
 * re-exports those feature modules: a feature module importing storage.ts for
 * the plumbing would close an import cycle.
 */

export const DB_NAME = "osler-db-v1";
const DB_VERSION = 12;

/** Delta-sync hash baselines (see sync-baseline.ts). Deliberately NOT a
 *  synced kind and NOT part of the memory cache: hydration skips it, local
 *  snapshots/backups skip it, and only the sync engine reads it, fresh
 *  from IndexedDB. An older client opening this database at v11 keeps
 *  working — the store is simply inert to it. */
export const SYNC_BASELINE_STORE = "syncBaseline";

let dbInstance: IDBDatabase | null = null;
let dbReady: Promise<IDBDatabase> | null = null;

/** Adopt a freshly opened connection: cache it and cooperate with upgrades
 *  from other tabs (e.g. a newer bundle bumping DB_VERSION) by closing ours
 *  so their upgrade isn't blocked. Our next openDB() re-opens at the new
 *  version. Without this, upgrades stall whenever an older tab is open. */
function hookConnection(db: IDBDatabase): IDBDatabase {
  dbInstance = db;
  db.onversionchange = () => {
    if (dbInstance === db) dbInstance = null;
    dbReady = null;
    try { db.close(); } catch { /* already closed */ }
  };
  // `close` fires when the browser drops the connection abnormally. WebKit
  // does this after the tab/PWA is backgrounded or the device sleeps
  // ("Connection to Indexed Database server lost"). Without forgetting the
  // dead handle every later transaction() threw InvalidStateError until a
  // full reload.
  db.onclose = () => {
    if (dbInstance === db) dbInstance = null;
    dbReady = null;
  };
  return db;
}

/** Drop the cached connection so the next openDB() opens a fresh one. */
export function resetIdbConnection(): void {
  const stale = dbInstance;
  dbInstance = null;
  dbReady = null;
  try { stale?.close(); } catch { /* already closed */ }
}

/** Retry an idempotent IDB operation once on a dead connection. Safari
 *  surfaces a dropped connection as InvalidStateError (closing) or
 *  UnknownError (server lost); both are cured by reopening. */
export async function idbRetry<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (e) {
    const name = (e as { name?: string } | null)?.name;
    if (name !== "InvalidStateError" && name !== "UnknownError") throw e;
    resetIdbConnection();
    return op();
  }
}

export function openDB(): Promise<IDBDatabase> {
  if (dbInstance) return Promise.resolve(dbInstance);
  if (dbReady) return dbReady;

  dbReady = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof window === "undefined") {
      reject(new Error("IndexedDB not available in SSR"));
      return;
    }
    const fail = (e: unknown): void => {
      // Don't cache failures — a transient IDB error must not poison the
      // tab forever; the next caller retries with a fresh open.
      dbReady = null;
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("progress")) {
        db.createObjectStore("progress", { keyPath: "key" });
      }
      // v3/v4 one-off keyPath fixes (sessions "id" → "key",
      // articleHighlights "articleId" → "key") ran long ago — every client on
      // v7+ already carries the fixed stores, so these are create-if-missing
      // now. Deleting + recreating here would wipe the stores on EVERY
      // version bump (v8 did exactly that before this guard).
      if (!db.objectStoreNames.contains("sessions")) {
        db.createObjectStore("sessions", { keyPath: "key" });
      }
      // v4: fix articleHighlights store keyPath from "articleId" to "key"
      // (generic helpers store { key, value }; a missing keyPath key throws DataError).
      if (!db.objectStoreNames.contains("articleHighlights")) {
        db.createObjectStore("articleHighlights", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("stickyNotes")) {
        db.createObjectStore("stickyNotes", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("flashcardReviews")) {
        db.createObjectStore("flashcardReviews", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "key" });
      }
      // v5: achievements store — persisted unlock records, synced like progress.
      if (!db.objectStoreNames.contains("achievements")) {
        db.createObjectStore("achievements", { keyPath: "key" });
      }
      // v2: notes store — markdown notes with optional pack/question context.
      if (!db.objectStoreNames.contains("notes")) {
        const notesStore = db.createObjectStore("notes", { keyPath: "id" });
        notesStore.createIndex("byUpdatedAt", "updatedAt");
        notesStore.createIndex("byPack", "packUid");
      }
      // v7: per-video watched state — two-phase LWW entries keyed by videoId,
      // synced like bookmarks (records: Record<videoId, { a, d? }>).
      if (!db.objectStoreNames.contains("videoWatch")) {
        db.createObjectStore("videoWatch", { keyPath: "key" });
      }
      // v8: per-video resume positions — `{ key: videoId, value: { t, d?,
      // updatedAt, deletedAt? } }`. Synced as the `videoProgress` kind
      // (per-video newest-`updatedAt`-wins; clears leave tombstones so a
      // finish on one device clears the position everywhere).
      if (!db.objectStoreNames.contains("videoProgress")) {
        db.createObjectStore("videoProgress", { keyPath: "key" });
      }
      // v9: note folders — user-created nested folders organizing notes.
      // Deliberately LOCAL-ONLY: the worker's SYNC_KINDS mirror lives in
      // cloudflare/worker/src/sync-docs.ts, so a new cloud kind needs a
      // worker change in the same repo. Notes themselves still sync
      // (folderId rides inside each note record); file/P2P backups carry
      // folders via `osler_note_folders` in importData/buildExportPayload.
      if (!db.objectStoreNames.contains("noteFolders")) {
        db.createObjectStore("noteFolders", { keyPath: "id" });
      }
      // v10: study tracker — boards + items as individual records (`{ key, value }`
      // with key = `bd-…`/`it-…`) so the tracker sync kind can push dirty records
      // only. Same generic shape as the progress store; hydration covers it.
      if (!db.objectStoreNames.contains("trackerRecords")) {
        db.createObjectStore("trackerRecords", { keyPath: "key" });
      }
      // v11: reading annotations — one record per annotation, `{ key, value }`
      // with key = annotation id. Synced as the `annotations` kind: newest
      // `updatedAt` wins per record and deletes leave tombstones, so a stroke
      // erased on the iPad stays erased on the laptop.
      if (!db.objectStoreNames.contains("annotations")) {
        db.createObjectStore("annotations", { keyPath: "key" });
      }
      // v12: delta-sync hash baselines — one `{ key, value }` row per
      // (account, instance, heavy kind). Local-only bookkeeping for the
      // sync engine; never synced, backed up, or hydrated into memory.
      if (!db.objectStoreNames.contains(SYNC_BASELINE_STORE)) {
        db.createObjectStore(SYNC_BASELINE_STORE, { keyPath: "key" });
      }
      // v6: retire session-bound stores — written drafts and qbank highlights
      // live inside the session record (active + saved), never per-pack stores.
      if (db.objectStoreNames.contains("highlights")) db.deleteObjectStore("highlights");
      if (db.objectStoreNames.contains("writtenDrafts")) db.deleteObjectStore("writtenDrafts");
    };

    req.onsuccess = () => {
      resolve(hookConnection(req.result));
    };

    // Another tab holds the DB open — our upgrade waits until it closes.
    // Previously a silent stall; our own tabs now close via onversionchange.
    req.onblocked = () => {
      console.warn("IndexedDB upgrade blocked by another open tab; waiting…");
    };

    req.onerror = () => {
      const err = req.error;
      // Stale-tab skew: another tab already upgraded past our DB_VERSION
      // (e.g. a v6 bundle open while disk is at v7 after a deploy — the
      // exact VersionError rows in the analytics errors panel). Re-open
      // WITHOUT a version so no upgrade is attempted and this tab recovers
      // read access instead of dying.
      if (err?.name === "VersionError") {
        try {
          const retry = indexedDB.open(DB_NAME);
          retry.onsuccess = () => resolve(hookConnection(retry.result));
          retry.onerror = () => fail(retry.error);
          retry.onblocked = () => {
            console.warn("IndexedDB open blocked by another tab; waiting…");
          };
          return;
        } catch (e) {
          fail(e);
          return;
        }
      }
      fail(err);
    };
  });

  return dbReady;
}

export function idbGet<T>(storeName: string, key: string): Promise<T | null> { return idbRetry(() => idbGetOnce<T>(storeName, key)); }

async function idbGetOnce<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const store = tx.objectStore(storeName);
    const req = store.get(key);
    req.onsuccess = () => {
      resolve(req.result?.value ?? null);
    };
    req.onerror = () => reject(req.error);
  });
}

export function idbGetAll<T>(storeName: string): Promise<T[]> { return idbRetry(() => idbGetAllOnce<T>(storeName)); }

async function idbGetAllOnce<T>(storeName: string): Promise<T[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const store = tx.objectStore(storeName);
    const req = store.getAll();
    req.onsuccess = () => {
      resolve(req.result ?? []);
    };
    req.onerror = () => reject(req.error);
  });
}

export function idbPut(storeName: string, key: string, value: unknown): Promise<void> { return idbRetry(() => idbPutOnce(storeName, key, value)); }

async function idbPutOnce(storeName: string, key: string, value: unknown): Promise<void> {
  const db = await openDB();
  return trackWrite(new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    store.put({ key, value });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    // QuotaExceededError (strict on iOS) aborts the transaction WITHOUT a
    // request error event — without this the promise never settled and the
    // write silently hung forever.
    tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
  }));
}

export function idbDelete(storeName: string, key: string): Promise<void> { return idbRetry(() => idbDeleteOnce(storeName, key)); }

async function idbDeleteOnce(storeName: string, key: string): Promise<void> {
  const db = await openDB();
  return trackWrite(new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    store.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    // QuotaExceededError (strict on iOS) aborts the transaction WITHOUT a
    // request error event — without this the promise never settled and the
    // write silently hung forever.
    tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
  }));
}


/** Imported sync keys (P2P / file) are untrusted. "__proto__" etc. as
 *  data keys would set object prototypes when records are merged into plain
 *  objects later — never let them into IndexedDB. */
export function isSafeImportKey(key: string): boolean {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

export function idbPutBatch(storeName: string, entries: Array<{ key: string; value: unknown }>): Promise<void> { return idbRetry(() => idbPutBatchOnce(storeName, entries)); }

async function idbPutBatchOnce(storeName: string, entries: Array<{ key: string; value: unknown }>): Promise<void> {
  const db = await openDB();
  return trackWrite(new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    for (const entry of entries) {
      store.put(entry);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    // QuotaExceededError (strict on iOS) aborts the transaction WITHOUT a
    // request error event — without this the promise never settled and the
    // write silently hung forever.
    tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
  }));
}

/* ── In-memory cache for synchronous reads (hydration from IDB) ─────── */

export const memoryCache = new Map<string, unknown>();

let cacheHydrated = false;

/**
 * Pending IDB write promises. Tracked so we can flush them on page unload,
 * guaranteeing the last in-flight write is durable before the tab closes.
 */
export const pendingWrites = new Set<Promise<void>>();

function trackWrite(p: Promise<void>): Promise<void> {
  pendingWrites.add(p);
  p.finally(() => pendingWrites.delete(p)).catch(() => {});
  return p;
}

/** True when the last hydration attempt could not read IndexedDB at all. The
 *  caches are then empty because nothing was read, not because nothing is
 *  stored - the difference every screen that shows "nothing here yet" needs. */
let cacheHydrationFailed = false;

export function isCacheHydrationFailed(): boolean {
  return cacheHydrationFailed;
}

export async function hydrateCache(): Promise<void> {
  if (cacheHydrated) return;
  try {
    const db = await openDB();
    // The baseline store is sync-engine bookkeeping read fresh from IDB;
    // hydrating it would pin record hashes in memory for every reader and
    // invite a stale copy to plan a delta. It never enters the cache.
    const storeNames = Array.from(db.objectStoreNames).filter(
      (name) => name !== SYNC_BASELINE_STORE,
    );
    const tx = db.transaction(storeNames, "readonly");
    // Issue every store's getAll() in the SAME transaction, then await once.
    // The previous version awaited inside the loop, so a profile with a dozen
    // stores paid a dozen serial IDB round trips before first paint, and every
    // store's data still landed in memoryCache either way.
    await Promise.all(
      storeNames.map(
        (name) =>
          new Promise<void>((resolve, reject) => {
            const req = tx.objectStore(name).getAll();
            req.onsuccess = () => {
              for (const item of req.result ?? []) {
                if (item.key && item.value !== undefined) {
                  memoryCache.set(`${name}:${item.key}`, item.value);
                }
              }
              resolve();
            };
            req.onerror = () => reject(req.error);
          }),
      ),
    );
    cacheHydrated = true;
  } catch (e) {
    console.warn("Failed to hydrate IndexedDB cache:", e);
    cacheHydrationFailed = true;
  } finally {
    // Notes have their own cache; mark hydration done regardless of IDB success
    // so synchronous readers can re-render with whatever we have.
    dispatchChange("osler-hydrated");
  }
}

// Start hydrating immediately
if (typeof window !== "undefined") {
  hydrateCache().catch(() => {});
}

export function getCached<T>(storeName: string, key: string): T | null {
  return (memoryCache.get(`${storeName}:${key}`) as T) ?? null;
}

export function setCached(storeName: string, key: string, value: unknown): void {
  memoryCache.set(`${storeName}:${key}`, value);
}

export function deleteCached(storeName: string, key: string): void {
  memoryCache.delete(`${storeName}:${key}`);
}

export function clearCached(storeName: string): void {
  // Delete all keys that start with storeName:
  for (const k of memoryCache.keys()) {
    if (k.startsWith(`${storeName}:`)) memoryCache.delete(k);
  }
}

/* ── Event dispatching (same as before for reactivity) ─────────────── */

export function dispatchChange(event: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(event));
}

/** Whether the in-memory cache has been hydrated from IndexedDB. */
export function isCacheHydrated(): boolean {
  return cacheHydrated;
}

/** Drop every cached row and mark the cache unhydrated — used after a full
 *  local wipe so a re-opening session starts clean. */
export function resetMemoryCache(): void {
  memoryCache.clear();
  cacheHydrated = false;
}
