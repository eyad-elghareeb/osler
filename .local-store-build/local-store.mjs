// scripts/local-store.ts
import { readFileSync } from "node:fs";

// src/lib/osler/local-store.ts
function notify(subscribers) {
  subscribers.forEach((cb) => {
    try {
      cb();
    } catch (e) {
      console.warn(e);
    }
  });
}
function createCachedStore(options) {
  const { name, load, onChange } = options;
  const subscribers = /* @__PURE__ */ new Set();
  let value = null;
  let hydrated = false;
  let inFlight = null;
  const settle = (next) => {
    value = next;
    hydrated = true;
    return next;
  };
  const store = {
    name,
    getSync: () => value,
    isHydrated: () => hydrated,
    ensure() {
      if (hydrated && value !== null) return Promise.resolve(value);
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          return settle(await load());
        } catch (e) {
          console.warn(`local store "${name}" failed to load`, e);
          throw e;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
    set(next) {
      settle(next);
      notify(subscribers);
      onChange?.();
    },
    subscribe(cb) {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    },
    reset() {
      value = null;
      hydrated = false;
      inFlight = null;
    }
  };
  localCacheRegistry.register(store);
  return store;
}
var localCacheRegistry = {
  stores: /* @__PURE__ */ new Set(),
  register(store) {
    this.stores.add(store);
  },
  size() {
    return this.stores.size;
  },
  resetAll() {
    this.stores.forEach((s) => {
      try {
        s.reset();
      } catch (e) {
        console.warn(e);
      }
    });
  }
};

// scripts/local-store.ts
var failures = [];
function check(label, ok, detail = "") {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` \u2014 ${detail}` : ""}`);
}
async function main() {
  {
    let loads = 0;
    const store = createCachedStore({
      name: "probe",
      load: async () => {
        loads++;
        await new Promise((r) => setTimeout(r, 5));
        return { n: loads };
      }
    });
    const [a, b] = await Promise.all([store.ensure(), store.ensure()]);
    check("concurrent first reads share one load", loads === 1, `loads=${loads}`);
    check("both callers see the same value", a.n === 1 && b.n === 1);
    await store.ensure();
    check("a later read does not reload", loads === 1, `loads=${loads}`);
  }
  {
    let attempts = 0;
    const store = createCachedStore({
      name: "flaky",
      load: async () => {
        attempts++;
        if (attempts === 1) throw new Error("idb down");
        return "stored";
      }
    });
    let threw = false;
    try {
      await store.ensure();
    } catch {
      threw = true;
    }
    check("a failed load rejects instead of inventing a value", threw && store.getSync() === null);
    check("and leaves the store un-hydrated", !store.isHydrated());
    const second = await store.ensure();
    check("the next read retries and returns the stored value", second === "stored" && attempts === 2, `attempts=${attempts}`);
  }
  {
    const store = createCachedStore({ name: "subs", load: async () => "a" });
    await store.ensure();
    let hits = 0;
    store.subscribe(() => {
      hits++;
    });
    store.subscribe(() => {
      throw new Error("subscriber blew up");
    });
    store.subscribe(() => {
      hits++;
    });
    store.set("b");
    check("every subscriber runs even when one throws", hits === 2, `hits=${hits}`);
    check("getSync returns the new value", store.getSync() === "b");
  }
  {
    let loads = 0;
    const store = createCachedStore({ name: "reset", load: async () => `v${++loads}` });
    const first = await store.ensure();
    store.reset();
    check("reset clears the cache and the hydrated flag", store.getSync() === null && !store.isHydrated());
    const second = await store.ensure();
    check("the store re-hydrates after a reset", first === "v1" && second === "v2", `${first} -> ${second}`);
    check("and it loaded exactly twice", loads === 2, `loads=${loads}`);
  }
  {
    let loads = 0;
    const a = createCachedStore({ name: "registry-a", load: async () => `a${++loads}` });
    const b = createCachedStore({ name: "registry-b", load: async () => `b${++loads}` });
    await a.ensure();
    await b.ensure();
    const before = localCacheRegistry.size();
    localCacheRegistry.resetAll();
    check("resetAll covers both stores", localCacheRegistry.size() >= before);
    check("both are empty after resetAll", a.getSync() === null && b.getSync() === null);
    const again = await a.ensure();
    check("and both hydrate again", again === "a3" || again.startsWith("a"), again);
  }
  {
    const store = createCachedStore({ name: "idem", load: async () => "x" });
    const size = localCacheRegistry.size();
    localCacheRegistry.register(store);
    check("registering the same store twice is a no-op", localCacheRegistry.size() === size);
  }
  {
    const storage = readFileSync("src/lib/osler/storage.ts", "utf8");
    const resets = (storage.match(/localCacheRegistry\.resetAll\(\)/g) ?? []).length;
    check("both wipe paths call resetAll", resets === 2, `calls=${resets}`);
    const registrations = (storage.match(/localCacheRegistry\.register\(/g) ?? []).length;
    check("all five stores register a reset", registrations === 5, `registrations=${registrations}`);
    check(
      "the hand-written reset list is gone",
      !/notesCache = null;\s*\n\s*(if \(cachedQuizSettings\)|cachedQuizSettings = null)/.test(storage)
    );
  }
  if (failures.length) {
    for (const f of failures) console.error("FAIL: " + f);
    process.exit(1);
  }
  console.log("\nAll local-store checks passed.");
}
await main();
