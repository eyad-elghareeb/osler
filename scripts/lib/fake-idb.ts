/**
 * The smallest IndexedDB that lets one test drive a real wipe.
 *
 * Not an emulation of the API: just the surface `idb-cache.ts` and the folder
 * helpers actually use — open with an upgrade, stores with a keyPath, get /
 * getAll / put / delete / clear, transactions that complete, and
 * deleteDatabase. Everything is in memory and asynchronous the way the real
 * thing is (callbacks on a later microtask), because the code under test
 * depends on that ordering.
 */

type Row = Record<string, unknown>;

const databases = new Map<string, Map<string, Map<string, Row>>>();

/** Keyed failures, so a test can model a cold start where one read fails while
 *  everything else works (the memory-cache hydration reads every store). */
const failReads = new Map<string, { remaining: number; name: string }>();

export function failReadsFor(key: string, times: number, name = "UnknownError"): void {
  failReads.set(key, { remaining: times, name });
}

const later = (fn: () => void): void => queueMicrotask(fn);

class FakeRequest<T = unknown> {
  result: T | undefined;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
}

class FakeStore {
  indexNames = { contains: () => false };
  constructor(private data: Map<string, Row>, private keyPath: string) {}
  createIndex() {
    return { name: "index" };
  }
  put(record: Row) {
    this.data.set(String(record[this.keyPath]), structuredClone(record));
  }
  get(key: string) {
    const req = new FakeRequest<Row | undefined>();
    const failure = failReads.get(String(key));
    later(() => {
      if (failure && failure.remaining > 0) {
        failure.remaining--;
        const err = new Error(`read of ${key} failed`);
        err.name = failure.name;
        req.error = err;
        req.onerror?.();
        return;
      }
      req.result = this.data.get(String(key));
      req.onsuccess?.();
    });
    return req;
  }
  getAll() {
    const req = new FakeRequest<Row[]>();
    later(() => {
      req.result = [...this.data.values()];
      req.onsuccess?.();
    });
    return req;
  }
  delete(key: string) {
    this.data.delete(String(key));
  }
  clear() {
    this.data.clear();
  }
}

class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  constructor(private stores: Map<string, Map<string, Row>>) {
    later(() => this.oncomplete?.());
  }
  objectStore(name: string) {
    const data = this.stores.get(name);
    if (!data) throw new Error(`no such object store: ${name}`);
    return new FakeStore(data, name === "notes" || name === "noteFolders" ? "id" : "key");
  }
}

class FakeDB {
  stores: Map<string, Map<string, Row>>;
  onversionchange: (() => void) | null = null;
  constructor(public name: string) {
    this.stores = databases.get(name) ?? new Map();
    databases.set(name, this.stores);
  }
  get objectStoreNames() {
    // A real DOMStringList is iterated (hydrateCache walks it) as well as
    // queried, so it has to be a genuine iterable with `contains` on it.
    const names = [...this.stores.keys()];
    const list = names as unknown as string[] & { contains: (n: string) => boolean; item: (i: number) => string | null };
    list.contains = (n: string) => names.includes(n);
    list.item = (i: number) => names[i] ?? null;
    return list;
  }
  createObjectStore(name: string) {
    const data = new Map<string, Row>();
    this.stores.set(name, data);
    return new FakeStore(data, "key");
  }
  transaction(names: string | string[]) {
    return new FakeTransaction(this.stores);
  }
  close() {}
}

const STORES = [
  "progress", "sessions", "articleHighlights", "stickyNotes", "flashcardReviews",
  "settings", "achievements", "notes", "videoWatch", "videoProgress", "noteFolders",
  "trackerRecords", "annotations",
];

export function installFakeIdb(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  g.indexedDB = {
    open(name: string) {
      const req = new FakeRequest<FakeDB>();
      const db = new FakeDB(name);
      req.result = db;
      later(() => {
        const missing = STORES.filter((s) => !db.stores.has(s));
        if (missing.length) {
          req.onupgradeneeded?.();
          for (const s of missing) if (!db.stores.has(s)) db.createObjectStore(s);
        }
        req.onsuccess?.();
      });
      return req;
    },
    deleteDatabase(name: string) {
      const req = new FakeRequest();
      databases.delete(name);
      later(() => req.onsuccess?.());
      return req;
    },
  };
  g.IDBKeyRange = { only: (v: unknown) => ({ only: v }) };
  if (!g.window) {
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    g.window = {
      addEventListener: (t: string, cb: (e: unknown) => void) => {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t)!.add(cb);
      },
      removeEventListener: (t: string, cb: (e: unknown) => void) => listeners.get(t)?.delete(cb),
      dispatchEvent: (e: { type: string }) => {
        listeners.get(e.type)?.forEach((cb) => cb(e));
        return true;
      },
    };
  }
  if (!g.document) {
    g.document = {
      addEventListener: () => {},
      removeEventListener: () => {},
      visibilityState: "visible",
      hidden: false,
    };
  }
  if (!g.CustomEvent) {
    g.CustomEvent = class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    };
  }
  if (!g.localStorage) {
    const map = new Map<string, string>();
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
      key: (i: number) => [...map.keys()][i] ?? null,
      get length() {
        return map.size;
      },
    };
  }
}
