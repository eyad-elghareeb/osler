#!/usr/bin/env node
/**
 * Ink input: `npm run test:ink-input`.
 *
 * Every failure here is silent on the device and obvious to the hand: a palm
 * that paints leaves a stroke across the page the student has to erase, a
 * finger that scrolls while a tool is armed drags the page under the stroke,
 * and a palm that lifts ends the stroke the pencil was still drawing. None of
 * it needs a browser, so none of it waits for one.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/ink-input.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.ink-input.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const I = requireBundle("../out/.ink-input.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const mayPaint = (pointerType, tool, pencilDown = false) =>
  I.pointerMayPaint({ pointerType, tool, pencilDown });

// ── the pencil paints ───────────────────────────────────────────────────────
for (const tool of ["pen", "chisel", "mono", "marker", "pencil", "eraser", "lasso", "ruler"]) {
  eq(mayPaint("pen", tool), true, `a pencil paints with the ${tool}`);
}

// ── touch-exclusive: an armed tool owns one finger ──────────────────────────
for (const tool of ["pen", "chisel", "mono", "marker", "pencil", "eraser", "lasso", "ruler"]) {
  eq(mayPaint("touch", tool), true, `a finger paints with the armed ${tool}`);
  eq(I.toolHoldsPageGestures(tool), true, `the armed ${tool} holds the page's gestures`);
}
eq(mayPaint("touch", "none"), false, "no tool armed, a finger scrolls");
eq(mayPaint("pen", "none"), false, "no tool armed, a pencil does not paint either");
eq(I.toolHoldsPageGestures("none"), false, "with no tool armed the page is the page's own");

// ── a palm is a touch that arrives while/just after the pencil ──────────────
eq(mayPaint("touch", "pen", true), false, "a palm does not paint while the pencil is down");
eq(mayPaint("touch", "eraser", true), false, "a palm does not erase while the pencil is down");
eq(I.pointerMayPaint({ pointerType: "touch", tool: "pen", pencilDown: false, penNearby: true }), false,
  "a palm right after a hovering pencil is ignored");
eq(I.pointerMayPaint({ pointerType: "touch", tool: "pen", pencilDown: false, penNearby: false }), true,
  "a finger with no pencil in play writes");
eq(mayPaint("pen", "pen", true), true, "a second pencil is still a pencil");

// ── a mouse is not a hand ───────────────────────────────────────────────────
eq(mayPaint("mouse", "pen"), true, "a mouse paints with a pen on the desktop");
eq(mayPaint("mouse", "pen", true), true, "a mouse paints whatever else is on the screen");

// ── the pan tool moves the page and paints nothing ──────────────────────────
for (const pointerType of ["pen", "touch", "mouse"]) {
  eq(mayPaint(pointerType, "pan"), false, `the pan tool paints nothing with a ${pointerType}`);
}
eq(I.toolMovesPage("pan"), true, "the pan tool is the one that moves the page");
eq(I.toolMovesPage("pen"), false, "a pen does not move the page");
eq(I.toolHoldsPageGestures("pan"), false, "with the pan tool armed the page keeps its own pan and pinch");

// ── one stroke belongs to the pointer that started it ──────────────────────
eq(I.pointerOwnsStroke(7, 7), true, "the pointer that started the stroke owns it");
eq(I.pointerOwnsStroke(8, 7), false, "a second pointer moving does not extend the stroke");
eq(I.pointerOwnsStroke(8, 7), false, "a second pointer lifting does not end the stroke");
eq(I.pointerOwnsStroke(3, null), true, "with no stroke in progress any pointer may start one");

// ── pencil-only: the pencil draws, a finger moves the page ─────────────────
for (const tool of ["pen", "chisel", "mono", "marker", "pencil", "eraser", "lasso", "ruler"]) {
  eq(I.pointerMayPaint({ pointerType: "touch", tool, pencilDown: false, mode: "pencil-only" }), false,
    `pencil-only: a finger never paints with the armed ${tool}`);
  eq(I.pointerMayPan({ pointerType: "touch", tool, pencilDown: false, mode: "pencil-only" }), true,
    `pencil-only: a finger moves the page with the armed ${tool}`);
}
// The text tool is a tap, not a stroke: a finger places the box and
// writing opens at once, in either mode. Panning instead was the tool
// not working at all in pencil-only mode.
eq(I.pointerMayPan({ pointerType: "touch", tool: "text", pencilDown: false, mode: "pencil-only" }), false,
  "pencil-only: a finger tap places a text box instead of panning");
eq(I.pointerMayPan({ pointerType: "touch", tool: "text", pencilDown: false, mode: "touch" }), false,
  "touch drawing: a finger tap places a text box");
eq(I.pointerMayPaint({ pointerType: "pen", tool: "pen", pencilDown: false, mode: "pencil-only" }), true,
  "pencil-only: the pencil still paints");
eq(I.pointerMayPaint({ pointerType: "mouse", tool: "pen", pencilDown: false, mode: "pencil-only" }), true,
  "pencil-only: a mouse still paints on the desktop");
eq(I.pointerMayPan({ pointerType: "touch", tool: "pen", pencilDown: true, mode: "pencil-only" }), false,
  "pencil-only: the palm that follows the pencil down does not pan");
eq(I.pointerMayPan({ pointerType: "pen", tool: "pen", pencilDown: false, mode: "pencil-only" }), false,
  "pencil-only: the pencil never pans while a drawing tool is armed");
eq(I.pointerMayPan({ pointerType: "touch", tool: "pen", pencilDown: false, mode: "touch" }), false,
  "touch drawing: a finger paints, it does not pan");
eq(I.pointerMayPan({ pointerType: "touch", tool: "pan", pencilDown: false, mode: "touch" }), true,
  "the pan tool's finger moves the page in touch mode");
eq(I.pointerMayPan({ pointerType: "touch", tool: "pan", pencilDown: false, mode: "pencil-only" }), true,
  "the pan tool's finger moves the page in pencil-only mode");
eq(I.pointerMayPan({ pointerType: "pen", tool: "pan", pencilDown: false, mode: "pencil-only" }), true,
  "the pan tool's pencil moves the page");
eq(I.pointerMayPan({ pointerType: "touch", tool: "none", pencilDown: false, mode: "pencil-only" }), false,
  "no tool armed: the native scroller owns the finger, not the layer");
eq(I.readDrawInputMode("pencil-only"), "pencil-only", "the saved pencil-only mode reads back");
eq(I.readDrawInputMode("touch"), "touch", "the saved touch mode reads back");
eq(I.readDrawInputMode(null), "touch", "no saved mode is touch drawing, as before");
eq(I.readDrawInputMode("garbage"), "touch", "a corrupt saved mode falls back to touch drawing");

// ── every armed tool holds the host's swipe-back off ────────────────────────
// Eyad, 2026-12-28: some tools still triggered swipe-to-go-back. The reader
// only told its host about ink/eraser/text/marker, so a lasso or ruler
// stroke — and a pan that starts at the edge — was read by the host as a
// dismiss. Every tool in the hand owns the horizontal gesture; only
// putting the tool down hands swipe-back to the host again.
for (const tool of ["pan", "pen", "chisel", "mono", "pencil", "marker", "eraser", "lasso", "ruler", "text"]) {
  eq(I.toolHoldsHostGestures(tool), true, `the armed ${tool} holds the host's swipe-back off`);
}
eq(I.toolHoldsHostGestures("none"), false, "no tool armed: swipe-back belongs to the host again");

// ── the context menu belongs to the reader while a tool is in hand ─────────
// A long press mid-annotation popped the browser menu/callout — sometimes:
// on the page the callout CSS held, in the margins and on the chrome it did
// not. While a tool is armed the whole reader surface refuses the menu,
// except an editor (a typed box being written in, the search field, a note),
// whose paste menu is the student's own. With no tool armed the page
// surface still refuses it — paper is not a link — but the chrome keeps
// the native menu a desktop reader expects.
for (const tool of ["pan", "pen", "marker", "eraser", "lasso", "ruler", "text"]) {
  eq(I.readerOwnsContextMenu({ tool, editable: false, onPageSurface: true }), true,
    `long-press on the page with the ${tool} armed opens no menu`);
  eq(I.readerOwnsContextMenu({ tool, editable: false, onPageSurface: false }), true,
    `long-press on the reader chrome with the ${tool} armed opens no menu`);
  eq(I.readerOwnsContextMenu({ tool, editable: true, onPageSurface: true }), false,
    `an editor keeps its own menu with the ${tool} armed`);
}
eq(I.readerOwnsContextMenu({ tool: "none", editable: false, onPageSurface: true }), true,
  "long-press on the page while reading opens no menu");
eq(I.readerOwnsContextMenu({ tool: "none", editable: false, onPageSurface: false }), false,
  "the chrome keeps its native menu while reading");
eq(I.readerOwnsContextMenu({ tool: "none", editable: true, onPageSurface: false }), false,
  "an editor keeps its own menu while reading");

if (failures.length) {
  console.error(`test-ink-input: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-ink-input: all checks passed");
