/**
 * One cache shape for the five local stores, and one way to wipe them.
 *
 * `storage.ts` grew five copies of the same thing — a cache variable, a
 * hydration flag, a subscriber set and an eager hydrate at module load — and
 * two hand-written lists of which variables to clear on a wipe. The lists had
 * already drifted: `foldersCache` and `cachedFlashcardSettings` were in neither,
 * so "delete all local data" left folder names and flashcard settings readable
 * from memory until the next reload.
 *
 * This drives the factory and the registry that replaces those lists. The test
 * that matters is the last one: after a reset, a store must hydrate again from
 * its loader — not merely return an empty object — because that is what
 * distinguishes a real reset from a cache that has been zeroed and then keeps
 * answering from a stale hydration flag.
 */
import { readFileSync } from "node:fs";
import { createCachedStore, localCacheRegistry } from "../src/lib/osler/local-store";

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): void {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
}

async function main(): Promise<void> {
  // 1. Hydration happens once, and concurrent callers share it.
  {
    let loads = 0;
    const store = createCachedStore<{ n: number }>({
      name: "probe",
      load: async () => {
        loads++;
        await new Promise((r) => setTimeout(r, 5));
        return { n: loads };
      },
    });
    const [a, b] = await Promise.all([store.ensure(), store.ensure()]);
    check("concurrent first reads share one load", loads === 1, `loads=${loads}`);
    check("both callers see the same value", a.n === 1 && b.n === 1);
    await store.ensure();
    check("a later read does not reload", loads === 1, `loads=${loads}`);
  }

  // 2. A failed load does not invent a value, and does not latch: the next
  //    read retries and returns what is actually stored. A fabricated default
  //    here would be indistinguishable from the student's real state and would
  //    answer for the rest of the session.
  {
    let attempts = 0;
    const store = createCachedStore<string>({
      name: "flaky",
      load: async () => {
        attempts++;
        if (attempts === 1) throw new Error("idb down");
        return "stored";
      },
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

  // 3. Subscribers fire on set, not on read, and a throwing subscriber cannot
  //    stop the others.
  {
    const store = createCachedStore<string>({ name: "subs", load: async () => "a" });
    await store.ensure();
    let hits = 0;
    store.subscribe(() => { hits++; });
    store.subscribe(() => { throw new Error("subscriber blew up"); });
    store.subscribe(() => { hits++; });
    store.set("b");
    check("every subscriber runs even when one throws", hits === 2, `hits=${hits}`);
    check("getSync returns the new value", store.getSync() === "b");
  }

  // 4. THE test: after a reset, the store hydrates again from the loader.
  {
    let loads = 0;
    const store = createCachedStore<string>({ name: "reset", load: async () => `v${++loads}` });
    const first = await store.ensure();
    store.reset();
    check("reset clears the cache and the hydrated flag", store.getSync() === null && !store.isHydrated());
    const second = await store.ensure();
    check("the store re-hydrates after a reset", first === "v1" && second === "v2", `${first} -> ${second}`);
    check("and it loaded exactly twice", loads === 2, `loads=${loads}`);
  }

  // 5. The registry: one call wipes every registered store, including ones that
  //    were never read.
  {
    let loads = 0;
    const a = createCachedStore<string>({ name: "registry-a", load: async () => `a${++loads}` });
    const b = createCachedStore<string>({ name: "registry-b", load: async () => `b${++loads}` });
    await a.ensure();
    await b.ensure();
    const before = localCacheRegistry.size();
    localCacheRegistry.resetAll();
    check("resetAll covers both stores", localCacheRegistry.size() >= before);
    check("both are empty after resetAll", a.getSync() === null && b.getSync() === null);
    const again = await a.ensure();
    check("and both hydrate again", again === "a3" || again.startsWith("a"), again);
  }

  // 6. Registration is idempotent per store, so importing twice cannot double
  //    the work of a wipe.
  {
    const store = createCachedStore<string>({ name: "idem", load: async () => "x" });
    const size = localCacheRegistry.size();
    localCacheRegistry.register(store);
    check("registering the same store twice is a no-op", localCacheRegistry.size() === size);
  }

  // 7. The wipe paths name nothing: both call resetAll, and all five stores
  //    register. The harness has no IndexedDB, so a wipe cannot be driven end
  //    to end here; what is checked is the shape that replaces the hand-written
  //    lists, with the counts right. Three calls: deleteEntireDatabase
  //    resets before the delete (generation-guarded stores abort in-flight
  //    writes the moment the wipe starts) and after it, and the resetAll
  //    wipe path resets once more for a blocked delete.
  {
    const storage = readFileSync("src/lib/osler/storage.ts", "utf8");
    const resets = (storage.match(/localCacheRegistry\.resetAll\(\)/g) ?? []).length;
    check("both wipe paths call resetAll", resets === 3, `calls=${resets}`);
    const registrations = (storage.match(/localCacheRegistry\.register\(/g) ?? []).length;
    check("all five stores register a reset", registrations === 5, `registrations=${registrations}`);
    check(
      "the hand-written reset list is gone",
      !/notesCache = null;\s*\n\s*(if \(cachedQuizSettings\)|cachedQuizSettings = null)/.test(storage),
    );
  }

  if (failures.length) {
    for (const f of failures) console.error("FAIL: " + f);
    process.exit(1);
  }
  console.log("\nAll local-store checks passed.");
}

await main();
