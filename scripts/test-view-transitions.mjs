#!/usr/bin/env node
/**
 * View transition gating, the transition lifecycle and the nav stack:
 * `npm run test:view-transitions`.
 *
 * `src/lib/osler/native/view-transitions.ts` decides whether a navigation
 * gets a snapshot transition, a CSS fallback or an instant swap, and it owns
 * the in-flight guard and the `<html>` attributes that CSS keys off. Every
 * one of those decisions is silent when it drifts: a Firefox user gets torn
 * frames, a reduced-motion user gets the animation they turned off, a leaked
 * `data-vt-direction` slides the next navigation the wrong way, and a lost
 * in-flight guard pays a full-page snapshot on every rapid tap.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/native/view-transitions.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.view-transitions.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };
const flush = () => new Promise((resolve) => setImmediate(resolve));

// --- the browser stub ------------------------------------------------------
const store = new Map();
const attributes = new Map();
const windowListeners = new Map();
let reduceMotion = false;
let startViewTransitionCalls = 0;
let finishedControl = null;

const rafQueue = [];
let rafId = 0;
globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); rafId += 1; return rafId; };
globalThis.cancelAnimationFrame = (id) => { rafQueue.length = 0; void id; };
const runFrame = () => { const fn = rafQueue.shift(); if (fn) fn(0); };

const doc = {
  visibilityState: "visible",
  documentElement: {
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
  },
  startViewTransition: null,
};
const win = {
  location: { pathname: "/a", search: "" },
  innerWidth: 1024,
  innerHeight: 768,
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  },
  matchMedia: () => ({ matches: reduceMotion }),
  addEventListener: (type, fn) => { windowListeners.set(type, fn); },
  removeEventListener: (type) => { windowListeners.delete(type); },
};
const nav = { hardwareConcurrency: 8, deviceMemory: 8, userAgent: "Mozilla/5.0 Chrome/120", maxTouchPoints: 0 };
globalThis.window = win;
globalThis.document = doc;
globalThis.localStorage = win.localStorage;
Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });

const vt = requireBundle("../out/.view-transitions.cjs");
const {
  isViewTransitionsSupported, wantsFallbackTransition, initViewTransitionFlags, withViewTransition,
  waitForRouteChange, pushNavHistory, popNavHistory, resetNavHistory, peekNavHistory,
} = vt;

const installTransition = () => {
  doc.startViewTransition = (cb) => {
    startViewTransitionCalls += 1;
    const finished = new Promise((resolve) => { finishedControl = resolve; });
    const done = cb();
    return {
      updateCallbackDone: Promise.resolve(done).then(() => {}),
      ready: Promise.resolve(),
      finished,
    };
  };
};
const removeTransition = () => { doc.startViewTransition = null; };
/** Let the fake transition finish, so the in-flight guard is released the way
 * a real one releases it. A transition that never settles is a separate test
 * below, and it is the reason the runtime has a watchdog. */
const settleTransition = async () => {
  finishedControl?.();
  finishedControl = null;
  await flush();
};

// --- support detection -----------------------------------------------------
removeTransition();
eq(isViewTransitionsSupported(), false, "a browser without the API is reported unsupported");
installTransition();
eq(isViewTransitionsSupported(), true, "a browser with startViewTransition is reported supported");

// --- fallback gating -------------------------------------------------------
attributes.clear();
store.clear();
reduceMotion = false;
nav.userAgent = "Mozilla/5.0 Chrome/120";
installTransition();
eq(wantsFallbackTransition(), false, "a Chrome user with the API and motion on needs no fallback");

nav.userAgent = "Mozilla/5.0 Firefox/121";
eq(wantsFallbackTransition(), true, "Firefox gets the CSS fallback, because its snapshots tear");
nav.userAgent = "Mozilla/5.0 FxiOS/121";
eq(wantsFallbackTransition(), true, "and so does Firefox on iOS");

nav.userAgent = "Mozilla/5.0 Chrome/120";
removeTransition();
eq(wantsFallbackTransition(), true, "a browser without the API gets the fallback");
installTransition();

reduceMotion = true;
eq(wantsFallbackTransition(), false, "reduced motion means no animation at all, not a fallback");
reduceMotion = false;

store.set("osler-animations-enabled", "false");
eq(wantsFallbackTransition(), false, "the animations toggle kills the fallback too");
store.clear();

// The tier comes from device signals now, so the harness stubs the signals the
// detector actually reads instead of an attribute nothing consults any more.
nav.hardwareConcurrency = 4;
nav.deviceMemory = 2;
eq(wantsFallbackTransition(), true, "a minimal-tier device gets the fallback rather than a janking snapshot");
nav.hardwareConcurrency = 8;
nav.deviceMemory = 2;
eq(wantsFallbackTransition(), true, "and so does a balanced-tier one, which has motion but no snapshots");
nav.deviceMemory = 8;
eq(wantsFallbackTransition(), false, "a full-tier device needs no fallback");

nav.userAgent = "Mozilla/5.0 Firefox/121";
reduceMotion = true;
eq(wantsFallbackTransition(), false, "reduced motion beats the fallback even on the engine that needs one");
reduceMotion = false;
nav.userAgent = "Mozilla/5.0 Chrome/120";

eq(wantsFallbackTransition(), false, "and with all of that cleared, no fallback is wanted");

// --- the <html> flag -------------------------------------------------------
attributes.clear();
nav.userAgent = "Mozilla/5.0 Firefox/121";
initViewTransitionFlags();
eq(attributes.get("data-vt"), "off", "the fallback flag reaches <html> so CSS can animate it");
nav.userAgent = "Mozilla/5.0 Chrome/120";
initViewTransitionFlags();
eq(attributes.has("data-vt"), false, "and is removed once a real transition can run");

// --- withViewTransition: the skip paths ------------------------------------
attributes.clear();
removeTransition();
let ran = 0;
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(ran, 1, "without the API the callback still runs");
eq(attributes.has("data-vt-direction"), false, "and no direction is left on <html>");
eq(attributes.has("data-vt-active"), false, "and nothing is marked active");

installTransition();
startViewTransitionCalls = 0;
reduceMotion = true;
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(startViewTransitionCalls, 0, "reduced motion skips the snapshot roundtrip");
eq(ran, 2, "but the navigation still happens");
reduceMotion = false;

store.set("osler-animations-enabled", "false");
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(startViewTransitionCalls, 0, "and so does the animations toggle");
store.clear();

nav.userAgent = "Mozilla/5.0 Firefox/121";
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(startViewTransitionCalls, 0, "Firefox never gets a snapshot transition");
nav.userAgent = "Mozilla/5.0 Chrome/120";

nav.hardwareConcurrency = 4;
nav.deviceMemory = 2;
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(startViewTransitionCalls, 0, "a minimal-tier device runs the update directly, because the snapshot itself janks");
nav.hardwareConcurrency = 8;
nav.deviceMemory = 8;

doc.visibilityState = "hidden";
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(startViewTransitionCalls, 0, "a hidden document runs the update directly, rather than throwing InvalidStateError");
doc.visibilityState = "visible";
eq(ran, 6, "every skip still ran the callback");

// --- withViewTransition: the transition path -------------------------------
attributes.clear();
startViewTransitionCalls = 0;
let inner = 0;
withViewTransition(() => { inner += 1; }, "forward");
eq(startViewTransitionCalls, 1, "a supported browser starts a real transition");
eq(attributes.get("data-vt-direction"), "forward", "the direction is stamped on <html> before the snapshot");
eq(attributes.get("data-vt-active"), "", "and the scoped-names gate is opened");
await flush();
eq(inner, 1, "the callback runs inside the transition");

// While that transition is still in flight, a second navigation runs bare
// instead of paying another full-page snapshot. (The transition above is left
// unsettled on purpose here — this is the in-flight case.)
startViewTransitionCalls = 0;
let second = 0;
withViewTransition(() => { second += 1; }, "backward");
await flush();
eq(startViewTransitionCalls, 0, "a navigation during an in-flight transition skips the snapshot");
eq(second, 1, "and still runs");
eq(attributes.get("data-vt-direction"), "forward", "leaving the in-flight direction alone");

// Finishing the transition clears both attributes and the guard.
finishedControl();
await flush();
eq(attributes.has("data-vt-direction"), false, "a finished transition removes the direction");
eq(attributes.has("data-vt-active"), false, "and the active gate");
startViewTransitionCalls = 0;
withViewTransition(() => {}, "tab");
eq(startViewTransitionCalls, 1, "and the next navigation transitions again");
eq(attributes.get("data-vt-direction"), "tab", "with its own direction");
finishedControl();
await flush();

// direction "none" clears a stale direction instead of leaving it behind.
attributes.set("data-vt-direction", "backward");
withViewTransition(() => {}, "none");
eq(attributes.has("data-vt-direction"), false, "a direction-less navigation clears the previous direction");
finishedControl();
await flush();

// A startViewTransition that throws must not swallow the navigation.
let threwRan = 0;
doc.startViewTransition = () => { throw new Error("InvalidStateError"); };
withViewTransition(() => { threwRan += 1; }, "forward");
await flush();
eq(threwRan, 1, "a throwing startViewTransition still runs the callback");
eq(attributes.has("data-vt-active"), false, "and leaves nothing marked active");
installTransition();
finishedControl && finishedControl();
await flush();

// --- waitForRouteChange ----------------------------------------------------
// The promise resolves once the router has committed the new URL, and the
// commit budget guarantees it resolves even when the router never does.
const budgetRace = (promise, ms) => Promise.race([
  promise.then(() => "resolved"),
  new Promise((resolve) => setTimeout(() => resolve("timed-out"), ms)),
]);

win.location.pathname = "/a";
rafQueue.length = 0;
const routed = waitForRouteChange("/a", "/b", 500, 12);
win.location.pathname = "/b";
runFrame();
eq(await budgetRace(routed, 200), "resolved", "the promise resolves once the URL has changed");

win.location.pathname = "/c";
rafQueue.length = 0;
const viaPopState = waitForRouteChange("/c", "/d", 500, 12);
win.location.pathname = "/d";
windowListeners.get("popstate")();
runFrame();
eq(await budgetRace(viaPopState, 200), "resolved", "popstate is picked up without waiting for a frame poll");

win.location.pathname = "/e";
rafQueue.length = 0;
const stalled = waitForRouteChange("/e", "/f", 40, 12);
eq(await budgetRace(stalled, 400), "resolved", "a router that never commits still resolves inside the commit budget");

win.location.pathname = "/h/";
rafQueue.length = 0;
const trailing = waitForRouteChange("/h/", "/h", 500, 12);
runFrame();
eq(await budgetRace(trailing, 200), "resolved", "a target URL matches even when the live URL already equalled the starting one, because it differs only by the trailing slash");

win.location.pathname = "/i";
rafQueue.length = 0;
const frames = waitForRouteChange("/i", "/j", 500, 3);
runFrame(); runFrame(); runFrame();
eq(await budgetRace(frames, 200), "resolved", "the frame cap resolves the promise when the router stays put");

// --- the nav stack ---------------------------------------------------------
resetNavHistory();
eq(peekNavHistory(), undefined, "an empty stack has no top");
eq(pushNavHistory("dashboard"), "forward", "entering a view goes forward");
eq(peekNavHistory(), "dashboard", "and becomes the top of the stack");
eq(pushNavHistory("dashboard"), "none", "re-entering the same view is not a navigation");
eq(peekNavHistory(), "dashboard", "and does not stack a duplicate");
eq(pushNavHistory("library"), "forward", "a different view goes forward again");
eq(peekNavHistory(), "library", "and replaces the top");
eq(popNavHistory(), "backward", "going back reports backward");
eq(peekNavHistory(), "dashboard", "and uncovers the previous view");
eq(popNavHistory(), "backward", "popping the last view still reports backward");
eq(peekNavHistory(), undefined, "and empties the stack");
eq(popNavHistory(), "backward", "popping an empty stack does not throw");
resetNavHistory("settings");
eq(peekNavHistory(), "settings", "a reset can seed the stack with the current view");
resetNavHistory();
eq(peekNavHistory(), undefined, "and a bare reset empties it");

// --- a transition whose `finished` never settles ---------------------------
// A real risk, not a harness artefact: an interrupted transition, a tab hidden
// mid-flight or an engine that leaves the promise pending used to set the
// in-flight guard and never clear it, so every later navigation silently ran
// bare for the rest of the session. The watchdog is the floor under that.
attributes.clear();
startViewTransitionCalls = 0;
installTransition();
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(startViewTransitionCalls, 1, "a transition starts and is left in flight");
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(startViewTransitionCalls, 1, "and while it is in flight the next navigation runs bare");
// finishedControl is deliberately never called: `finished` never settles.
await new Promise((resolve) => setTimeout(resolve, 1400));
withViewTransition(() => { ran += 1; }, "forward");
await flush();
eq(startViewTransitionCalls, 2, "after the watchdog the guard is clear and the next navigation transitions again");
eq(attributes.get("data-vt-active"), "", "and the scoped-names gate is opened again");
await settleTransition();

if (failures.length) {
  console.error(`test:view-transitions - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:view-transitions - ok");
