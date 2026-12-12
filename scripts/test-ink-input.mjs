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

const mayPaint = (pointerType, tool, pencilDown = false) =>
  I.pointerMayPaint({ pointerType, tool, pencilDown });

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

// ── a mouse is not a hand ──────────────────────────────────────────────────
eq(mayPaint("mouse", "pen"), true, "a mouse paints with a pen on the desktop");
eq(mayPaint("mouse", "pen", true), true, "a mouse paints whatever else is on the screen");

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

if (failures.length) {
  console.error(`test-ink-input: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-ink-input: all checks passed");
