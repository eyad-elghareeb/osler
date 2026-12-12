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

// ── which way the page reads ───────────────────────────────────────────────
eq(T.pageDirection("Ischaemic heart disease is the leading cause"), "ltr", "an English page reads left to right");
eq(T.pageDirection("الفصل الأول: أمراض القلب"), "rtl", "an Arabic page reads right to left");
eq(T.pageDirection(""), "ltr", "a page with no text is left to right");
eq(T.pageDirection("1234 5678 - 90% (a)"), "ltr", "digits and punctuation say nothing either way");
eq(T.pageDirection("ECG 12-lead troponin: التروبونين"), "ltr", "a mostly Latin page with one Arabic word stays left to right");
eq(T.pageDirection("التروبونين troponin"), "rtl", "and a mostly Arabic page with one Latin word reads right to left");

// ── placing a box on a right-to-left page ──────────────────────────────────
const rtl = T.placeTextBox({ x: 400, y: 400 }, PAGE, "rtl");
eq(rtl.dir, "rtl", "the box carries the page's direction");
ok(Math.abs(rtl.x + rtl.width - 400) < 0.001, "the tap is the box's right edge, which is where the page starts");
eq(rtl.y, 400, "and the box still opens downwards from the tap");
eq(T.placeTextBox({ x: 400, y: 400 }, PAGE).dir, "ltr", "a box placed without a direction reads left to right");
const rtlRight = T.placeTextBox({ x: 611, y: 400 }, PAGE, "rtl");
ok(rtlRight.x + rtlRight.width <= 612 - T.TEXT_BOX_MARGIN_PT + 0.001, "a right-to-left box tapped at the right edge stays on the page");
const rtlLeft = T.placeTextBox({ x: 2, y: 400 }, PAGE, "rtl");
ok(rtlLeft.x >= T.TEXT_BOX_MARGIN_PT - 0.001, "and one tapped at the left edge stops at the margin instead of hanging off it");
const ltrSameTap = T.placeTextBox({ x: 2, y: 400 }, PAGE, "ltr");
ok(Math.abs(ltrSameTap.x - T.TEXT_BOX_MARGIN_PT) < 0.001, "while a left-to-right box on the same tap opens to the right of it");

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

// ── resizing it ────────────────────────────────────────────────────────────
const grown = T.resizeTextBox(box, 60);
eq(grown.x, box.x, "a wider box keeps the edge the page starts at");
ok(Math.abs(grown.width - (box.width + 60)) < 0.001, "and is wider by the drag");
const shrunk = T.resizeTextBox(box, -10000);
ok(Math.abs(shrunk.width - Math.max(24, box.size * T.TEXT_BOX_MIN_WIDTH_FACTOR)) < 0.001, "a box cannot be dragged narrower than it can be read");
eq(shrunk.x, box.x, "and shrinking does not move it either");
const wide = T.resizeTextBox(box, 10000);
ok(wide.x + wide.width <= 612 - T.TEXT_BOX_MARGIN_PT + 0.001, "a box cannot be dragged past the page's margin");
const rtlGrown = T.resizeTextBox(rtl, 60);
ok(Math.abs(rtlGrown.x + rtlGrown.width - (rtl.x + rtl.width)) < 0.001, "a right-to-left box grows leftwards, so its right edge stays put");
ok(rtlGrown.x < rtl.x, "which means its left edge moves");
const wrapped = "the quick brown fox jumps over the lazy dog and keeps on running";
const tall = T.boxHeight(wrapped, 200, 12);
const short = T.boxHeight(wrapped, 400, 12);
ok(short < tall, "a wider box is a shorter one, because the text re-wraps");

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
eq(back.box.dir, "ltr", "and the direction it was placed with");
const rtlRecord = T.textAnnotation({
  source: { type: "pdf", path: "cardiology-ar.pdf" },
  box: rtl,
  text: "التروبونين عالي الحساسية",
  colour: "#2f6fed",
  id: "tb-2",
  now: 1000,
});
eq(T.readTextBox(rtlRecord).box.dir, "rtl", "a box placed on an Arabic page reads back right to left");
const legacy = { ...record, anchor: { ...record.anchor } };
delete legacy.anchor.dir;
eq(T.readTextBox(legacy).box.dir, "ltr", "a box stored before the direction was recorded reads left to right");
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
