#!/usr/bin/env node
/**
 * Admin Export layout guard — `npm run test:export-layout`.
 *
 * The defect this guards: the Export tabpanel is a grid whose two columns
 * held bare `space-y-4` divs. A grid item's automatic minimum size is its
 * min-content, and the Structure card's chapter-mode segmented control is
 * ~510px wide in English ("Keep the pack's own chapters" + "Fixed number
 * per chapter" + "Strip the chapters"), sized `min-w-max` inside a
 * horizontal scroller. That min-content propagated through the column, so
 * on a 390px phone the whole grid column rendered 520px wide and every
 * card on the page — Sources included — was clipped off the right edge.
 * Arabic labels are shorter, so Arabic never showed it.
 *
 * `min-w-0` on both grid columns is what lets the column shrink to the
 * viewport and the segmented row scroll internally, as ScrollSegment was
 * designed to do. A source-level test is the right shape here: there is
 * no DOM harness in this repo, and the invariant is two class names.
 */
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "source: the class names on the Export tabpanel grid column wrappers in advanced-export.tsx as written";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(
  join(ROOT, "src/components/osler/admin/export/advanced-export.tsx"),
  "utf8",
);

const failures = [];

// The tabpanel grid's two column wrappers must both opt out of the
// automatic minimum size, or a wide min-content child (the chapter-mode
// segmented control) stretches the column past the viewport.
const columns = src.match(/^ {8}<div className="([^"]*\bspace-y-4\b[^"]*)">/gm) ?? [];
if (columns.length !== 2) {
  failures.push(
    `advanced-export.tsx has ${columns.length} space-y-4 column wrappers, expected the tabpanel grid's 2 — did the layout change shape? Re-check the min-w-0 invariant against the new shape.`,
  );
}
for (const column of columns) {
  if (!/\bmin-w-0\b/.test(column)) {
    failures.push(
      `advanced-export.tsx grid column ${column} has no min-w-0 — its min-content (the ~510px English chapter-mode segmented control) will stretch the column past a phone viewport and clip every Export card`,
    );
  }
}

if (failures.length > 0) {
  console.error(`\ntest:export-layout — FAILED (${failures.length})\n`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:export-layout ok: both Export grid columns carry min-w-0");
console.log(`  ${CLAIM}`);
