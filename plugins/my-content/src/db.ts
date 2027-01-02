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

import {
  localKeysWithPrefix, readLocal, removeLocal, writeLocal,
} from "@/lib/osler/local";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import {
  CAPS, MY_CONTENT_CHANGED_EVENT, cleanFolderName, findFolderByName, itemBytes,
  scrubbedSearchRecents,
  type MyFolder, type MyImageRef, type MyItem, type MyQuestionType, type MySubQuestion,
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

export function setMyContentEnabledFlag(
  enabled: boolean | null,
  expectedUserId?: string | null,
): void {
  const userId = currentCloudUserId();
  // A state learned for one account must never be written as the
  // next account's flag when the account switched mid-await: the
  // caller captures who it asked about and the write is dropped if
  // that is no longer who is signed in.
  if (expectedUserId !== undefined && expectedUserId !== userId) return;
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
    // A future stamp (clock skew, corrupted value) must not make the
    // flag immortal: age is only meaningful inside the window.
    const age = Date.now() - (parsed.at ?? 0);
    if (!parsed.at || age < -60_000 || age > ENABLED_FLAG_MAX_AGE_MS) return null;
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

/** Remove My Content rows from every account's global-search recent
 *  list on this device (see scrubbedSearchRecents in model.ts). The
 *  library is shared, so a delete/uninstall makes every account's
 *  recent row for it stale private text, not just the current one. */
function scrubSearchRecents(itemId?: string): void {
  for (const key of localKeysWithPrefix("osler-search-recent")) {
    const next = scrubbedSearchRecents(readLocal(key), itemId);
    if (next === null) continue;
    if (next === "[]") removeLocal(key);
    else writeLocal(key, next);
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
  const sane = (value: unknown) => (
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
  );
  const valid = meta
    && typeof meta.bytes === "number" && Number.isFinite(meta.bytes) && meta.bytes >= 0
    && typeof meta.generation === "number" && Number.isFinite(meta.generation)
    && meta.generation >= 0;
  if (valid) return meta;
  // Missing/corrupt accounting (interrupted write, older bundle, a
  // NaN that would silently disable every cap comparison): rebuild
  // bytes from the items actually stored, keeping a sane generation.
  // Every caller opens the items store in the same transaction.
  let bytes = 0;
  try {
    const items = await request(tx.objectStore("items").getAll()) as MyItem[];
    bytes = (Array.isArray(items) ? items : []).reduce(
      (sum, item) => sum + (item ? itemBytes(item) : 0), 0,
    );
  } catch { /* items store unavailable: fall back to zero */ }
  return { key: "usage", bytes, generation: sane(meta?.generation) };
}

export interface MyContentLibrary {
  items: MyItem[];
  folders: MyFolder[];
  usageBytes: number;
  generation: number;
}

const QTYPES = new Set<MyQuestionType>(["mcq", "multi", "written", "emq", "passage"]);

/** Rebuild one stored item field by field. One malformed record
 *  (interrupted write, older bundle, another tab's older code) must
 *  not crash the whole library, search, export or player on every
 *  open: unidentifiable rows drop, every other field defaults to a
 *  shape readers can iterate unconditionally. */
function normalizeItem(raw: MyItem): MyItem | null {
  if (!raw || typeof raw.id !== "string" || !raw.id
    || (raw.kind !== "question" && raw.kind !== "article")) return null;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const texts = (value: unknown) => (Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string") : []);
  const indices = (value: unknown) => (Array.isArray(value)
    ? value.filter((entry): entry is number => (
      typeof entry === "number" && Number.isInteger(entry) && entry >= 0)) : []);
  const images = (value: unknown): MyImageRef[] => (Array.isArray(value)
    ? value.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id) return [];
      return [{
        id: entry.id,
        alt: text(entry.alt),
        caption: text(entry.caption),
        mime: text(entry.mime) ?? "image/png",
        bytes: typeof entry.bytes === "number" && entry.bytes > 0 ? entry.bytes : 0,
      }];
    }) : []);
  const subs = Array.isArray(raw.subs)
    ? raw.subs.flatMap((sub, index): MySubQuestion[] => {
      if (!sub || typeof sub !== "object") return [];
      const correct = indices(sub.correct);
      return [{
        id: typeof sub.id === "string" && sub.id ? sub.id : `${raw.id}-sub-${index}`,
        stem: text(sub.stem) ?? "",
        // Positions matter (correct indices): non-strings become ""
        // rather than shifting every later option.
        options: Array.isArray(sub.options) ? sub.options.map((o) => text(o) ?? "") : [],
        correct,
        multiple: sub.multiple === true || correct.length > 1 ? true : undefined,
        explanation: text(sub.explanation) ?? "",
        images: images(sub.images),
      }];
    })
    : undefined;
  const ownImages = images(raw.images);
  const explanationImages = images(raw.explanationImages);
  return {
    ...raw,
    qtype: raw.kind === "question"
      ? (QTYPES.has(raw.qtype as MyQuestionType) ? raw.qtype : "mcq")
      : undefined,
    title: text(raw.title) ?? "",
    stem: text(raw.stem) ?? "",
    body: text(raw.body),
    passage: text(raw.passage),
    options: Array.isArray(raw.options) ? raw.options.map((o) => text(o) ?? "") : undefined,
    correct: Array.isArray(raw.correct) ? indices(raw.correct) : undefined,
    scoring: raw.scoring === "partial" ? "partial" : raw.scoring === "all-or-nothing" ? "all-or-nothing" : undefined,
    explanation: text(raw.explanation),
    modelAnswer: text(raw.modelAnswer),
    rubric: Array.isArray(raw.rubric)
      ? raw.rubric.flatMap((entry) => {
        if (!entry || typeof entry !== "object" || typeof entry.criterion !== "string") return [];
        return [{
          criterion: entry.criterion,
          points: typeof entry.points === "number" && entry.points > 0 ? entry.points : 1,
        }];
      })
      : undefined,
    maxScore: typeof raw.maxScore === "number" && raw.maxScore > 0 ? raw.maxScore : undefined,
    wordLimit: typeof raw.wordLimit === "number" && raw.wordLimit > 0 ? raw.wordLimit : undefined,
    children: Array.isArray(raw.children)
      ? raw.children.flatMap((child) => {
        if (!child || typeof child !== "object" || typeof child.question !== "string") return [];
        return [{
          label: text(child.label), question: child.question,
          modelAnswer: text(child.modelAnswer),
        }];
      })
      : undefined,
    emqTheme: text(raw.emqTheme),
    emqInstruction: text(raw.emqInstruction),
    subs,
    difficulty: typeof raw.difficulty === "number" && raw.difficulty >= 1 && raw.difficulty <= 5
      ? Math.round(raw.difficulty) : undefined,
    folderId: typeof raw.folderId === "string" && raw.folderId ? raw.folderId : null,
    tags: texts(raw.tags),
    // Articles have no explanation surface: merge stored explanation
    // images into the article images the reader actually shows.
    images: raw.kind === "article" ? [...ownImages, ...explanationImages] : ownImages,
    explanationImages: raw.kind === "article" ? [] : explanationImages,
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
  };
}

export async function listMyContent(): Promise<MyContentLibrary> {
  return transact(["items", "folders", "meta"], "readonly", async (tx) => {
    const [rawItems, rawFolders, meta] = await Promise.all([
      request(tx.objectStore("items").getAll()) as Promise<MyItem[]>,
      request(tx.objectStore("folders").getAll()) as Promise<MyFolder[]>,
      readMeta(tx),
    ]);
    const folders = (Array.isArray(rawFolders) ? rawFolders : []).flatMap((f) => {
      const name = f && typeof f.id === "string" && f.id ? cleanFolderName(f.name) : "";
      return name ? [{
        id: f.id, name,
        createdAt: typeof f.createdAt === "number" ? f.createdAt : 0,
        updatedAt: typeof f.updatedAt === "number" ? f.updatedAt : 0,
      }] : [];
    });
    const folderIds = new Set(folders.map((f) => f.id));
    const items = (Array.isArray(rawItems) ? rawItems : [])
      .flatMap((raw) => {
        const item = normalizeItem(raw);
        if (!item) return [];
        // An item filed under a folder that no longer exists (deleted
        // in another tab while its editor was open) is unfiled, not
        // invisible to every folder filter and chapter lookup.
        if (item.folderId && !folderIds.has(item.folderId)) item.folderId = null;
        return [item];
      });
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

/** Image ids referenced by items other than `exceptId`. Image ids are
 *  generated unique, but a duplicated/corrupted record can share one:
 *  deleting that blob with the first item would silently break the
 *  second item's image (and its export). */
async function referencedElsewhere(
  tx: IDBTransaction, exceptId: string,
): Promise<Set<string>> {
  const all = await request(tx.objectStore("items").getAll()) as MyItem[];
  const referenced = new Set<string>();
  for (const other of all) {
    if (!other || other.id === exceptId) continue;
    for (const id of imageIdsOf(other)) referenced.add(id);
  }
  return referenced;
}

/** Accounting correction when a supplied blob's real size differs
 *  from the ref's declared bytes: the cap must measure what is
 *  stored, not what a (possibly corrupted) ref claims. */
function blobSizeDelta(item: MyItem, blobs: Map<string, Blob>): number {
  const declared = new Map<string, number>();
  const collect = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const ref of list) {
      if (ref && typeof ref.id === "string" && !declared.has(ref.id)) {
        declared.set(ref.id, typeof ref.bytes === "number" && Number.isFinite(ref.bytes)
          ? ref.bytes : 0);
      }
    }
  };
  collect(item.images);
  collect(item.explanationImages);
  if (Array.isArray(item.subs)) for (const sub of item.subs) collect(sub?.images);
  let delta = 0;
  for (const [id, blob] of blobs) {
    if (declared.has(id)) delta += blob.size - (declared.get(id) ?? 0);
  }
  return delta;
}

/** Insert or replace one item with its image blobs, atomically. Image
 *  blobs not in `blobs` are kept as already stored; stored images the new
 *  item no longer references are deleted in the same transaction. */
export async function putMyItem(rawItem: MyItem, blobs: Map<string, Blob>): Promise<void> {
  // Articles have no explanation surface: merge explanation images
  // into the article images on write too, so a manual edit of an
  // imported article cannot strand them where no reader shows them.
  const item = rawItem.kind === "article" && rawItem.explanationImages?.length
    ? {
      ...rawItem,
      images: [...(rawItem.images ?? []), ...rawItem.explanationImages],
      explanationImages: [],
    }
    : rawItem;
  await transact(["items", "folders", "images", "meta"], "readwrite", async (tx) => {
    const items = tx.objectStore("items");
    const images = tx.objectStore("images");
    const previous = await request(items.get(item.id)) as MyItem | undefined;
    // A folder deleted in another tab while the editor was open must
    // not leave the saved item filed under a folder that is gone.
    if (item.folderId
      && !(await request(tx.objectStore("folders").get(item.folderId)))) {
      item.folderId = null;
    }
    if (!previous && await request(items.count()) >= CAPS.libraryItems) {
      throw new MyContentQuotaError(
        `My Content is limited to ${CAPS.libraryItems} items on this device`,
      );
    }
    const meta = await readMeta(tx);
    const nextBytes = meta.bytes - (previous ? itemBytes(previous) : 0)
      + itemBytes(item) + blobSizeDelta(item, blobs);
    if (nextBytes > CAPS.libraryBytes) {
      throw new MyContentQuotaError(
        `My Content is limited to ${Math.round(CAPS.libraryBytes / 1024 / 1024)} MB on this device`,
      );
    }
    const keep = new Set(imageIdsOf(item));
    const removed = (previous ? imageIdsOf(previous) : []).filter((id) => !keep.has(id));
    if (removed.length) {
      const elsewhere = await referencedElsewhere(tx, item.id);
      for (const oldId of removed) {
        if (!elsewhere.has(oldId)) images.delete(oldId);
      }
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
    const elsewhere = await referencedElsewhere(tx, id);
    for (const imageId of imageIdsOf(previous)) {
      if (!elsewhere.has(imageId)) tx.objectStore("images").delete(imageId);
    }
    items.delete(id);
    tx.objectStore("meta").put({
      ...meta,
      bytes: Math.max(0, meta.bytes - itemBytes(previous)),
      generation: meta.generation + 1,
    });
  });
  scrubSearchRecents(id);
  dispatchChanged();
}

export async function putMyFolder(folder: MyFolder): Promise<void> {
  const name = cleanFolderName(folder.name);
  if (!name) throw new Error("folder name is required");
  await transact(["folders", "items", "meta"], "readwrite", async (tx) => {
    const folders = tx.objectStore("folders");
    const previous = await request(folders.get(folder.id)) as MyFolder | undefined;
    // Folder identity is the name, case-insensitively, enforced inside
    // the transaction: a folder created in another tab after the page
    // last read the library must not gain a case-twin here. Creating
    // an existing name is a no-op (the reload shows the real folder);
    // renaming onto another folder's name is refused.
    const all = await request(folders.getAll()) as MyFolder[];
    const twin = all.find((f) => f && f.id !== folder.id
      && cleanFolderName(f.name).toLowerCase() === name.toLowerCase());
    if (twin) {
      if (previous) throw new Error("a folder with that name already exists");
      return;
    }
    if (!previous && all.length >= CAPS.libraryFolders) {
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

/**
 * Resolve a folder by name for the editor's inline "new folder"
 * option, creating it when absent. The twin check and the folder cap
 * run inside the transaction against the library as it is now, so a
 * same-name folder created in another tab is reused (never twinned)
 * and the caller always gets the real folder to file the item under —
 * putMyFolder alone cannot promise that, since creating an existing
 * name there is a silent no-op under the caller's invented id.
 */
export async function resolveOrCreateMyFolder(nameInput: string): Promise<MyFolder> {
  const name = cleanFolderName(nameInput);
  if (!name) throw new Error("folder name is required");
  const holder: { folder: MyFolder | null; created: boolean } = {
    folder: null, created: false,
  };
  await transact(["folders", "meta"], "readwrite", async (tx) => {
    const folders = tx.objectStore("folders");
    const all = await request(folders.getAll()) as MyFolder[];
    const existing = findFolderByName(Array.isArray(all) ? all : [], name);
    if (existing) {
      holder.folder = existing;
      return;
    }
    if ((Array.isArray(all) ? all.length : 0) >= CAPS.libraryFolders) {
      throw new MyContentQuotaError(
        `My Content is limited to ${CAPS.libraryFolders} folders on this device`,
      );
    }
    const now = Date.now();
    holder.folder = { id: newId("folder"), name, createdAt: now, updatedAt: now };
    holder.created = true;
    folders.put(holder.folder);
    const meta = await readMeta(tx);
    tx.objectStore("meta").put({ ...meta, generation: meta.generation + 1 });
  });
  if (holder.created) dispatchChanged();
  if (!holder.folder) throw new Error("folder could not be created");
  return holder.folder;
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
  // Only blobs an imported item actually references may land: an
  // unreferenced blob would be orphaned bytes no item accounts for
  // and no delete ever reclaims. A referenced image with no blob is
  // a broken import, refused whole rather than stored dangling.
  const referenced = new Set(uniqueItems.flatMap((item) => imageIdsOf(item)));
  for (const id of referenced) {
    if (!blobs.has(id)) throw new Error("import is missing an image blob");
  }
  await transact(["items", "folders", "images", "meta"], "readwrite", async (tx) => {
    // Resolve folders inside the transaction, against the library as
    // it is now — not as the page last read it. Folder identity is
    // the cleaned name, case-insensitively: a same-name folder
    // created in another tab since then is reused (items remapped to
    // it), never twinned; duplicate names inside the batch collapse
    // the same way. Only folders that will actually be created count
    // against the cap.
    const existingFolders = await request(tx.objectStore("folders").getAll()) as MyFolder[];
    const folderIdByName = new Map<string, string>();
    const knownFolderIds = new Set<string>();
    for (const folder of Array.isArray(existingFolders) ? existingFolders : []) {
      if (!folder || typeof folder.id !== "string" || !folder.id) continue;
      knownFolderIds.add(folder.id);
      const name = cleanFolderName(folder.name);
      if (name && !folderIdByName.has(name.toLowerCase())) {
        folderIdByName.set(name.toLowerCase(), folder.id);
      }
    }
    const folderRemap = new Map<string, string>();
    const foldersToCreate: MyFolder[] = [];
    for (const folder of cleanedFolders) {
      const existingId = folderIdByName.get(folder.name.toLowerCase());
      if (existingId) {
        folderRemap.set(folder.id, existingId);
        continue;
      }
      if (knownFolderIds.has(folder.id)) {
        // Id already taken by a differently-named folder: the imported
        // folder is that folder (rename), not a second one.
        folderRemap.set(folder.id, folder.id);
        folderIdByName.set(folder.name.toLowerCase(), folder.id);
        foldersToCreate.push(folder);
        continue;
      }
      folderIdByName.set(folder.name.toLowerCase(), folder.id);
      knownFolderIds.add(folder.id);
      foldersToCreate.push(folder);
    }
    const newFolderCount = foldersToCreate.filter(
      (folder) => !(Array.isArray(existingFolders) ? existingFolders : [])
        .some((f) => f?.id === folder.id),
    ).length;
    if ((Array.isArray(existingFolders) ? existingFolders.length : 0) + newFolderCount
      > CAPS.libraryFolders) {
      throw new MyContentQuotaError(
        `This import would pass the ${CAPS.libraryFolders}-folder My Content limit on this device`,
      );
    }
    // An item id that already exists is refused, never silently
    // overwritten: import ids are freshly generated, so a collision
    // means a race or corruption, and replacing would lose the
    // stored item (and orphan its images) without a word.
    const existingItemKeys = await request(
      tx.objectStore("items").getAllKeys(),
    ) as IDBValidKey[];
    const existingItemIds = new Set(existingItemKeys.map(String));
    if (uniqueItems.some((item) => existingItemIds.has(item.id))) {
      throw new Error("import contains an item id that already exists");
    }
    if (existingItemIds.size + uniqueItems.length > CAPS.libraryItems) {
      throw new MyContentQuotaError(
        `This import would pass the ${CAPS.libraryItems}-item My Content limit on this device`,
      );
    }
    const finalItems = uniqueItems.map((item) => {
      const folderId = item.folderId
        ? folderRemap.get(item.folderId)
          ?? (knownFolderIds.has(item.folderId) ? item.folderId : null)
        : null;
      return folderId === item.folderId ? item : { ...item, folderId };
    });
    const meta = await readMeta(tx);
    const added = finalItems.reduce(
      (sum, item) => sum + itemBytes(item) + blobSizeDelta(item, blobs), 0,
    );
    if (meta.bytes + added > CAPS.libraryBytes) {
      throw new MyContentQuotaError(
        `This import would pass the ${Math.round(CAPS.libraryBytes / 1024 / 1024)} MB My Content limit on this device`,
      );
    }
    for (const folder of foldersToCreate) tx.objectStore("folders").put(folder);
    for (const item of finalItems) tx.objectStore("items").put(item);
    for (const [id, blob] of blobs) {
      if (referenced.has(id)) {
        tx.objectStore("images").put({ id, blob, mime: blob.type, bytes: blob.size });
      }
    }
    tx.objectStore("meta").put({
      ...meta, bytes: Math.max(0, meta.bytes + added), generation: meta.generation + 1,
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
      const record = await request(store.get(id)) as { blob: unknown } | undefined;
      // A corrupted record whose blob is not a Blob must read as
      // missing, not crash FileReader/createObjectURL downstream.
      if (record?.blob instanceof Blob) out.set(id, record.blob);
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
  scrubSearchRecents();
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
