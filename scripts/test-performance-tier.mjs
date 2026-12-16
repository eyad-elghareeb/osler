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
  subscribeLowPowerMode, applyPerformanceTier,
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
eq(getPerformanceTier(), "standard", "with no navigator the device is treated as standard");
setNav({});

// --- a plain capable device ------------------------------------------------
reset();
setNav({ hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120", maxTouchPoints: 0 });
eq(getPerformanceTier(), "standard", "eight cores and 8GB is a standard device");
eq(isConstrainedDevice(), false, "and isConstrainedDevice agrees");

// --- hardware --------------------------------------------------------------
reset();
setNav({ hardwareConcurrency: 4 });
eq(getPerformanceTier(), "constrained", "four cores counts as constrained");
setNav({ hardwareConcurrency: 5 });
eq(getPerformanceTier(), "standard", "five cores does not");
setNav({ deviceMemory: 2 });
eq(getPerformanceTier(), "constrained", "2GB of memory counts as constrained");
setNav({ deviceMemory: 3 });
eq(getPerformanceTier(), "standard", "3GB does not");
setNav({ hardwareConcurrency: 8, deviceMemory: 1 });
eq(getPerformanceTier(), "constrained", "and either signal on its own is enough");
setNav({});
eq(getPerformanceTier(), "standard", "a browser that reports neither is left standard");

// --- network ---------------------------------------------------------------
reset();
setNav({ saveData: undefined, connection: { saveData: true } });
eq(getPerformanceTier(), "constrained", "Data Saver on counts as constrained");
setNav({ connection: { effectiveType: "slow-2g" } });
eq(getPerformanceTier(), "constrained", "a slow-2g connection counts as constrained");
setNav({ connection: { effectiveType: "2g" } });
eq(getPerformanceTier(), "constrained", "and so does 2g");
setNav({ connection: { effectiveType: "3g" } });
eq(getPerformanceTier(), "standard", "3g is left alone");
setNav({ connection: { saveData: false, effectiveType: "4g" } });
eq(getPerformanceTier(), "standard", "and a fast connection with Data Saver off is standard");

// --- Android tablets -------------------------------------------------------
// A tablet is Android, touch-capable, and at least 600px on its short side.
reset();
win.innerWidth = 800;
win.innerHeight = 1280;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "standard", "an unknown Android tablet with modern hardware keeps the standard tier");

setNav({ hardwareConcurrency: 4, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "constrained", "a four-core Android tablet is constrained");
setNav({ hardwareConcurrency: 8, deviceMemory: 2, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "constrained", "and so is a 2GB one");

// The known low-end model is constrained even when its numbers look fine,
// because its numbers are what the reports were about.
reset();
win.innerWidth = 800;
win.innerHeight = 1280;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T585 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "constrained", "the known low-end Galaxy Tab A is constrained on the model name alone");

// The known model is what isolates the tablet rule: its hardware reports as
// capable, so only the model name can put it in the constrained tier.
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T585 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "standard", "the same model without touch points is not treated as a tablet");
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T580 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "constrained", "the other build of the same model is caught too");
reset();
win.innerWidth = 500;
win.innerHeight = 900;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T585 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "standard", "and a window under 600px on its short side is not a tablet even on that model");

// A different Samsung tablet with the same capable hardware stays standard:
// the rule names one model family, not every Android tablet.
reset();
win.innerWidth = 800;
win.innerHeight = 1280;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-T500 Build/TP1A) Chrome/120" });
eq(getPerformanceTier(), "standard", "another Android tablet model is not swept in");

// The same size on a non-Android browser is a desktop window, not a tablet.
reset();
win.innerWidth = 800;
win.innerHeight = 1280;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0, userAgent: "Mozilla/5.0 (Macintosh) Safari/605" });
eq(getPerformanceTier(), "standard", "a small desktop window is not a tablet");

// A phone is small even when it is Android and touch-capable.
reset();
win.innerWidth = 390;
win.innerHeight = 844;
setNav({ hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "standard", "an Android phone is not a tablet, so its hardware decides");

reset();
win.innerWidth = 390;
win.innerHeight = 844;
setNav({ hardwareConcurrency: 4, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120" });
eq(getPerformanceTier(), "constrained", "and a four-core Android phone is constrained on its cores");

// --- low power mode --------------------------------------------------------
reset();
setNav({ hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120" });
eq(isLowPowerModeEnabled(), false, "low power mode is off by default");
store.set("osler-low-power-mode", "true");
eq(isLowPowerModeEnabled(), true, "and is read from storage");
eq(getPerformanceTier(), "constrained", "low power mode forces the constrained tier on capable hardware");
store.set("osler-low-power-mode", "false");
eq(isLowPowerModeEnabled(), false, "only the exact string true counts as on");
eq(getPerformanceTier(), "standard", "so anything else leaves the tier alone");

reset();
setLowPowerModeEnabled(true);
eq(store.get("osler-low-power-mode"), "true", "turning low power mode on stores it");
eq(attributes.get("data-perf"), "low", "and stamps <html data-perf=\"low\"> for CSS");
eq(dispatched, ["osler-low-power-changed"], "and announces the change");
setLowPowerModeEnabled(false);
eq(store.has("osler-low-power-mode"), false, "turning it off removes the stored value");
eq(attributes.has("data-perf"), false, "and clears the flag");

// --- the tier flag ---------------------------------------------------------
reset();
setNav({ hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120" });
applyPerformanceTier();
eq(attributes.has("data-perf"), false, "a standard device carries no flag");
setNav({ hardwareConcurrency: 4 });
applyPerformanceTier();
eq(attributes.get("data-perf"), "low", "a constrained one carries data-perf=\"low\"");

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
eq(attributes.get("data-perf"), "low", "so the constrained tier is on and the user sees what they asked for");
eq(getPerformanceTier(), "constrained", "and the tier reads it back");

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
