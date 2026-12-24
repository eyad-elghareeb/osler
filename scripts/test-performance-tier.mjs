#!/usr/bin/env node
/**
 * Device performance tier: `npm run test:performance-tier`.
 *
 * `src/lib/osler/performance.ts`'s `getPerformanceTier` decides whether this
 * device counts as "constrained", and that one answer switches off the
 * snapshot transitions, the CSS fallbacks, the speculative precache and the
 * realtime socket. Both directions are silent failures: a capable phone
 * misread as constrained loses motion and offline warmth, and a four-core
 * tablet misread as standard janks on every navigation with nothing in the
 * logs to say why.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/performance.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.performance.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const {
  getPerformanceTier, isConstrainedDevice, isLowPowerModeEnabled, setLowPowerModeEnabled,
  subscribeLowPowerMode, applyPerformanceTier, allowsExpensiveEffects, canSpeculate,
  isDataSaverConnection,
} = requireBundle("../out/.performance.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- the environment -------------------------------------------------------
const store = new Map();
const attributes = new Map();
const dispatched = [];
const listeners = new Map();
const doc = {
  documentElement: {
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
  },
};
const win = {
  innerWidth: 1024,
  innerHeight: 768,
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  },
  dispatchEvent: (event) => { dispatched.push(event.type); return true; },
  addEventListener: (type, fn) => { listeners.set(type, fn); },
  removeEventListener: (type) => { listeners.delete(type); },
};
globalThis.window = win;
globalThis.document = doc;
Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });

const setNav = (props) => Object.defineProperty(globalThis, "navigator", { value: props, configurable: true, writable: true });
const reset = () => {
  store.clear();
  attributes.clear();
  dispatched.length = 0;
  win.innerWidth = 1024;
  win.innerHeight = 768;
};

// --- no navigator at all ---------------------------------------------------
Object.defineProperty(globalThis, "navigator", { value: undefined, configurable: true, writable: true });
eq(getPerformanceTier(), "full", "with no navigator the device is treated as full");
setNav({});

// --- a plain capable device ------------------------------------------------
reset();
setNav({ hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120", maxTouchPoints: 0 });
eq(getPerformanceTier(), "full", "eight cores and 8GB is a full device");
eq(isConstrainedDevice(), false, "and isConstrainedDevice agrees");
eq(allowsExpensiveEffects(), true, "full devices get the expensive effects");
eq(canSpeculate(), true, "and speculative work");

// --- four cores alone is not a verdict -------------------------------------
// The regression this rule exists for: an ordinary four-core laptop used to be
// demoted to the conservative tier on its core count alone.
reset();
setNav({ hardwareConcurrency: 4 });
eq(getPerformanceTier(), "full", "four cores on their own land on full");
setNav({ hardwareConcurrency: 2 });
eq(getPerformanceTier(), "full", "and so do two");
setNav({ hardwareConcurrency: 5 });
eq(getPerformanceTier(), "full", "five cores are full");

// --- memory ----------------------------------------------------------------
reset();
setNav({ deviceMemory: 2 });
eq(getPerformanceTier(), "balanced", "2GB of memory on its own is balanced, not minimal");
setNav({ deviceMemory: 3 });
eq(getPerformanceTier(), "full", "3GB is full");
setNav({ hardwareConcurrency: 8, deviceMemory: 1 });
eq(getPerformanceTier(), "balanced", "1GB is still only balanced without a second signal");
setNav({ hardwareConcurrency: 4, deviceMemory: 2 });
eq(getPerformanceTier(), "minimal", "low memory plus few cores is minimal");
setNav({ hardwareConcurrency: 4, deviceMemory: 8 });
eq(getPerformanceTier(), "full", "few cores plus plenty of memory is full");
setNav({});
eq(getPerformanceTier(), "full", "a browser that reports neither is left full");

// --- network ---------------------------------------------------------------
reset();
setNav({ saveData: undefined, connection: { saveData: true } });
eq(getPerformanceTier(), "minimal", "Data Saver on is minimal");
setNav({ connection: { effectiveType: "slow-2g" } });
eq(getPerformanceTier(), "minimal", "a slow-2g connection is minimal");
setNav({ connection: { effectiveType: "2g" } });
eq(getPerformanceTier(), "minimal", "and so is 2g");
setNav({ connection: { effectiveType: "3g" } });
eq(getPerformanceTier(), "full", "3g is left alone");
setNav({ connection: { saveData: false, effectiveType: "4g" } });
eq(getPerformanceTier(), "full", "and a fast connection with Data Saver off is full");

// The named gate speculative network work checks (app-shell idle warm-up,
// precache chunk sweep): Data Saver or a 2g-class link, nothing else.
setNav({ connection: { saveData: true, effectiveType: "4g" } });
eq(isDataSaverConnection(), true, "Data Saver on is a data-saver connection even on 4g");
setNav({ connection: { saveData: false, effectiveType: "slow-2g" } });
eq(isDataSaverConnection(), true, "slow-2g is a data-saver connection");
setNav({ connection: { effectiveType: "2g" } });
eq(isDataSaverConnection(), true, "and so is 2g");
setNav({ connection: { saveData: false, effectiveType: "3g" } });
eq(isDataSaverConnection(), false, "3g with Data Saver off is not");
setNav({ hardwareConcurrency: 4, deviceMemory: 2 });
eq(isDataSaverConnection(), false, "weak hardware alone is not a data-saver connection");
setNav({});
eq(isDataSaverConnection(), false, "and a browser reporting no connection is not either");

// --- Android tablets -------------------------------------------------------
reset();
win.innerWidth = 800;
win.innerHeight = 1280;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "full", "an unknown Android tablet with modern hardware is full");

setNav({ hardwareConcurrency: 4, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "full", "a four-core Android tablet with memory to spare is full");
setNav({ hardwareConcurrency: 8, deviceMemory: 2, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "balanced", "a 2GB Android tablet is balanced");

// The known low-end model is minimal even when its numbers look fine, because
// its numbers are what the reports were about.
reset();
win.innerWidth = 800;
win.innerHeight = 1280;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T585 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "minimal", "the known low-end Galaxy Tab A is minimal on the model name alone");
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T585 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "full", "the same model without touch points is not treated as a tablet");
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T580 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "minimal", "the other build of the same model is caught too");
reset();
win.innerWidth = 500;
win.innerHeight = 900;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T585 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "full", "and a window under 600px on its short side is not a tablet even on that model");

reset();
win.innerWidth = 800;
win.innerHeight = 1280;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T500 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "full", "another Android tablet model is not swept in");

reset();
win.innerWidth = 800;
win.innerHeight = 1280;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0, userAgent: "Mozilla/5.0 (Macintosh) Safari/605" });
eq(getPerformanceTier(), "full", "a small desktop window is not a tablet");

reset();
win.innerWidth = 390;
win.innerHeight = 844;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "full", "an Android phone is not a tablet, so its hardware decides");

reset();
win.innerWidth = 390;
win.innerHeight = 844;
setNav({ hardwareConcurrency: 4, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "full", "and a four-core Android phone is full on its cores alone");

// --- low power mode --------------------------------------------------------
reset();
setNav({ hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120" });
eq(isLowPowerModeEnabled(), false, "low power mode is off by default");
store.set("osler-low-power-mode", "true");
eq(isLowPowerModeEnabled(), true, "and is read from storage");
eq(getPerformanceTier(), "minimal", "low power mode forces the minimal tier on capable hardware");
store.set("osler-low-power-mode", "false");
eq(isLowPowerModeEnabled(), false, "only the exact string true counts as on");
eq(getPerformanceTier(), "full", "so anything else leaves the tier alone");

reset();
setLowPowerModeEnabled(true);
eq(store.get("osler-low-power-mode"), "true", "turning low power mode on stores it");
eq(attributes.get("data-perf"), "minimal", "and stamps <html data-perf=\"minimal\"> for CSS");
eq(dispatched, ["osler-low-power-changed"], "and announces the change");
setLowPowerModeEnabled(false);
eq(store.has("osler-low-power-mode"), false, "turning it off removes the stored value");
eq(attributes.get("data-perf"), "full", "and stamps the full tier");

// --- the tier flag ---------------------------------------------------------
reset();
setNav({ hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120" });
applyPerformanceTier();
eq(attributes.get("data-perf"), "full", "a full device carries data-perf=\"full\"");
setNav({ hardwareConcurrency: 4, deviceMemory: 2 });
applyPerformanceTier();
eq(attributes.get("data-perf"), "minimal", "a minimal one carries data-perf=\"minimal\"");
setNav({ deviceMemory: 2 });
applyPerformanceTier();
eq(attributes.get("data-perf"), "balanced", "and a balanced one carries data-perf=\"balanced\"");
eq(attributes.has("data-animations"), false, "the tier never touches the animations attribute: motion is the user's switch");

// --- gates stay separate ---------------------------------------------------
reset();
setNav({ deviceMemory: 2 });
eq(allowsExpensiveEffects(), false, "balanced devices skip the expensive effects");
eq(canSpeculate(), true, "but keep speculative work");
setNav({ hardwareConcurrency: 4, deviceMemory: 2 });
eq(allowsExpensiveEffects(), false, "minimal devices skip the expensive effects");
eq(canSpeculate(), false, "and drop speculative work");

// --- subscribing -----------------------------------------------------------
reset();
setNav({ hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120" });
let fired = 0;
const unsubscribe = subscribeLowPowerMode(() => { fired += 1; });
listeners.get("osler-low-power-changed")();
eq(fired, 1, "the low-power event reaches the subscriber");
listeners.get("storage")({ key: "osler-low-power-mode" });
eq(fired, 2, "and so does a storage change for that key");
listeners.get("storage")({ key: "some-other-key" });
eq(fired, 2, "while an unrelated storage change does not");
unsubscribe();
eq(listeners.has("osler-low-power-changed"), false, "unsubscribing removes the event listener");
eq(listeners.has("storage"), false, "and the storage listener");

// Storage that refuses to work must not break the tier check.
const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
const good = win.localStorage;
win.localStorage = throwing;
globalThis.localStorage = throwing;
let threw = null;
try {
  eq(isLowPowerModeEnabled(), false, "denied storage reads as low power off");
  setLowPowerModeEnabled(true);
} catch (error) {
  threw = error;
}
eq(threw, null, "and setting it never throws out of the toggle");

// A refused write used to leave the switch and the tier disagreeing: nothing
// was stored, so the reader said off while Settings showed it on. The choice
// now applies for the session and the setter reports that it did not persist,
// which is what the Settings row warns about.
reset();
setNav({ hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120" });
eq(attributes.has("data-perf"), false, "a capable device with low power off carries no flag");
const persisted = setLowPowerModeEnabled(true);
eq(persisted, false, "a refused write reports that nothing was persisted");
eq(isLowPowerModeEnabled(), true, "while the choice still applies for this session");
eq(attributes.get("data-perf"), "minimal", "so the minimal tier is on and the user sees what they asked for");
eq(getPerformanceTier(), "minimal", "and the tier reads it back");

// A reload starts from storage again, which is exactly what the row warns.
delete requireBundle.cache[requireBundle.resolve("../out/.performance.cjs")];
const reloaded = requireBundle("../out/.performance.cjs");
eq(reloaded.isLowPowerModeEnabled(), false, "and a reloaded page is back to the stored value");

win.localStorage = good;
globalThis.localStorage = good;

if (failures.length) {
  console.error(`test:performance-tier - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:performance-tier - ok");
