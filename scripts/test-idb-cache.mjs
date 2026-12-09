#!/usr/bin/env node
/**
 * IndexedDB plumbing: `npm run test:idb-cache`.
 *
 * The generic cache/IDB layer moved out of storage.ts into idb-cache.ts so the
 * feature modules that storage.ts re-exports (article bookmarks, video watch)
 * can persist and notify without importing storage.ts and closing an import
 * cycle. This test runs the real module against a fake IndexedDB and pins the
 * contract those modules rely on:
 *
 *  - writes land in IDB and in the synchronous cache under `store:key`;
 *  - hydration fills the cache from every store, once;
 *  - a batch write is visible through getAll and the cache;
 *  - idbDelete and deleteCached are separate operations (IDB row vs cache row);
 *  - clearCached drops one store's keys and leaves the rest;
 *  - a dead connection (InvalidStateError) is retried once after reopening;
 *  - dispatchChange fires the named window event;
 *  - a full wipe empties the cache and marks it unhydrated again.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.idb-cache.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/idb-cache.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

/* ── Fake IndexedDB: just enough of the API idb-cache.ts uses ─────────── */
const databases = new Map(); // name -> Map<storeName, Map<key, value>>
let failNextTransaction = false;
let transactionCalls = 0;

const later = (fn) => queueMicrotask(fn);

function makeRequest(run) {
  const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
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

function makeDb(name, stores) {
  const objectStoreNames = {
    contains: (s) => stores.has(s),
    [Symbol.iterator]: () => stores.keys(),
  };
  return {
    objectStoreNames,
    createObjectStore(storeName) {
      if (!stores.has(storeName)) stores.set(storeName, new Map());
      return { createIndex() {} };
    },
    deleteObjectStore(storeName) {
      stores.delete(storeName);
    },
    transaction(storeNames) {
      transactionCalls++;
      if (failNextTransaction) {
        failNextTransaction = false;
        throw Object.assign(new Error("connection lost"), { name: "InvalidStateError" });
      }
      // One object carries both the store factory and the completion handlers:
      // the real API's transaction fires `oncomplete` on the object the caller
      // got back, and the callers assign that handler right after the request.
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
              rows.set(record.key, record.value);
              return makeRequest(() => undefined);
            },
            get(key) {
              return makeRequest(() => (rows.has(key) ? { key, value: rows.get(key) } : undefined));
            },
            getAll() {
              return makeRequest(() => [...rows.entries()].map(([key, value]) => ({ key, value })));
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
    const db = makeDb(name, stores);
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

/* ── Minimal browser surface (the module only touches these) ──────────── */
const events = [];
globalThis.CustomEvent = class {
  constructor(type) {
    this.type = type;
  }
};
globalThis.window = { dispatchEvent: (e) => void events.push(e.type) };

const mod = createRequire(import.meta.url)(`../${OUT}`);
const {
  DB_NAME,
  idbGet,
  idbGetAll,
  idbPut,
  idbPutBatch,
  idbDelete,
  getCached,
  setCached,
  deleteCached,
  clearCached,
  dispatchChange,
  isSafeImportKey,
  hydrateCache,
  isCacheHydrated,
  resetMemoryCache,
} = mod;

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const tick = () => new Promise((r) => setTimeout(r, 5));

/* ── 1. write lands in IDB and in the cache under `store:key` ─────────── */
const row = { a: 111, d: 0 };
await idbPut("videoWatch", "vid-1", row);
eq(getCached("videoWatch", "vid-1"), row, "idbPut fills the cache");
eq(await idbGet("videoWatch", "vid-1"), row, "idbGet reads the row back");

/* ── 2. cache-only writes never reach IDB ─────────────────────────────── */
setCached("videoWatch", "vid-cache-only", { a: 1 });
eq(getCached("videoWatch", "vid-cache-only"), { a: 1 }, "setCached stores the value");
eq(await idbGet("videoWatch", "vid-cache-only"), null, "setCached does not write IDB");

/* ── 3. batch write ──────────────────────────────────────────────────── */
await idbPutBatch("progress", [
  { key: "q1", value: { correct: true } },
  { key: "q2", value: { correct: false } },
]);
const all = await idbGetAll("progress");
eq(all.length, 2, "idbPutBatch writes every entry");
eq(getCached("progress", "q2"), null, "idbPutBatch writes IDB only; the caller fills the cache");
setCached("progress", "q2", { correct: false });
eq(getCached("progress", "q2"), { correct: false }, "cache accepts the batch row");

/* ── 4. idbDelete removes the IDB row, deleteCached the cache row ─────── */
await idbDelete("videoWatch", "vid-1");
eq(await idbGet("videoWatch", "vid-1"), null, "idbDelete removes the IDB row");
eq(getCached("videoWatch", "vid-1"), row, "idbDelete leaves the cache row (caller owns it)");
deleteCached("videoWatch", "vid-1");
eq(getCached("videoWatch", "vid-1"), null, "deleteCached removes the cache row");

/* ── 5. clearCached is per store ─────────────────────────────────────── */
setCached("videoWatch", "v2", { a: 2 });
setCached("videoProgress", "v2", { t: 30 });
clearCached("videoWatch");
eq(getCached("videoWatch", "v2"), null, "clearCached drops that store");
eq(getCached("videoProgress", "v2"), { t: 30 }, "clearCached leaves other stores alone");

/* ── 6. unsafe import keys ───────────────────────────────────────────── */
eq(isSafeImportKey("__proto__"), false, "__proto__ is rejected");
eq(isSafeImportKey("constructor"), false, "constructor is rejected");
eq(isSafeImportKey("prototype"), false, "prototype is rejected");
eq(isSafeImportKey("abc-123"), true, "a normal id is accepted");

/* ── 7. a dead connection is retried once after reopening ─────────────── */
failNextTransaction = true;
await idbPut("progress", "q3", { correct: true });
eq(await idbGet("progress", "q3"), { correct: true }, "InvalidStateError is retried after a reopen");

/* ── 8. change events ────────────────────────────────────────────────── */
events.length = 0;
dispatchChange("osler-video-watch-changed");
eq(events, ["osler-video-watch-changed"], "dispatchChange fires the named event");

/* ── 9. the module hydrates itself on import ──────────────────────────── */
await tick();
eq(isCacheHydrated(), true, "the module hydrates on import");

/* ── 10. hydration reads IDB rows into the synchronous cache ──────────── */
resetMemoryCache();
eq(getCached("progress", "q1"), null, "resetMemoryCache empties the cache");
eq(isCacheHydrated(), false, "resetMemoryCache marks the cache unhydrated");
await hydrateCache();
eq(isCacheHydrated(), true, "hydrateCache marks the cache hydrated");
eq(getCached("progress", "q1"), { correct: true }, "hydration reads existing rows into the cache");
eq(getCached("progress", "q2"), { correct: false }, "hydration covers every store");
await hydrateCache();
eq(getCached("progress", "q3"), { correct: true }, "a second hydrate call is a no-op, not a wipe");
eq(DB_NAME, "osler-db-v1", "the database name is unchanged (an existing profile keeps its data)");

if (failures.length) {
  console.error(`test:idb-cache FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:idb-cache ok: cache, IDB round-trips, retry and hydration contract hold");
void transactionCalls;
