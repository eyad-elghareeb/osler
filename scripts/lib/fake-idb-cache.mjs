/**
 * Fake IndexedDB + browser surface for the storage plumbing tests
 * (`test:idb-cache`, `test:video-watch`).
 *
 * Deliberately separate from `scripts/lib/fake-idb.mjs`: that one serves the
 * whole storage.ts surface and returns rows by reference, while these tests
 * only need the generic `{ key, value }` record helpers and a way to inject a
 * dead connection. Records are keyed by `store:key` in memory, `get` returns
 * the stored record exactly like the real API, and every transaction completes
 * on a microtask after the caller has attached its handlers.
 */
export function installFakeIdbCache() {
  const databases = new Map(); // name -> Map<storeName, Map<key, record>>
  const events = [];
  let transactionCalls = 0;
  const state = { failNextTransaction: false, lastDb: null };

  const later = (fn) => queueMicrotask(fn);

  function makeRequest(run) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
    later(() => {
      try {
        req.result = run();
        req.onsuccess?.();
      } catch (e) {
        req.error = e;
        req.onerror?.();
      }
    });
    return req;
  }

  function makeDb(stores) {
    return {
      objectStoreNames: {
        contains: (name) => stores.has(name),
        [Symbol.iterator]: () => stores.keys(),
      },
      createObjectStore(name) {
        if (!stores.has(name)) stores.set(name, new Map());
        return { createIndex() {} };
      },
      deleteObjectStore(name) {
        stores.delete(name);
      },
      transaction(storeNames) {
        transactionCalls++;
        if (state.failNextTransaction) {
          state.failNextTransaction = false;
          throw Object.assign(new Error("connection lost"), { name: "InvalidStateError" });
        }
        // One object carries both the store factory and the completion
        // handlers, because that is the object the caller attaches them to.
        const tx = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          error: null,
          objectStore(storeName) {
            if (!stores.has(storeName)) stores.set(storeName, new Map());
            const rows = stores.get(storeName);
            return {
              put(record) {
                rows.set(record.key, record);
                return makeRequest(() => undefined);
              },
              get(key) {
                return makeRequest(() => rows.get(key));
              },
              getAll() {
                return makeRequest(() => [...rows.values()]);
              },
              delete(key) {
                rows.delete(key);
                return makeRequest(() => undefined);
              },
            };
          },
        };
        later(() => tx.oncomplete?.());
        void storeNames;
        return tx;
      },
      close() {},
    };
  }

  globalThis.indexedDB = {
    open(name) {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      const fresh = !databases.has(name);
      if (fresh) databases.set(name, new Map());
      const stores = databases.get(name);
      const db = makeDb(stores);
      state.lastDb = db;
      later(() => {
        req.result = db;
        if (fresh) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
    deleteDatabase(name) {
      databases.delete(name);
      return makeRequest(() => undefined);
    },
  };

  globalThis.CustomEvent = class {
    constructor(type) {
      this.type = type;
    }
  };
  // A listener registry, because storage.ts subscribes at import (pagehide /
  // storage events) and dispatches its own change events through window.
  const listeners = new Map();
  globalThis.window = {
    dispatchEvent(event) {
      events.push(event.type);
      for (const fn of listeners.get(event.type) ?? []) fn(event);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
  };

  // storage.ts also touches these at module scope or on its write paths.
  const ls = new Map();
  globalThis.localStorage = {
    get length() {
      return ls.size;
    },
    key: (i) => Array.from(ls.keys())[i] ?? null,
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => void ls.set(k, String(v)),
    removeItem: (k) => void ls.delete(k),
    clear: () => ls.clear(),
  };
  globalThis.window.localStorage = globalThis.localStorage;
  globalThis.document = { addEventListener() {}, visibilityState: "visible" };

  return {
    databases,
    localStorage: globalThis.localStorage,
    events,
    state,
    get transactionCalls() {
      return transactionCalls;
    },
    /** Rows of one store as a plain object (store name -> Map<key, record>). */
    rows(dbName, storeName) {
      return databases.get(dbName)?.get(storeName) ?? new Map();
    },
  };
}
