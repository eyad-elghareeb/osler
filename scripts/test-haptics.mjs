#!/usr/bin/env node
/**
 * Haptics gate and pattern table: `npm run test:haptics`.
 *
 * `src/lib/osler/native/haptics.ts` decides whether a vibration ever reaches
 * the phone. Every gate is silent: a pattern that is too short for the motor is
 * ignored on most Android devices, a stored "off" preference that is not read
 * buzzes a user who turned haptics off, and a reduced-motion user still feels
 * every tap. None of it throws, so nothing shows up without a test.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/native/haptics.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.haptics.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// A minimal browser: a localStorage, a vibrate recorder, and a
// prefers-reduced-motion query whose change handler we can fire.
function makeEnv({ stored = null, reduce = false, withVibrate = true, throwOnVibrate = false, log = null } = {}) {
  const vibrated = [];
  const store = new Map(stored === null ? [] : [["osler-haptics-enabled", stored]]);
  const listeners = [];
  const mq = {
    matches: reduce,
    addEventListener: (_type, handler) => listeners.push(handler),
  };
  const win = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
    },
    matchMedia: () => mq,
  };
  const nav = {
    vibrate: withVibrate
      ? (pattern) => {
          vibrated.push(pattern);
          if (log) log.push("vibrate");
          if (throwOnVibrate) throw new Error("no focus");
          return true;
        }
      : undefined,
  };
  globalThis.window = win;
  // Node exposes its own `navigator`, so replace it rather than assign to it.
  Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });
  return { vibrated, store, listeners, mq };
}

const env = makeEnv();
const haptics = requireBundle("../out/.haptics.cjs");
const { HAPTIC_PATTERNS, haptic, withHaptic, pressHaptic, setHapticsEnabled, isHapticsEnabled } = haptics;

// --- the pattern table -----------------------------------------------------
const names = Object.keys(HAPTIC_PATTERNS).sort();
eq(names, ["error", "heavy", "light", "medium", "press", "selection", "success", "tick", "warning"], "every named pattern is in the table");
for (const [name, pattern] of Object.entries(HAPTIC_PATTERNS)) {
  const pulses = Array.isArray(pattern) ? pattern : [pattern];
  eq(pulses.every((ms) => Number.isInteger(ms) && ms >= 15), true, `every pulse in "${name}" is a whole number of at least 15ms`);
  eq(pulses.length % 2 === 1, true, `"${name}" starts and ends with a pulse rather than a pause`);
}

// --- the gates -------------------------------------------------------------
eq(isHapticsEnabled(), true, "haptics default to enabled when the browser can vibrate and nothing is stored");

haptic();
eq(env.vibrated, [HAPTIC_PATTERNS.light], "a bare call uses the light pattern");

haptic("error");
eq(env.vibrated[1], HAPTIC_PATTERNS.error, "a named call passes that pattern's own value");

pressHaptic();
eq(env.vibrated[2], HAPTIC_PATTERNS.press, "pressHaptic uses the press pattern");

// The user's setting wins and is remembered.
setHapticsEnabled(false);
eq(env.store.get("osler-haptics-enabled"), "false", "turning haptics off is written to storage");
eq(isHapticsEnabled(), false, "and reads back as off");
haptic("medium");
eq(env.vibrated.length, 3, "a disabled call never vibrates");
setHapticsEnabled(true);
haptic("medium");
eq(env.vibrated[3], HAPTIC_PATTERNS.medium, "re-enabling lets the next call through");

// The OS reduced-motion change is followed while the app runs.
eq(env.listeners.length, 1, "the module subscribes to the reduced-motion query once");
env.listeners[0]({ matches: true });
haptic("heavy");
eq(env.vibrated.length, 4, "reduced motion suppresses haptics");
env.listeners[0]({ matches: false });
haptic("heavy");
eq(env.vibrated.length, 5, "and turning it back off restores them");

// A browser with no Vibration API, and one that throws, both stay silent.
const before = env.vibrated.length;
delete globalThis.navigator.vibrate;
haptic("success");
eq(env.vibrated.length, before, "a browser with no vibration support does nothing");

// A browser that throws from vibrate (a cross-origin iframe) must not take the
// caller down with it.
const throwingEnv = makeEnv({ throwOnVibrate: true });
const throwingCopy = "out/.haptics-throw.cjs";
fs.copyFileSync("out/.haptics.cjs", throwingCopy);
const throwingModule = requireBundle(path.resolve(throwingCopy));
let threw = null;
try {
  throwingModule.haptic("warning");
} catch (error) {
  threw = error;
}
eq(threw, null, "a throwing vibrate is swallowed");
eq(throwingEnv.vibrated, [HAPTIC_PATTERNS.warning], "and the pattern was still attempted");

// Before the first user activation Chrome blocks vibrate and logs a
// console error; the wrapper must not even attempt it (QC round 2).
const inactiveEnv = makeEnv();
globalThis.navigator.userActivation = { hasBeenActive: false };
const inactiveCopy = "out/.haptics-inactive.cjs";
fs.copyFileSync("out/.haptics.cjs", inactiveCopy);
const inactiveModule = requireBundle(path.resolve(inactiveCopy));
inactiveModule.haptic("light");
eq(inactiveEnv.vibrated, [], "no vibrate attempt before the first user activation");
globalThis.navigator.userActivation = { hasBeenActive: true };
inactiveModule.haptic("light");
eq(inactiveEnv.vibrated, [HAPTIC_PATTERNS.light], "and the same call lands once the frame has been activated");

// --- withHaptic ------------------------------------------------------------
const order = [];
const wrapped = makeEnv({ log: order });
const wrappedModule = requireBundle("../out/.haptics.cjs");
const seen = [];
const handler = wrappedModule.withHaptic("medium", (a, b) => {
  order.push("handler");
  seen.push([a, b]);
  return a + b;
});
eq(typeof handler, "function", "withHaptic returns a callable handler");
eq(handler(2, 3), 5, "the wrapped function's return value comes back");
eq(seen, [[2, 3]], "and it receives the call's arguments");
eq(wrapped.vibrated, [HAPTIC_PATTERNS.medium], "the pattern fires once per call");
eq(order, ["vibrate", "handler"], "the pattern fires before the handler runs");

// --- a second load reads the stored preference and reduced motion ----------
const offEnv = makeEnv({ stored: "false" });
const offCopy = "out/.haptics-off.cjs";
fs.copyFileSync("out/.haptics.cjs", offCopy);
const offModule = requireBundle(path.resolve(offCopy));
eq(offModule.isHapticsEnabled(), false, "a stored off preference is read at load");
offModule.haptic("light");
eq(offEnv.vibrated, [], "and suppresses the vibration");

const reduceEnv = makeEnv({ reduce: true });
const reduceCopy = "out/.haptics-reduce.cjs";
fs.copyFileSync("out/.haptics.cjs", reduceCopy);
const reduceModule = requireBundle(path.resolve(reduceCopy));
reduceModule.haptic("light");
eq(reduceEnv.vibrated, [], "reduced motion at load suppresses the vibration");

const noVibrateEnv = makeEnv({ withVibrate: false });
const noVibrateCopy = "out/.haptics-novibrate.cjs";
fs.copyFileSync("out/.haptics.cjs", noVibrateCopy);
const noVibrateModule = requireBundle(path.resolve(noVibrateCopy));
eq(noVibrateModule.isHapticsEnabled(), false, "with no Vibration API haptics default to off");

if (failures.length) {
  console.error(`test:haptics - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:haptics - ok");
