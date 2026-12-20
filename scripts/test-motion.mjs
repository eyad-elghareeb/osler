#!/usr/bin/env node
/**
 * Motion tokens, variants and the animations toggle: `npm run test:motion`.
 *
 * `src/lib/osler/motion.ts` is the single source of every animation in the
 * app. Nothing here throws when it drifts: a duration over the 0.3s rule, a
 * spring that overshoots when its comment promises a critically damped
 * settle, a variant whose transition stops reading the tokens, or a user's
 * "animations off" that the toggle fails to persist all look fine in code and
 * wrong on the phone.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/motion.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.motion.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

// A browser stub: storage, <html> attributes, and a window that records the
// events it is asked to dispatch.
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
const nav = { hardwareConcurrency: 8, deviceMemory: 8, userAgent: "", maxTouchPoints: 0 };
globalThis.window = win;
globalThis.document = doc;
globalThis.localStorage = win.localStorage;
Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });

const motion = requireBundle("../out/.motion.cjs");
const {
  MOTION_DURATION, MOTION_EASE, MOTION_EASE_CSS, MOTION_SPRING, MOTION_TRANSITION,
  fadeUp, fadeSlideStart, fadeSlideEnd, fade, scaleIn,
  staggerContainer, staggerContainerSlow, staggerContainerFlat,
  listItemEnter, disclosureVariants, pressFeedback, pageEnter,
  springSnappy, springSoft, springPop, easeOut, easeOutSlow, tabIndicator,
  stackedPanelEnter, carouselSlide,
  isAnimationsEnabled, setAnimationsEnabled, applyAnimationsFlag,
} = motion;

// --- duration tokens -------------------------------------------------------
const durations = Object.entries(MOTION_DURATION);
eq(durations.map(([key]) => key), ["fast", "quick", "base", "normal", "slow"], "the duration scale has its five steps");
for (const [key, value] of durations) {
  ok(typeof value === "number" && value > 0, `"${key}" is a positive number of seconds`);
  ok(value <= 0.3, `"${key}" stays inside the 0.3s rule (got ${value})`);
}
eq(durations.map(([, v]) => v).every((v, i, all) => i === 0 || v > all[i - 1]), true, "the scale rises from fast to slow");

// --- easing ----------------------------------------------------------------
eq(MOTION_EASE.standard.length, 4, "the easing curve is a four-value cubic-bezier");
const [x1, y1, x2, y2] = MOTION_EASE.standard;
ok(x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1, "both control-point x values stay inside [0, 1]");
ok(Number.isFinite(y1) && Number.isFinite(y2), "both control-point y values are finite");
eq(MOTION_EASE_CSS, `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`, "the CSS string matches the curve it is built from");
eq(MOTION_EASE_CSS.startsWith("cubic-bezier(") && MOTION_EASE_CSS.endsWith(")"), true, "and is a usable cubic-bezier() value");

// --- springs ---------------------------------------------------------------
const zeta = (spring) => spring.damping / (2 * Math.sqrt(spring.stiffness));
for (const [key, spring] of Object.entries(MOTION_SPRING)) {
  eq(spring.type, "spring", `"${key}" is a spring`);
  ok(spring.stiffness > 0 && spring.damping > 0, `"${key}" has a positive stiffness and damping`);
}
// The comments promise these three settle with no overshoot (zeta ~1.0), and
// that promise is load-bearing: an overshoot paints over the question column
// or flashes blank space between pages.
for (const key of ["push", "pager", "proxReveal"]) {
  const z = zeta(MOTION_SPRING[key]);
  ok(z >= 0.85 && z <= 1.05, `"${key}" is critically damped as documented (zeta ${z.toFixed(2)})`);
}
// And these three are meant to bounce, so they must stay under-damped.
for (const key of ["snappy", "soft", "pop"]) {
  ok(zeta(MOTION_SPRING[key]) < 0.85, `"${key}" keeps its bounce (zeta ${zeta(MOTION_SPRING[key]).toFixed(2)})`);
}
ok(MOTION_SPRING.pop.stiffness > MOTION_SPRING.soft.stiffness, "pop is stiffer than soft, so it enters faster");

// --- transitions read the tokens -------------------------------------------
for (const key of ["fast", "quick", "base", "normal", "slow"]) {
  eq(MOTION_TRANSITION[key].duration, MOTION_DURATION[key], `the "${key}" transition uses the "${key}" duration`);
  eq(MOTION_TRANSITION[key].ease, MOTION_EASE.standard, `the "${key}" transition uses the one shared curve`);
}
eq(MOTION_TRANSITION.collapseBar.height, MOTION_TRANSITION.quick, "the collapsing bar moves its height on the quick transition");
eq(MOTION_TRANSITION.collapseBar.opacity, MOTION_TRANSITION.fast, "and finishes its fade earlier than its height");

eq(springSnappy, MOTION_SPRING.snappy, "the exported snappy spring is the token itself");
eq(springSoft, MOTION_SPRING.soft, "the exported soft spring is the token itself");
eq(springPop, MOTION_SPRING.pop, "the exported pop spring is the token itself");
eq(easeOut, MOTION_TRANSITION.normal, "easeOut is the normal transition");
eq(easeOutSlow, MOTION_TRANSITION.slow, "easeOutSlow is the slow transition");
eq(tabIndicator, MOTION_SPRING.snappy, "the tab indicator rides the snappy spring");

// --- enter variants --------------------------------------------------------
const enters = { fadeUp, fadeSlideStart, fadeSlideEnd, fade, scaleIn, listItemEnter };
for (const [name, variants] of Object.entries(enters)) {
  ok("hidden" in variants && "visible" in variants, `${name} has both a hidden and a visible state`);
  eq(variants.hidden.opacity, 0, `${name} starts transparent`);
  eq(variants.visible.opacity, 1, `${name} ends opaque`);
}
eq([fadeUp.hidden.y, fadeUp.visible.y], [8, 0], "fadeUp lifts 8px into place");
eq([listItemEnter.hidden.y, listItemEnter.visible.y], [4, 0], "listItemEnter lifts only 4px, so a grid reads as one sweep");
eq([fadeSlideStart.hidden.x, fadeSlideStart.visible.x], [-12, 0], "fadeSlideStart comes from the inline-start side");
eq([fadeSlideEnd.hidden.x, fadeSlideEnd.visible.x], [12, 0], "fadeSlideEnd comes from the inline-end side");
eq([scaleIn.hidden.scale, scaleIn.visible.scale], [0.96, 1], "scaleIn grows from 96%");
eq(fade.hidden.x, undefined, "fade moves nothing");

// --- stagger containers ----------------------------------------------------
eq(staggerContainer.visible.transition.staggerChildren, 0.04, "the standard stagger is 0.04s per child");
eq(staggerContainer.visible.transition.delayChildren, 0.02, "and starts after 0.02s");
eq(staggerContainerSlow.visible.transition.staggerChildren, 0.08, "the hero stagger is twice the standard one");
ok(staggerContainerSlow.visible.transition.delayChildren > staggerContainer.visible.transition.delayChildren, "and starts later");
eq([staggerContainerFlat.visible.transition.staggerChildren, staggerContainerFlat.visible.transition.delayChildren], [0, 0], "the flat container adds no stagger at all, so a large grid lands in one sweep");
eq(Object.keys(staggerContainer.hidden).length, 0, "a stagger container styles nothing itself");

// --- disclosure, press, page ----------------------------------------------
eq(disclosureVariants.visible.transition, MOTION_TRANSITION.normal, "a disclosure opens on the normal transition");
eq(disclosureVariants.exit.transition, MOTION_TRANSITION.quick, "and closes on the quick one, so it feels responsive");
eq([disclosureVariants.hidden.height, disclosureVariants.visible.height], [0, "auto"], "the disclosure animates height from 0 to auto");
eq(pressFeedback.press.transition, MOTION_TRANSITION.fast, "press feedback uses the fastest transition");
ok(pressFeedback.press.scale < 1 && pressFeedback.rest.scale === 1, "press shrinks the element and release restores it");
eq(pageEnter.animate.transition, MOTION_TRANSITION.normal, "a page enters on the normal transition");
eq(pageEnter.exit.transition, MOTION_TRANSITION.quick, "and leaves faster than it arrived");
eq([pageEnter.initial.y, pageEnter.exit.y], [6, -6], "the page rises in and lifts out");

// --- stacked panel ---------------------------------------------------------
const panel = stackedPanelEnter();
eq([panel.initial.y, panel.initial.x], [16, undefined], "a stacked panel defaults to the bottom edge");
eq([panel.initial.opacity, panel.animate.opacity], [0, 1], "it fades in");
eq([panel.animate.x, panel.animate.y], [0, 0], "and settles at the origin whichever edge it came from");
eq(stackedPanelEnter("top").initial.y, -16, "the top edge slides down");
eq(stackedPanelEnter("start").initial.x, -16, "the start edge slides in from the inline start");
eq(stackedPanelEnter("end").initial.x, 16, "the end edge slides in from the inline end");
eq(panel.exit.transition, MOTION_TRANSITION.quick, "it leaves on the quick transition");
eq(panel.transition, MOTION_TRANSITION.normal, "and enters on the normal one");

// --- carousel --------------------------------------------------------------
const next = carouselSlide("next", false);
const prev = carouselSlide("prev", false);
const nextRtl = carouselSlide("next", true);
eq([next.initial.x, next.exit.x], [80, -80], "going forward, the next card enters from the end side");
eq([prev.initial.x, prev.exit.x], [-80, 80], "going back, it enters from the start side");
eq([nextRtl.initial.x, nextRtl.exit.x], [-80, 80], "in a right-to-left layout the direction flips");
eq([next.initial.scale, next.animate.scale, next.exit.scale], [0.92, 1, 0.92], "cards scale in and out");
eq(next.transition, MOTION_SPRING.snappy, "the carousel rides the snappy spring");
eq([next.animate.x, next.animate.opacity], [0, 1], "the incoming card settles at the origin, opaque");

// --- the animations toggle -------------------------------------------------
eq(isAnimationsEnabled(), true, "animations are on by default");
applyAnimationsFlag(false);
eq(attributes.get("data-animations"), "off", "the flag reaches <html> so CSS transitions can react");
applyAnimationsFlag(true);
eq(attributes.has("data-animations"), false, "and is removed when animations are on");

setAnimationsEnabled(false);
eq(store.get("osler-animations-enabled"), "false", "turning animations off is persisted");
eq(attributes.get("data-animations"), "off", "and applied to <html> in the same call");
eq(dispatched, ["osler-animations-changed"], "and announced to the app");
eq(isAnimationsEnabled(), false, "so the setting reads back as off");
setAnimationsEnabled(true);
// Explicit in both directions: "the user turned motion on" has to be
// distinguishable from "nobody has chosen yet", because only the second
// follows the device tier. An absent key is the second case.
eq(store.get("osler-animations-enabled"), "true", "turning them back on stores true, rather than removing the key");
eq(attributes.has("data-animations"), false, "and clears the flag");
eq(isAnimationsEnabled(), true, "so the setting reads back as on");

// Every tier animates. The tier decides which effects a device can afford
// (blur, snapshots, shadows), not whether the interface moves at all, so a
// device the detector calls minimal still reports animations on until the
// user says otherwise.
globalThis.navigator.hardwareConcurrency = 4;
globalThis.navigator.deviceMemory = 2;
eq(isAnimationsEnabled(), true, "a minimal-tier device still animates");
setAnimationsEnabled(false);
eq(attributes.get("data-animations"), "off", "and the user can still turn motion off on it");
setAnimationsEnabled(true);
eq(attributes.has("data-animations"), false, "and back on");
globalThis.navigator.deviceMemory = 8;
store.set("osler-low-power-mode", "true");
eq(isAnimationsEnabled(), true, "low power mode is a tier, not a motion kill switch");
store.delete("osler-low-power-mode");
eq(isAnimationsEnabled(), true, "and motion stays on when it is turned off again");

// A storage-disabled context must not break Settings.
const throwingStore = {
  getItem: () => { throw new Error("denied"); },
  setItem: () => { throw new Error("denied"); },
  removeItem: () => { throw new Error("denied"); },
};
const goodStore = win.localStorage;
globalThis.localStorage = throwingStore;
win.localStorage = throwingStore;
let threw = null;
let persisted = null;
try {
  persisted = setAnimationsEnabled(false);
  // The switch used to move and then disagree with every reader, because
  // nothing was stored and the reader only ever looked at storage. The choice
  // applies for the session now, and the setter reports that it did not stick.
  eq(isAnimationsEnabled(), false, "with storage denied the choice still applies for this session");
} catch (error) {
  threw = error;
}
eq(threw, null, "a denied storage never throws out of the toggle");
eq(persisted, false, "and the toggle reports that nothing was persisted");

// A reload starts from storage, which is what the Settings row warns about.
delete requireBundle.cache[requireBundle.resolve("../out/.motion.cjs")];
const reloaded = requireBundle("../out/.motion.cjs");
eq(reloaded.isAnimationsEnabled(), true, "and a reloaded page is back to animations on");
globalThis.localStorage = goodStore;
win.localStorage = goodStore;

// Server rendering: no window at all.
delete globalThis.window;
eq(isAnimationsEnabled(), true, "with no window animations report as on");
let serverThrew = null;
try {
  setAnimationsEnabled(false);
} catch (error) {
  serverThrew = error;
}
eq(serverThrew, null, "and the toggle is a no-op instead of a crash");

if (failures.length) {
  console.error(`test:motion - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:motion - ok");
