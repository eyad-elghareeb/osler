/**
 * "Keep cloud's data" must be all-or-nothing. A failure part-way through the
 * merge (quota, bad record) must leave local data exactly as it was, and a
 * successful swap must end identical to the old wipe-then-merge.
 *
 * The backup here is the whole device (every store plus the wiped localStorage
 * keys), matching what `storage.snapshotLocal()` returns; the scope of that
 * backup is tested against the real storage layer in test-local-backup.mjs.
 *
 * Uses a fake in-memory device behind the swap's ports; it does not touch
 * IndexedDB. Run: npm run test:cloud-swap
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".cloud-swap-build";
let mod = null;
try {
  await esbuild.build({ entryPoints: ["src/lib/osler/cloud-swap.ts"], bundle: true, format: "cjs", platform: "node", outdir: DIR, logLevel: "silent" });
  mod = require(path.resolve(DIR, "cloud-swap.js"));
} catch (e) {
  console.log("  FAIL swap module missing or unbuildable:", String(e.message).split("\n")[0]);
} finally { fs.rmSync(DIR, { recursive: true, force: true }); }
if (!mod) process.exit(1);
const { swapLocalWithCloud, CloudSwapError } = mod;

let failures = 0;
const check = (n, c, d) => { if (c) console.log(`  ok   ${n}`); else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); } };
const clone = (x) => JSON.parse(JSON.stringify(x));

/** Everything the wipe removes: all stores (active session included) + wiped ls keys. */
const LOCAL = () => ({
  stores: {
    sessions: [{ key: "session:__active__", value: { id: "__active__", answers: [{ qid: "q1" }] } }],
    settings: [{ key: "osler-notifications-v1", value: { dismissedIds: ["a"] } }],
    progress: [{ key: "u:1", value: { uid: "u", qid: "1", timestamp: 5 } }],
    noteFolders: [{ id: "f1", name: "Folder" }],
  },
  ls: { "osler-article-bookmarks": "{\"/a\":{\"a\":1}}" },
});
const CLOUD = {
  qbank: { records: { "u:9": { timestamp: 9 } } },
  notes: { records: { n2: { id: "n2", text: "cloud" } } },
  settings: { records: { theme: "light" } },
};

function makeStore({ failMergeAtKind = null, failRestore = false, failWipe = false, failCapture = false } = {}) {
  const store = { data: LOCAL(), wipes: 0, merges: 0, restores: 0, captures: 0 };
  store.ports = {
    capture: () => {
      store.captures++;
      if (failCapture) throw new Error("capture failed");
      return clone(store.data);
    },
    wipe: async () => {
      store.wipes++;
      store.data = { stores: {}, ls: {} };
      if (failWipe && store.wipes === 1) throw new Error("wipe blocked");
    },
    merge: async (snap) => {
      store.merges++;
      for (const [kind, doc] of Object.entries(snap)) {
        if (failMergeAtKind === kind) throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
        store.data.stores[kind] = Object.entries(doc.records ?? {}).map(([k, v]) => ({ key: k, value: clone(v) }));
      }
    },
    restore: async (backup) => {
      store.restores++;
      if (failRestore) throw new Error("restore quota");
      store.data = clone(backup);
    },
  };
  return store;
}

// 1. success path equals the legacy wipe-then-merge end state
{
  const s = makeStore();
  await swapLocalWithCloud(clone(CLOUD), s.ports);
  const legacy = { stores: {}, ls: {} };
  for (const [k, d] of Object.entries(CLOUD)) legacy.stores[k] = Object.entries(d.records).map(([key, value]) => ({ key, value }));
  check("success: end state identical to wipe-then-merge", JSON.stringify(s.data) === JSON.stringify(legacy), JSON.stringify(s.data));
  check("success: wipe once, merge once, no restore", s.wipes === 1 && s.merges === 1 && s.restores === 0);
}
// 2. forced failure partway: local intact, error is typed and rolled back
for (const kind of ["qbank", "notes", "settings"]) {
  const s = makeStore({ failMergeAtKind: kind });
  const before = JSON.stringify(LOCAL());
  let err = null;
  try { await swapLocalWithCloud(clone(CLOUD), s.ports); } catch (e) { err = e; }
  check(`merge fails at ${kind}: error thrown`, err instanceof CloudSwapError && err.rolledBack === true);
  check(`merge fails at ${kind}: local data identical to before`, JSON.stringify(s.data) === before, JSON.stringify(s.data));
  check(`merge fails at ${kind}: restored from the capture, once`, s.restores === 1);
  check(`merge fails at ${kind}: cause preserved`, err?.cause?.name === "QuotaExceededError");
}
// 3. the rollback keeps the active session and local-only state, not just synced kinds
{
  const s = makeStore({ failMergeAtKind: "notes" });
  let err = null;
  try { await swapLocalWithCloud(clone(CLOUD), s.ports); } catch (e) { err = e; }
  check("rollback keeps the active session", s.data.stores.sessions?.some((r) => r.key === "session:__active__"));
  check("rollback keeps the non-synced settings key", s.data.stores.settings?.some((r) => r.key === "osler-notifications-v1"));
  check("rollback keeps local-only stores", s.data.stores.noteFolders?.some((r) => r.id === "f1"));
  check("rollback restores the wiped localStorage keys", !!s.data.ls["osler-article-bookmarks"]);
  check("rollback error copy says the device was put back", /put back/.test(err?.message ?? "") && !/left as it was/.test(err?.message ?? ""), err?.message);
}
// 4. wipe itself fails halfway
{
  const s = makeStore({ failWipe: true });
  let err = null;
  try { await swapLocalWithCloud(clone(CLOUD), s.ports); } catch (e) { err = e; }
  check("wipe fails halfway: original restored", JSON.stringify(s.data) === JSON.stringify(LOCAL()) && err?.rolledBack === true, JSON.stringify(s.data));
}
// 5. capture itself fails: nothing is wiped
{
  const s = makeStore({ failCapture: true });
  let err = null;
  try { await swapLocalWithCloud(clone(CLOUD), s.ports); } catch (e) { err = e; }
  check("capture fails: nothing wiped, error says nothing changed",
    err instanceof CloudSwapError && s.wipes === 0 && s.merges === 0 && /on this device was changed/.test(err.message), err?.message);
}
// 6. malformed snapshot: nothing touched at all
for (const bad of [null, "x", [], { qbank: "nope" }, { notes: { records: 5 } }]) {
  const s = makeStore();
  let err = null;
  try { await swapLocalWithCloud(bad, s.ports); } catch (e) { err = e; }
  check(`malformed ${JSON.stringify(bad)}: rejected, no wipe, no capture`,
    err instanceof CloudSwapError && s.wipes === 0 && s.captures === 0 && JSON.stringify(s.data) === JSON.stringify(LOCAL()));
}
// 7. restore also fails: reported honestly, not as rolled back
{
  const s = makeStore({ failMergeAtKind: "notes", failRestore: true });
  let err = null;
  try { await swapLocalWithCloud(clone(CLOUD), s.ports); } catch (e) { err = e; }
  check("restore fails: error says not rolled back", err instanceof CloudSwapError && err.rolledBack === false);
}
// 8. wiring: pullAllFromCloud goes through the swap with a full-local backup
{
  const src = fs.readFileSync("src/lib/osler/cloud.ts", "utf8");
  const fn = src.slice(src.indexOf("export async function pullAllFromCloud"), src.indexOf("export async function mergeNow"));
  check("pullAllFromCloud uses swapLocalWithCloud and no bare wipe", fn.includes("swapLocalWithCloud(") && !/await storage\.wipeAllKeepSession\(\);\s*\n\s*await storage\.mergeCloudSnapshot/.test(fn));
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
