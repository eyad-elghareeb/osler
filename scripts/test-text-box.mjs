#!/usr/bin/env node
/**
 * Text boxes: `npm run test:text-box`.
 *
 * A typed box that lands off the page, or that cannot be hit where it is drawn,
 * is a mark the student cannot find again. All of it is arithmetic on PDF
 * points, so none of it needs a browser.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/text-box.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.text-box.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const T = requireBundle("../out/.text-box.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => {
  if (!value) failures.push(`${label}: expected a truthy value, got ${JSON.stringify(value)}`);
};

const PAGE = { widthPt: 612, heightPt: 792, page: 0 };

// ── placing a new box ──────────────────────────────────────────────────────
const mid = T.placeTextBox({ x: 300, y: 400 }, PAGE);
eq(mid.x, 300, "a box opens where the tap was");
eq(mid.y, 400, "a box opens at the height of the tap");
eq(mid.page, 0, "the box knows its page");
ok(Math.abs(mid.width - 612 * T.TEXT_BOX_WIDTH_FRACTION) < 0.001, "a new box is a fraction of the page wide");
ok(Math.abs(mid.size - 612 * T.TEXT_BOX_SIZE_FRACTION) < 0.001, "and a fraction of the page in type size");

const right = T.placeTextBox({ x: 600, y: 400 }, PAGE);
ok(right.x + right.width <= 612 - T.TEXT_BOX_MARGIN_PT + 0.001, "a tap at the right edge keeps the box on the page");
ok(right.x < 600, "and opens it to the left of the finger rather than off the sheet");

const bottom = T.placeTextBox({ x: 300, y: 790 }, PAGE);
ok(bottom.y + bottom.size <= 792, "a tap at the foot keeps the box's first line on the page");
const corner = T.placeTextBox({ x: 0, y: 0 }, PAGE);
eq([corner.x, corner.y], [T.TEXT_BOX_MARGIN_PT, T.TEXT_BOX_MARGIN_PT], "a tap in the corner stops at the margin");

// ── how tall the box is ────────────────────────────────────────────────────
const box = { ...mid };
const oneLine = T.boxHeight("hello", box.width, box.size);
ok(Math.abs(oneLine - box.size * 1.35) < 0.001, "one line is one line height");
const four = T.boxHeight("one\ntwo\nthree\nfour", box.width, box.size);
ok(four > oneLine * 3.9, "four short lines are four line heights");
const long = T.boxHeight("x".repeat(400), box.width, box.size);
ok(long > four, "a paragraph that wraps is taller than four short lines");

// ── hitting the box ────────────────────────────────────────────────────────
const inside = { x: box.x + box.width / 2, y: box.y + box.size / 2 };
eq(T.pointInBox(box, "hello", inside), true, "a tap inside the box hits it");
eq(T.pointInBox(box, "hello", { x: box.x - 40, y: box.y }), false, "a tap well outside does not");
eq(
  T.pointInBox(box, "hello", { x: box.x + box.width + 4, y: box.y + 2 }),
  true,
  "a tap just past the edge still hits it, so a one-word box is reachable",
);

// ── moving it ──────────────────────────────────────────────────────────────
const moved = T.moveTextBox(box, "hello", 50, 20);
eq([moved.x, moved.y], [box.x + 50, box.y + 20], "a drag moves the box by the drag");
const pushed = T.moveTextBox(box, "hello", 5000, 5000);
ok(pushed.x + pushed.width <= 612 - T.TEXT_BOX_MARGIN_PT + 0.001, "a box cannot be dragged off the right edge");
ok(pushed.y <= 792 - T.TEXT_BOX_MARGIN_PT, "nor off the bottom");

// ── where it is drawn ──────────────────────────────────────────────────────
const rect = T.boxRect(box, "hello");
ok(Math.abs(rect.left - box.x / 612) < 1e-9, "the drawn box is the anchor as a fraction of the page");
ok(Math.abs(rect.top - box.y / 792) < 1e-9, "and the same for its height");
ok(rect.width > 0 && rect.height > 0, "the drawn box has a size");


// ── the record a box is stored as ──────────────────────────────────────────
const record = T.textAnnotation({
  source: { type: "pdf", path: "cardiology.pdf", title: "Cardiology" },
  box,
  text: "afterload first",
  colour: "#2f6fed",
  id: "tb-1",
  now: 1000,
});
eq(record.kind, "text", "a typed box is its own kind of annotation");
eq(record.anchor.kind, "textbox", "and carries a textbox anchor");
eq(record.anchor.page, 0, "on its page");
eq(record.anchor.text, "afterload first", "with its words in the record");
eq([record.createdAt, record.updatedAt], [1000, 1000], "and one timestamp for both, until it is edited");
const back = T.readTextBox(record);
ok(back !== null, "a stored box reads back");
eq(back.text, "afterload first", "with its words");
eq(back.colour, "#2f6fed", "and its colour");
eq(back.box.x, box.x, "and the corner it was placed at");
eq(T.readTextBox({ kind: "ink", anchor: { kind: "ink" } }), null, "a stroke does not read back as a box");
eq(T.readTextBox({ kind: "text", anchor: { kind: "textbox" } }), null, "a box with no geometry is refused rather than drawn at zero");
const empty = T.readTextBox({ ...record, anchor: { ...record.anchor, text: "" } });
ok(empty !== null && empty.text === "", "an empty box still reads back, so it can be typed into or thrown away");

if (failures.length) {
  console.error(`test-text-box: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-text-box: all checks passed");
