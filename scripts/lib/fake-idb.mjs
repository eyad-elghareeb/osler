/**
 * Minimal in-memory IndexedDB + localStorage stand-in for node tests.
 *
 * Only the surface `src/lib/osler/storage.ts` actually uses is implemented:
 * open/upgrade/delete, object store enumeration, transactions with
 * getAll/get/put/delete/clear, and request/tx event callbacks.
 *
 * Rows are stored and returned BY REFERENCE, deliberately harsher than real
 * IndexedDB (which structured-clones on write and read). That makes a shallow
 * capture visible: if production code hands back a live object, mutating the
 * live object after the capture changes the backup too.
 */
const tick = (fn) => queueMicrotask(fn);

function makeRequest() {
  return { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
}

function makeStoreHandle(store) {
  return {
    createIndex() {},
    getAll() {
      const req = makeRequest();
      tick(() => {
        req.result = Array.from(store.rows.values());
        req.onsuccess?.();
      });
      return req;
    },
    get(key) {
      const req = makeRequest();
      tick(() => {
        // Real IndexedDB returns the stored row itself; wrapping it in
        // another { key, value } made idbGet hand back the wrapper.
        req.result = store.rows.has(key) ? store.rows.get(key) : undefined;
        req.onsuccess?.();
      });
      return req;
    },
    put(row) {
      const req = makeRequest();
      tick(() => {
        const key = row?.[store.keyPath];
        store.rows.set(key, row);
        req.onsuccess?.();
      });
      return req;
    },
    delete(key) {
      const req = makeRequest();
      tick(() => {
        store.rows.delete(key);
        req.onsuccess?.();
      });
      return req;
    },
    clear() {
      const req = makeRequest();
      tick(() => {
        store.rows.clear();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function makeDb(record) {
  const db = {
    name: record.name,
    version: record.version,
    onversionchange: null,
    onclose: null,
    close() {},
    get objectStoreNames() {
      const names = Array.from(record.stores.keys());
      return {
        length: names.length,
        contains: (n) => record.stores.has(n),
        [Symbol.iterator]: () => names[Symbol.iterator](),
      };
    },
    createObjectStore(name, { keyPath } = {}) {
      if (record.stores.has(name)) throw new Error(`store ${name} already exists`);
      const store = { keyPath, rows: new Map() };
      record.stores.set(name, store);
      return makeStoreHandle(store);
    },
    deleteObjectStore(name) {
      record.stores.delete(name);
    },
    transaction(names, _mode) {
      const list = Array.isArray(names) ? names : [names];
      for (const n of list) {
        if (!record.stores.has(n)) throw new Error(`NotFoundError: no store ${n}`);
      }
      const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
      let pending = 0;
      let completeScheduled = false;
      const maybeComplete = () => {
        if (completeScheduled || pending > 0) return;
        completeScheduled = true;
        tick(() => tx.oncomplete?.());
      };
      tx.objectStore = (name) => {
        const store = record.stores.get(name);
        if (!store) throw new Error(`NotFoundError: no store ${name}`);
        const handle = makeStoreHandle(store);
        const wrapped = {};
        for (const [k, fn] of Object.entries(handle)) {
          wrapped[k] = (...args) => {
            pending++;
            const req = fn(...args);
            const origSuccess = req.onsuccess;
            req.onsuccess = () => {
              pending--;
              origSuccess?.();
              maybeComplete();
            };
            return req;
          };
        }
        return wrapped;
      };
      tick(() => {
        pending++;
        tick(() => {
          pending--;
          maybeComplete();
        });
      });
      return tx;
    },
  };
  return db;
}

export function installFakeIndexedDb() {
  const records = new Map();

  const indexedDB = {
    open(name, version) {
      const req = makeRequest();
      tick(() => {
        let record = records.get(name);
        const isNew = !record;
        if (!record) {
          record = { name, version: version ?? 1, stores: new Map() };
          records.set(name, record);
        }
        const db = makeDb(record);
        req.result = db;
        if (isNew || (version ?? 1) > record.version) {
          if (!isNew) record.version = version;
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
    deleteDatabase(name) {
      const req = makeRequest();
      tick(() => {
        records.delete(name);
        req.result = undefined;
        req.onsuccess?.();
      });
      return req;
    },
  };

  const store = new Map();
  const localStorage = {
    get length() {
      return store.size;
    },
    key: (i) => Array.from(store.keys())[i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
    clear: () => store.clear(),
  };

  globalThis.indexedDB = indexedDB;
  globalThis.localStorage = localStorage;
  if (!globalThis.window) globalThis.window = new EventTarget();
  globalThis.window.localStorage = localStorage;
  globalThis.document = { addEventListener() {}, visibilityState: "visible" };
  return { indexedDB, localStorage, records };
}
