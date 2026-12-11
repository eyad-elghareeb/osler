#!/usr/bin/env node
/**
 * The retrying module loader: `npm run test:lazy-module`.
 *
 * `createRetryingLoader` memoises one dynamic import so a second caller costs
 * nothing. The failure it exists for is silent and long-lived: memoising a
 * rejection leaves every later render for the life of the page broken, with no
 * way back short of a reload, and a leaked unhandled rejection can surface as a
 * console error the user never caused.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/lazy-module.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.lazy-module.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { createRetryingLoader } = requireBundle("../out/.lazy-module.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };
const flush = () => new Promise((resolve) => setImmediate(resolve));

const unhandled = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

// --- a load that works -----------------------------------------------------
let calls = 0;
const good = createRetryingLoader(() => { calls += 1; return Promise.resolve({ mod: true }); });
const a = good();
const b = good();
ok(a === b, "two callers share one load");
eq(calls, 1, "and the module is imported once");
eq(await a, { mod: true }, "the value passes through");

// After the load resolves the memo holds, so later callers still cost nothing.
await good();
eq(calls, 1, "a later caller reuses the resolved promise");

// --- a load that fails once ------------------------------------------------
let attempts = 0;
const flaky = createRetryingLoader(() => {
  attempts += 1;
  if (attempts === 1) return Promise.reject(new Error("chunk rotated"));
  return Promise.resolve("loaded");
});
const first = flaky();
let firstError = null;
try { await first; } catch (error) { firstError = error; }
ok(firstError && firstError.message === "chunk rotated", "the caller sees the real failure");
eq(await flaky(), "loaded", "the next caller retries and succeeds");
eq(attempts, 2, "the import was attempted twice");

// --- two callers while the load is failing ---------------------------------
let racing = 0;
let failRace = true;
const racer = createRetryingLoader(() => {
  racing += 1;
  return failRace ? Promise.reject(new Error("offline")) : Promise.resolve("ok");
});
const r1 = racer();
const r2 = racer();
ok(r1 === r2, "callers that arrive during a failing load share that attempt");
await r1.catch(() => undefined);
failRace = false;
eq(await racer(), "ok", "and the retry after it resolves");
eq(racing, 2, "which is a second real attempt");

// --- a failure nobody awaited must not surface as unhandled ---------------
unhandled.length = 0;
const ignored = createRetryingLoader(() => Promise.reject(new Error("nobody is listening")));
ignored();
await flush();
await flush();
eq(unhandled.length, 0, "an ignored failure does not become an unhandled rejection");
// ...and the slot was still cleared, so the loader is usable again.
let recovered = 0;
const recovers = createRetryingLoader(() => {
  recovered += 1;
  return recovered === 1 ? Promise.reject(new Error("first")) : Promise.resolve("second");
});
recovers().catch(() => undefined);
await flush();
eq(await recovers(), "second", "a failure nobody awaited still clears the slot");

if (failures.length) {
  console.error(`test:lazy-module - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:lazy-module - ok");
