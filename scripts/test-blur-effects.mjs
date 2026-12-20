#!/usr/bin/env node
/**
 * Blur effects preference: `npm run test:blur-effects`.
 *
 * `native/blur-effects.ts` decides whether frosted surfaces render, and every
 * failure is silent: a preference that never persists comes back off after a
 * reload, a flag never mirrored onto <html> leaves blur on for a user who
 * turned it off, and a missing event leaves every open surface frosted until
 * the next navigation.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/native/blur-effects.ts", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src", "--outfile=out/.blur-effects.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { isBlurEffectsEnabled, isBlurActive, applyBlurEffectsFlag, setBlurEffectsEnabled } = requireBundle("../out/.blur-effects.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

// --- a small window --------------------------------------------------------
const store = new Map();
let stored = [];
const makeWindow = (options = {}) => {
  const events = [];
  return {
    events,
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => {
        if (options.throwOnWrite) throw new Error("quota");
        stored.push([key, value]);
        store.set(key, value);
      },
    },
    dispatchEvent: (event) => { events.push(event.type); return true; },
  };
};
const root = { attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } };
globalThis.document = { documentElement: root };
const setWindow = (value) => Object.defineProperty(globalThis, "window", { value, configurable: true, writable: true });

// --- reading the preference ------------------------------------------------
Object.defineProperty(globalThis, "window", { value: undefined, configurable: true, writable: true });
delete globalThis.window;
eq(isBlurEffectsEnabled(), false, "without a window blur is off");

setWindow(makeWindow());
store.clear();
eq(isBlurEffectsEnabled(), false, "an unset preference is off, the documented default");
store.set("osler-blur-effects-enabled", "true");
eq(isBlurEffectsEnabled(), true, "a stored true is on");
store.set("osler-blur-effects-enabled", "false");
eq(isBlurEffectsEnabled(), false, "a stored false is off");
store.set("osler-blur-effects-enabled", "1");
eq(isBlurEffectsEnabled(), false, "anything but the exact stored true reads as off");

// A browser that refuses storage must not throw into the render path.
setWindow({ localStorage: { getItem: () => { throw new Error("blocked"); } } });
eq(isBlurEffectsEnabled(), false, "a throwing storage read reads as off");

// --- the tier holds blur off without touching the preference --------------
// The switch writes what the user asked for; the minimal tier decides what the
// surfaces do. A preference that is lost when the tier overrides it would come
// back off when the device stops being minimal, so both halves are asserted.
const withNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
setWindow(makeWindow());
store.clear();
store.set("osler-blur-effects-enabled", "true");
withNavigator({ userAgent: "Mozilla/5.0 Chrome/120", deviceMemory: 8, hardwareConcurrency: 8, maxTouchPoints: 0 });
eq(isBlurActive(), true, "on a full-tier device the preference is what the surfaces do");
withNavigator({ userAgent: "Mozilla/5.0 Chrome/120", deviceMemory: 1, hardwareConcurrency: 2, maxTouchPoints: 0 });
eq(isBlurActive(), false, "on a minimal-tier device blur is held off even though it was asked for");
eq(isBlurEffectsEnabled(), true, "and the preference is still stored as true");
root.attributes = {};
applyBlurEffectsFlag(isBlurEffectsEnabled());
eq(root.attributes["data-blur"], "off", "the flag follows the tier, not the preference");
eq(store.get("osler-blur-effects-enabled"), "true", "and nothing rewrote the stored preference");
// Back to a full-tier device: the cases below assert the flag mirrors the
// preference, and they must not inherit the minimal tier from above.
withNavigator({ userAgent: "Mozilla/5.0 Chrome/120", deviceMemory: 8, hardwareConcurrency: 8, maxTouchPoints: 0 });

// --- the flag --------------------------------------------------------------
root.attributes = {};
applyBlurEffectsFlag(true);
eq(root.attributes["data-blur"], "on", "the flag mirrors on");
applyBlurEffectsFlag(false);
eq(root.attributes["data-blur"], "off", "and off");

// --- writing the preference ------------------------------------------------
store.clear();
stored = [];
const win = makeWindow();
setWindow(win);
setBlurEffectsEnabled(true);
eq(stored, [["osler-blur-effects-enabled", "true"]], "the preference is stored as the string true");
eq(root.attributes["data-blur"], "on", "the flag is applied in the same call");
eq(win.events, ["osler-blur-changed"], "and every listener is told");

setBlurEffectsEnabled(false);
eq(stored[stored.length - 1], ["osler-blur-effects-enabled", "false"], "turning it off stores false");
eq(root.attributes["data-blur"], "off", "and flags the document off");
eq(win.events, ["osler-blur-changed", "osler-blur-changed"], "with a second event");

// A storage write that throws must still apply the flag and notify, or the
// switch in Settings would look stuck.
root.attributes = {};
const failing = makeWindow({ throwOnWrite: true });
setWindow(failing);
const persisted = setBlurEffectsEnabled(true);
eq(root.attributes["data-blur"], "on", "a failed write still applies the flag");
eq(failing.events, ["osler-blur-changed"], "and still notifies listeners");
eq(persisted, false, "and reports that nothing was persisted");
eq(isBlurEffectsEnabled(), true, "so the switch and the preference agree for this session");

// Without a window there is nothing to store or notify, and it must not throw.
Object.defineProperty(globalThis, "window", { value: undefined, configurable: true, writable: true });
delete globalThis.window;
let threw = null;
try { setBlurEffectsEnabled(true); } catch (error) { threw = error; }
eq(threw, null, "setting without a window does not throw");

if (failures.length) {
  console.error(`test:blur-effects - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:blur-effects - ok");
