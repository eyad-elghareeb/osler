#!/usr/bin/env node
/**
 * Window Controls Overlay: `npm run test:window-controls`.
 *
 * `native/window-controls.ts` publishes the data-wco flag and the measured
 * corner-column widths that keep the app's chrome clear of the native window
 * buttons. Every failure is silent and visual: a stale width leaves a gap, a
 * missed clear lets the bars paint under the caption cluster, a fullscreen
 * transition that keeps the flag on indents the whole page, and a stale
 * titlebar theme leaves a foreign-coloured patch around the OS buttons.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/native/window-controls.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.window-controls.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const {
  isWindowControlsOverlaySupported, readWindowControlsOverlayVisible, publicationEffectiveVisible,
  applyWindowControlsOverlayFlag, subscribeWindowControlsOverlay,
  getActiveTitlebarThemeVar, setActiveTitlebarThemeVar, syncTitlebarTheme,
} = requireBundle("../out/.window-controls.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

// --- a small DOM -----------------------------------------------------------
const makeElement = () => ({
  dataset: {},
  style: {
    props: {},
    setProperty(name, value) { this.props[name] = value; },
    removeProperty(name) { delete this.props[name]; },
  },
});
const root = makeElement();
const docListeners = new Map();
const metas = [{ attrs: {}, setAttribute(name, value) { this.attrs[name] = value; } }];
const doc = {
  documentElement: root,
  fullscreenElement: null,
  head: { querySelectorAll: () => metas },
  addEventListener: (type, fn) => { docListeners.set(fn, type); },
  removeEventListener: (type, fn) => { docListeners.delete(fn); },
};
const fireDoc = (type) => { for (const [fn, kind] of [...docListeners.entries()]) if (kind === type) fn(); };

const overlayListeners = new Map();
const makeOverlay = (visible, rect) => ({
  visible,
  rect,
  addEventListener: (type, fn) => { overlayListeners.set(fn, type); },
  removeEventListener: (type, fn) => { overlayListeners.delete(fn); },
  getTitlebarAreaRect() { return this.rect; },
});
const fireOverlay = () => { for (const [fn, kind] of [...overlayListeners.entries()]) if (kind === "geometrychange") fn(); };

const setWindow = (value) => Object.defineProperty(globalThis, "window", { value, configurable: true, writable: true });
globalThis.document = doc;
let computed = {};
globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => computed[name] ?? "" });

const reset = () => {
  root.dataset = {};
  root.style.props = {};
  doc.fullscreenElement = null;
  docListeners.clear();
  overlayListeners.clear();
};

// --- support ---------------------------------------------------------------
Object.defineProperty(globalThis, "window", { value: undefined, configurable: true, writable: true });
delete globalThis.window;
eq(isWindowControlsOverlaySupported(), false, "no window means no support");
eq(readWindowControlsOverlayVisible(), false, "and nothing is visible");
eq(publicationEffectiveVisible(true), true, "the fullscreen check alone still answers");

setWindow({ navigator: {}, innerWidth: 1280 });
eq(isWindowControlsOverlaySupported(), false, "a browser without the overlay is unsupported");
eq(readWindowControlsOverlayVisible(), false, "and reports nothing visible");

const overlay = makeOverlay(true, { x: 0, right: 1240 });
setWindow({ navigator: { windowControlsOverlay: overlay }, innerWidth: 1280 });
eq(isWindowControlsOverlaySupported(), true, "an overlay object is supported");
eq(readWindowControlsOverlayVisible(), true, "and its visible flag is passed through");

// --- the flag --------------------------------------------------------------
reset();
applyWindowControlsOverlayFlag(true);
eq(root.dataset.wco, "on", "the flag publishes on");
applyWindowControlsOverlayFlag(false);
eq(root.dataset.wco, "off", "and off");

// --- fullscreen wins over the platform's visible flag ----------------------
reset();
eq(publicationEffectiveVisible(true), true, "visible while not fullscreen");
doc.fullscreenElement = {};
eq(publicationEffectiveVisible(true), false, "hidden while fullscreen, whatever the platform says");
eq(publicationEffectiveVisible(false), false, "and hidden when the overlay itself is hidden");

// --- subscribing without support -------------------------------------------
reset();
setWindow({ navigator: {}, innerWidth: 1280 });
root.dataset.wco = "on";
root.style.props["--osler-controls-w"] = "20px";
root.dataset.wcoLeft = "on";
const inert = subscribeWindowControlsOverlay(() => { failures.push("an inert subscription must not call the listener"); });
eq(root.dataset.wco, "off", "an unsupported browser has the flag cleared");
ok(!("--osler-controls-w" in root.style.props), "and the stale right width removed");
ok(!("wcoLeft" in root.dataset), "and the stale left flag removed");
eq(typeof inert, "function", "the inert subscription still returns an unsubscribe");

// --- a live subscription ---------------------------------------------------
reset();
setWindow({ navigator: { windowControlsOverlay: overlay }, innerWidth: 1280 });
overlay.visible = true;
overlay.rect = { x: 0, right: 1240 };
const seen = [];
const unsubscribe = subscribeWindowControlsOverlay((visible) => seen.push(visible));
eq(seen, [true], "subscribing reports the current state immediately");
eq(root.dataset.wco, "on", "and flags the document");
eq(root.style.props["--osler-controls-w"], "40px", "the right column is the viewport width minus the drag span");
ok(!("--osler-controls-left" in root.style.props), "no left column when the controls sit on the right");
ok(!("wcoLeft" in root.dataset), "and no left flag");
eq(docListeners.size, 1, "a fullscreen listener is registered");
eq(overlayListeners.size, 1, "and a geometry listener");

// A mirrored platform puts the controls on the left.
overlay.rect = { x: 88, right: 1280 };
fireOverlay();
eq(seen, [true, true], "a geometry change re-reports");
eq(root.style.props["--osler-controls-left"], "88px", "the left column is the rect's x");
eq(root.dataset.wcoLeft, "on", "and carries its own flag");
ok(!("--osler-controls-w" in root.style.props), "while the right width is removed, not left at 0px");

// Going fullscreen hides the overlay and clears both columns.
overlay.visible = false;
doc.fullscreenElement = {};
fireDoc("fullscreenchange");
eq(seen, [true, true, false], "fullscreen reports the overlay hidden");
eq(root.dataset.wco, "off", "the flag turns off");
ok(!("--osler-controls-w" in root.style.props) && !("--osler-controls-left" in root.style.props),
  "both columns are cleared");

// Leaving fullscreen restores it.
doc.fullscreenElement = null;
fireDoc("fullscreenchange");
eq(seen, [true, true, false, true], "leaving fullscreen re-reports the overlay as the last geometry event left it");
eq(root.dataset.wco, "on", "with the flag back on");
eq(root.style.props["--osler-controls-left"], "88px", "and the left column re-measured");

// A geometry change while still fullscreen stays hidden.
overlay.visible = true;
doc.fullscreenElement = {};
fireOverlay();
eq(seen[seen.length - 1], false, "a geometry change during fullscreen stays hidden");
doc.fullscreenElement = null;

// Unsubscribing removes both listeners and cleans the document.
unsubscribe();
eq(docListeners.size, 0, "the fullscreen listener is removed");
eq(overlayListeners.size, 0, "and the geometry listener");
eq(root.dataset.wco, "off", "the flag is cleared on the way out");
ok(!("--osler-controls-w" in root.style.props) && !("--osler-controls-left" in root.style.props),
  "and both columns with it");

// A throwing rect reads as no measurement rather than breaking the listener.
reset();
setWindow({
  navigator: { windowControlsOverlay: { visible: true, addEventListener() {}, removeEventListener() {}, getTitlebarAreaRect() { throw new Error("boom"); } } },
  innerWidth: 1280,
});
const throwing = [];
const stop = subscribeWindowControlsOverlay((visible) => throwing.push(visible));
eq(throwing, [true], "a throwing rect still reports the state");
eq(root.dataset.wco, "on", "and still flags the document");
stop();

// --- the titlebar theme var ------------------------------------------------
setActiveTitlebarThemeVar("--primary");
eq(getActiveTitlebarThemeVar(), "--primary", "the active titlebar theme is remembered");
setActiveTitlebarThemeVar(null);
eq(getActiveTitlebarThemeVar(), null, "and can be cleared");

// --- theme-color sync ------------------------------------------------------
computed = {};
syncTitlebarTheme("--primary");
eq(metas[0].attrs.content, undefined, "an unset variable leaves the static metas alone");
computed = { "--primary": "  #1a73e8  " };
syncTitlebarTheme("--primary");
eq(metas[0].attrs.content, "#1a73e8", "a resolved colour is trimmed into every theme-color meta");

// --- the image lightbox clears the caption column --------------------------
// Its close button is pinned to the physical top-right, which under the
// overlay is the native controls column; the stylesheet must shift it (and
// the zoom indicator on left-controls platforms) clear, and opt the modal
// out of the bar's geometric drag region.
const globalsCss = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
const lightboxTsx = readFileSync(new URL("../src/components/ui/image-lightbox.tsx", import.meta.url), "utf8");
ok(globalsCss.includes('html[data-wco="on"] .osler-lightbox-close {\n  margin-right: var(--osler-controls-w,'), "the lightbox close button shifts clear of the caption column");
ok(globalsCss.includes('html[data-wco-left="on"] .osler-lightbox-indicator'), "the zoom indicator clears left-side controls");
ok(globalsCss.includes('html[data-wco="on"] .osler-lightbox {\n  -webkit-app-region: no-drag;\n  app-region: no-drag;'), "the lightbox opts out of the drag region");
for (const cls of ["osler-lightbox ", "osler-lightbox-close", "osler-lightbox-indicator"]) {
  ok(lightboxTsx.includes(cls), `the lightbox carries ${cls.trim()}`);
}

// --- the remaining full-screen surfaces reserve the caption column --------
// The OSCE voice overlay, the maximised notes panel, and the admin quiz
// preview each own the window's top edge with actions in the top corner.
// Their bars must carry the same WCO pattern as the session bars (drag
// region + reserved controls column); the notes header only while the
// panel is fullscreen, and the quiz bar in preview too (the preview
// dialog is full-screen). The reservation itself is physical: the caption
// controls never mirror in RTL, so an inline-end padding would reserve
// the wrong column in the Arabic UI.
const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
ok(
  globalsCss.includes('html[data-wco="on"] .osler-titlebar-safe-x {') &&
    globalsCss.includes("padding-right: var(--osler-controls-w,") &&
    globalsCss.includes("padding-left: var(--osler-controls-left) !important;"),
  "the titlebar reservation is physical (right column, left on mirrored platforms)",
);
ok(!globalsCss.includes("padding-inline-end: var(--osler-controls-w"), "the reservation never flips with document direction");
ok(!globalsCss.includes("margin-inline-end: var(--osler-controls-w"), "the sheet-close reservation never flips with document direction");
ok(
  readSrc("src/components/osler/osce/renderers.tsx").includes('className="osler-wco-bar osler-titlebar-safe-x flex items-center justify-between'),
  "the OSCE voice overlay bar reserves the caption column",
);
ok(
  readSrc("src/components/osler/notes-panel.tsx").includes('variant === "sidebar" && useFullscreen && "osler-wco-bar osler-titlebar-safe-x"'),
  "the notes header reserves the caption column only while fullscreen",
);
const quizViewTsx = readSrc("src/components/osler/qbank/quiz-view.tsx");
ok(quizViewTsx.includes('"osler-wco-bar osler-titlebar-safe-x",'), "the quiz bar reserves the caption column");
ok(!quizViewTsx.includes('!preview && "osler-wco-bar'), "the quiz preview bar is not exempt from the reservation");

if (failures.length) {
  console.error(`test:window-controls - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:window-controls - ok");
