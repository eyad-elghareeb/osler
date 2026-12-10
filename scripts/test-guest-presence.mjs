#!/usr/bin/env node
/**
 * Guest presence reporting: `npm run test:guest-presence`.
 *
 * `guest-presence.ts` is the only signal the admin panel has for local-only
 * guests, and every rule in it is a privacy or a courtesy: a signed-in user must
 * never be counted as a guest, the report must not fire more than about once a
 * day per device, and a cloud outage must never throw into the session flow.
 */
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

// The module imports the cloud layer and the contributor id; neither is under
// test here, so the bundle stubs both. `out/` is gitignored, so the stubs are
// written here rather than committed.
mkdirSync("out", { recursive: true });
writeFileSync("out/.stub-cloud.mjs", [
  "export const cloudEnabled = () => globalThis.__cloudEnabled();",
  "export const readCloudSession = () => globalThis.__cloudSession;",
  "export const reportGuestPresence = (...args) => globalThis.__reportGuestPresence(...args);",
  "",
].join("\n"));
writeFileSync("out/.stub-question-stats.mjs", "export const getContributorId = () => globalThis.__contributorId;\n");

runNpx([
  "esbuild", "src/lib/osler/guest-presence.ts", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src",
  "--alias:@/lib/osler/cloud=./out/.stub-cloud.mjs",
  "--alias:@/lib/osler/question-stats=./out/.stub-question-stats.mjs",
  "--outfile=out/.guest-presence.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { maybeReportGuestPresence } = requireBundle("../out/.guest-presence.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- the environment -------------------------------------------------------
const KEY = "osler-guest-presence-reported-at";
const store = new Map();
const reports = [];
globalThis.__contributorId = "device-1";
globalThis.__cloudEnabled = () => true;
globalThis.__cloudSession = null;
globalThis.__reportGuestPresence = (id, name) => { reports.push([id, name]); return Promise.resolve(); };
const makeWindow = () => ({
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, value); },
  },
});
const setWindow = (value) => Object.defineProperty(globalThis, "window", { value, configurable: true, writable: true });

const NOW = 1_700_000_000_000;
const realNow = Date.now;
Date.now = () => NOW;

const reset = () => {
  store.clear();
  reports.length = 0;
  globalThis.__cloudEnabled = () => true;
  globalThis.__cloudSession = null;
  setWindow(makeWindow());
};

// --- the report ------------------------------------------------------------
reset();
await maybeReportGuestPresence("Ahmed");
eq(reports, [["device-1", "Ahmed"]], "a guest name is reported with the device id");
eq(store.get(KEY), String(NOW), "and the time is recorded");

// --- throttled to about once a day ----------------------------------------
reset();
store.set(KEY, String(NOW - 1000));
await maybeReportGuestPresence("Ahmed");
eq(reports, [], "a second report within the day is dropped");

reset();
store.set(KEY, String(NOW - 25 * 60 * 60 * 1000));
await maybeReportGuestPresence("Ahmed");
eq(reports.length, 1, "and a report a day later goes through");

// --- signed-in users are never guests -------------------------------------
reset();
globalThis.__cloudSession = { token: "jwt" };
await maybeReportGuestPresence("Ahmed");
eq(reports, [], "a signed-in user is not reported as a guest");

// --- cloud disabled --------------------------------------------------------
reset();
globalThis.__cloudEnabled = () => false;
await maybeReportGuestPresence("Ahmed");
eq(reports, [], "with the cloud disabled nothing is reported");

// --- the name itself -------------------------------------------------------
reset();
await maybeReportGuestPresence("   ");
eq(reports, [], "a blank name is not reported");

reset();
await maybeReportGuestPresence(`  ${"x".repeat(60)}  `);
eq(reports.length, 1, "a long name is still reported");
eq(reports[0][1].length, 40, "trimmed and cut to 40 characters");
eq(reports[0][1], "x".repeat(40), "keeping the leading characters");

reset();
await maybeReportGuestPresence("  Sara  ");
eq(reports[0][1], "Sara", "a padded name is trimmed");

// --- no window (server render) --------------------------------------------
reset();
Object.defineProperty(globalThis, "window", { value: undefined, configurable: true, writable: true });
delete globalThis.window;
await maybeReportGuestPresence("Ahmed");
eq(reports, [], "without a window nothing is reported");

// --- failures are swallowed -----------------------------------------------
reset();
globalThis.__reportGuestPresence = () => Promise.reject(new Error("network"));
let threw = null;
try { await maybeReportGuestPresence("Ahmed"); } catch (error) { threw = error; }
eq(threw, null, "a failing report does not throw into the caller");
eq(store.has(KEY), false, "and the throttle is not advanced by a failed report");

reset();
globalThis.__cloudEnabled = () => { throw new Error("cloud exploded"); };
threw = null;
try { await maybeReportGuestPresence("Ahmed"); } catch (error) { threw = error; }
eq(threw, null, "a throwing cloud check does not throw into the caller");

reset();
setWindow({ localStorage: { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } } });
threw = null;
try { await maybeReportGuestPresence("Ahmed"); } catch (error) { threw = error; }
eq(threw, null, "a blocked storage read does not throw into the caller");

Date.now = realNow;

if (failures.length) {
  console.error(`test:guest-presence - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:guest-presence - ok");
