#!/usr/bin/env node
/**
 * Ink input: `npm run test:ink-input`.
 *
 * Every failure here is silent on the device and obvious to the hand: a palm
 * that paints leaves a stroke across the page the student has to erase, a
 * finger that paints means the page cannot be scrolled while a pen is armed,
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

const mayPaint = (pointerType, tool, pencilDown = false, fingerDraws = false) =>
  I.pointerMayPaint({ pointerType, tool, pencilDown, fingerDraws });

// ── the pencil paints ───────────────────────────────────────────────────────
for (const tool of ["pen", "chisel", "mono", "marker", "pencil", "eraser", "lasso", "ruler"]) {
  eq(mayPaint("pen", tool), true, `a pencil paints with the ${tool}`);
}

// ── the finger moves the page, except for the three tools a hand reaches for
//    without the pencil ──────────────────────────────────────────────────────
for (const tool of ["pen", "chisel", "mono", "marker", "pencil"]) {
  eq(mayPaint("touch", tool), false, `a finger does not paint with the ${tool}`);
}
for (const tool of ["eraser", "lasso", "ruler"]) {
  eq(mayPaint("touch", tool), true, `a finger works the ${tool}`);
}

// ── a palm is a touch that arrives while the pencil is already down ─────────
eq(mayPaint("touch", "pen", true), false, "a palm does not paint while the pencil is down");
eq(mayPaint("touch", "eraser", true), false, "a palm does not erase while the pencil is down");
eq(mayPaint("touch", "lasso", true), false, "a palm does not loop while the pencil is down");
eq(mayPaint("pen", "pen", true), true, "a second pencil is still a pencil");

// ── the switch that lets a finger draw, off unless it was turned on ────────
for (const tool of ["pen", "chisel", "mono", "marker", "pencil"]) {
  eq(mayPaint("touch", tool, false, true), true, `with finger drawing on, a finger paints with the ${tool}`);
  eq(mayPaint("touch", tool, false, false), false, `with finger drawing off, a finger does not paint with the ${tool}`);
}
eq(mayPaint("touch", "pen", true, true), false, "a palm is ignored even with finger drawing on");
eq(I.toolHoldsPageGestures("pen", true), true, "with finger drawing on a pen holds the page's gestures");
eq(I.toolHoldsPageGestures("pen", false), false, "with finger drawing off a pen leaves them alone");
eq(I.toolHoldsPageGestures("eraser", false), true, "the eraser holds them either way");

// ── a mouse is not a hand ──────────────────────────────────────────────────
eq(mayPaint("mouse", "pen"), true, "a mouse paints with a pen on the desktop");
eq(mayPaint("mouse", "pen", true), true, "a mouse paints whatever else is on the screen");

// ── the pan tool moves the page and paints nothing ─────────────────────────
for (const pointerType of ["pen", "touch", "mouse"]) {
  eq(mayPaint(pointerType, "pan"), false, `the pan tool paints nothing with a ${pointerType}`);
  eq(mayPaint(pointerType, "pan", false, true), false, `the pan tool paints nothing with a ${pointerType}, even with finger drawing on`);
}
eq(I.toolMovesPage("pan"), true, "the pan tool is the one that moves the page");
eq(I.toolMovesPage("pen"), false, "a pen does not move the page");
eq(I.toolHoldsPageGestures("pan"), false, "with the pan tool armed the page keeps its own pan and pinch");

// ── the page's own gestures ────────────────────────────────────────────────
eq(I.toolHoldsPageGestures("pen"), false, "with a pen armed the page still pans and pinches");
eq(I.toolHoldsPageGestures("marker"), false, "with the highlighter armed the page still pans");
eq(I.toolHoldsPageGestures("eraser"), true, "with the eraser armed the page holds its gestures");
eq(I.toolHoldsPageGestures("lasso"), true, "with the lasso armed the page holds its gestures");
eq(I.toolHoldsPageGestures("ruler"), true, "with the ruler armed the page holds its gestures");
eq(I.toolHoldsPageGestures("none"), false, "with no tool armed the page is the page's own");

// ── one stroke belongs to the pointer that started it ──────────────────────
eq(I.pointerOwnsStroke(7, 7), true, "the pointer that started the stroke owns it");
eq(I.pointerOwnsStroke(8, 7), false, "a second pointer moving does not extend the stroke");
eq(I.pointerOwnsStroke(8, 7), false, "a second pointer lifting does not end the stroke");
eq(I.pointerOwnsStroke(3, null), true, "with no stroke in progress any pointer may start one");

// ── the nib a hovering pencil shows ────────────────────────────────────────
eq(I.showsNibPreview({ pointerType: "pen", down: false, tool: "pen" }), true, "a pencil hovering over the page shows its nib");
eq(I.showsNibPreview({ pointerType: "pen", down: true, tool: "pen" }), false, "a pencil touching the page is drawing, not hovering");
eq(I.showsNibPreview({ pointerType: "touch", down: false, tool: "pen" }), false, "a finger has no hover to show");
eq(I.showsNibPreview({ pointerType: "mouse", down: false, tool: "pen" }), false, "nor has a mouse, which has its own cursor");
eq(I.showsNibPreview({ pointerType: "pen", down: false, tool: "eraser" }), false, "the eraser is a gesture, so there is no nib to preview");
eq(I.showsNibPreview({ pointerType: "pen", down: false, tool: "lasso" }), false, "nor the lasso");
eq(I.showsNibPreview({ pointerType: "pen", down: false, tool: "pencil" }), true, "the pencil tool previews like the pen");

// ── two taps that are one gesture ──────────────────────────────────────────
const tap = (at, x, y) => ({ at, x, y });
eq(I.isDoubleTap(null, tap(1000, 100, 100)), false, "a first tap is only a tap");
eq(I.isDoubleTap(tap(1000, 100, 100), tap(1200, 102, 101)), true, "a second tap 200ms later in the same place is a double tap");
eq(I.isDoubleTap(tap(1000, 100, 100), tap(1000 + I.DOUBLE_TAP_MS, 100, 100)), true, "the threshold itself still counts");
eq(I.isDoubleTap(tap(1000, 100, 100), tap(1000 + I.DOUBLE_TAP_MS + 1, 100, 100)), false, "one millisecond past it does not");
eq(I.isDoubleTap(tap(1000, 100, 100), tap(1100, 100 + I.DOUBLE_TAP_PX + 1, 100)), false, "two taps far apart are two dots, not a switch");
eq(I.isDoubleTap(tap(1000, 100, 100), tap(900, 100, 100)), false, "a tap that arrives before the last one is not a double tap");

if (failures.length) {
  console.error(`test-ink-input: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-ink-input: all checks passed");
