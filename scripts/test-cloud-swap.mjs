/**
 * "Keep cloud's data" must be all-or-nothing. A failure part-way through the
 * merge (quota, bad record) must leave local data exactly as it was, and a
 * successful swap must end identical to the old wipe-then-merge.
 *
 * Uses a fake in-memory store behind the swap's ports; it does not touch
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

const LOCAL = () => ({
  qbank: { records: { "u:1": { timestamp: 5 } } },
  notes: { records: { n1: { id: "n1", text: "mine" } } },
  settings: { records: { theme: "dark" } },
});
const CLOUD = {
  qbank: { records: { "u:9": { timestamp: 9 } } },
  notes: { records: { n2: { id: "n2", text: "cloud" } } },
  settings: { records: { theme: "light" } },
};

function makeStore({ failMergeAtKind = null, failRestore = false, failWipe = false } = {}) {
  const store = { data: LOCAL(), wipes: 0, merges: 0 };
  let merging = 0;
  store.ports = {
    capture: () => clone(store.data),
    wipe: async () => {
      store.wipes++;
      if (failWipe && store.wipes === 1) { store.data = { qbank: { records: {} } }; throw new Error("wipe blocked"); }
      store.data = {};
    },
    merge: async (snap) => {
      store.merges++;
      const isRestore = store.merges > 1;
      for (const [kind, doc] of Object.entries(snap)) {
        if (!isRestore && failMergeAtKind === kind) throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
        if (isRestore && failRestore) throw new Error("restore quota");
        store.data[kind] = clone(doc);
      }
    },
  };
  return store;
}

// 1. success path equals the legacy wipe-then-merge end state
{
  const s = makeStore();
  await swapLocalWithCloud(clone(CLOUD), s.ports);
  const legacy = {}; for (const [k, d] of Object.entries(CLOUD)) legacy[k] = clone(d);
  check("success: end state identical to wipe-then-merge", JSON.stringify(s.data) === JSON.stringify(legacy), JSON.stringify(s.data));
  check("success: wipe once, merge once, no restore", s.wipes === 1 && s.merges === 1);
}
// 2. forced failure partway: local intact, error is typed and rolled back
for (const kind of ["qbank", "notes", "settings"]) {
  const s = makeStore({ failMergeAtKind: kind });
  const before = JSON.stringify(LOCAL());
  let err = null;
  try { await swapLocalWithCloud(clone(CLOUD), s.ports); } catch (e) { err = e; }
  check(`merge fails at ${kind}: error thrown`, err instanceof CloudSwapError && err.rolledBack === true);
  check(`merge fails at ${kind}: local data identical to before`, JSON.stringify(s.data) === before, JSON.stringify(s.data));
  check(`merge fails at ${kind}: cause preserved`, err?.cause?.name === "QuotaExceededError");
}
// 3. wipe itself fails halfway
{
  const s = makeStore({ failWipe: true });
  let err = null;
  try { await swapLocalWithCloud(clone(CLOUD), s.ports); } catch (e) { err = e; }
  check("wipe fails halfway: original restored", JSON.stringify(s.data) === JSON.stringify(LOCAL()) && err?.rolledBack === true, JSON.stringify(s.data));
}
// 4. malformed snapshot: nothing touched at all
for (const bad of [null, "x", [], { qbank: "nope" }, { notes: { records: 5 } }]) {
  const s = makeStore();
  let err = null;
  try { await swapLocalWithCloud(bad, s.ports); } catch (e) { err = e; }
  check(`malformed ${JSON.stringify(bad)}: rejected, no wipe, data intact`,
    err instanceof CloudSwapError && s.wipes === 0 && JSON.stringify(s.data) === JSON.stringify(LOCAL()));
}
// 5. restore also fails: reported honestly, not as rolled back
{
  const s = makeStore({ failMergeAtKind: "notes", failRestore: true });
  let err = null;
  try { await swapLocalWithCloud(clone(CLOUD), s.ports); } catch (e) { err = e; }
  check("restore fails: error says not rolled back", err instanceof CloudSwapError && err.rolledBack === false);
}
// 6. wiring: pullAllFromCloud goes through the swap
{
  const src = fs.readFileSync("src/lib/osler/cloud.ts", "utf8");
  const fn = src.slice(src.indexOf("export async function pullAllFromCloud"), src.indexOf("export async function mergeNow"));
  check("pullAllFromCloud uses swapLocalWithCloud and no bare wipe", fn.includes("swapLocalWithCloud(") && !/await storage\.wipeAllKeepSession\(\);\s*\n\s*await storage\.mergeCloudSnapshot/.test(fn));
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
