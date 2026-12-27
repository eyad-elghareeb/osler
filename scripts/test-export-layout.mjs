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
 * viewport. The segmented row itself used to scroll internally
 * (ScrollSegment); a later UX/QC round found the scrolled-off options
 * invisible behind a cut edge with no affordance, so the row wraps now
 * (WrapSegment) and every option stays on screen. A source-level test is
 * the right shape here: there is no DOM harness in this repo, and the
 * invariant is two class names.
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

// The Sources column is much shorter than the options column; on desktop
// it sticks so the selection stays in view while the options scroll.
if (columns.length === 2 && !/\blg:sticky\b/.test(columns[0])) {
  failures.push(
    "advanced-export.tsx Sources column is not lg:sticky — it scrolls away and leaves half the desktop page empty while the options column runs on",
  );
}

// The action bar is pinned flush to the bottom edge (Eyad, admin
// polish): fixed, clear of the safe area and the mobile tab capsule,
// and it registers its height so floating surfaces rest above it.
if (!/\bfixed inset-x-0 bottom-\[calc\(min\(env\(safe-area-inset-bottom/.test(src) || !/usePinnedBottomBar/.test(src)) {
  failures.push(
    "advanced-export.tsx action bar is not the pinned fixed bottom bar — it must stay flush with the page edge, clear of the safe area, registering its height for floating surfaces",
  );
}

// WrapSegment stretches to the card when its labels fit and wraps when
// they do not; without fullWidth the short controls (contents detail,
// numbering) huddle at the inline start of a wide card, and without
// flex-wrap the long ones (grouping, answer key) overflow the card.
if (!/fullWidth\s*\n\s*className="flex-wrap"/.test(src)) {
  failures.push(
    "advanced-export.tsx WrapSegment lost fullWidth/flex-wrap — short segmented controls no longer fill their card, or long ones overflow it",
  );
}

if (failures.length > 0) {
  console.error(`\ntest:export-layout — FAILED (${failures.length})\n`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:export-layout ok: both Export grid columns carry min-w-0");
console.log(`  ${CLAIM}`);
