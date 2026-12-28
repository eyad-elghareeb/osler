#!/usr/bin/env node
/** PDF toolbar dock: `npm run test:pdf-toolbar-dock`.
 *  The bar snaps to the nearest of twelve anchors and the choice is
 *  remembered on the account. A snap that lands on the wrong edge, or
 *  a stored record that reads back as something else, is a bar that
 *  moves on its own between devices. The marks panel anchors toward
 *  the page from the same dock, clear of the bar on every edge: it
 *  used to sit at the bottom corner whatever the dock, so a
 *  right-docked bar stood over its rows.
 *  CLAIM: runs: snapToolbarDock/readToolbarDock/marksPanelStyle from
 *  src/lib/osler/pdf-toolbar-dock.ts, executed on the points below. */
const CLAIM = "runs: snapToolbarDock/readToolbarDock/marksPanelStyle from src/lib/osler/pdf-toolbar-dock.ts, executed on the points below";
void CLAIM;
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/pdf-toolbar-dock.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.pdf-toolbar-dock.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const D = requireBundle("../out/.pdf-toolbar-dock.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

eq(D.TOOLBAR_DOCKS.length, 12, "twelve anchors: middle and ends of four edges");
eq(D.snapToolbarDock({ x: 0.5, y: 0.97 }), { edge: "bottom", align: "center" }, "bottom middle");
eq(D.snapToolbarDock({ x: 0.5, y: 0.03 }), { edge: "top", align: "center" }, "top middle");
eq(D.snapToolbarDock({ x: 0.97, y: 0.5 }), { edge: "right", align: "center" }, "right middle");
eq(D.snapToolbarDock({ x: 0.03, y: 0.5 }), { edge: "left", align: "center" }, "left middle");
eq(D.snapToolbarDock({ x: 0.99, y: 0.82 }), { edge: "right", align: "end" }, "right side, near the bottom");
eq(D.snapToolbarDock({ x: 0.9, y: 0.97 }), { edge: "bottom", align: "end" }, "bottom, near the right corner");
eq(D.snapToolbarDock({ x: 0.01, y: 0.18 }), { edge: "left", align: "start" }, "left side, near the top");
eq(D.snapToolbarDock({ x: 0.08, y: 0.03 }), { edge: "top", align: "start" }, "top, near the left corner");
eq(D.snapToolbarDock({ x: 2, y: -1 }), { edge: "top", align: "end" }, "a drop outside the stage clamps to the corner");
eq(D.isVerticalDock({ edge: "right", align: "end" }), true, "right dock stands vertical");
eq(D.isVerticalDock({ edge: "left", align: "center" }), true, "left dock stands vertical");
eq(D.isVerticalDock({ edge: "bottom", align: "center" }), false, "bottom dock lies horizontal");
eq(D.isVerticalDock({ edge: "top", align: "start" }), false, "top dock lies horizontal");
eq(D.readToolbarDock(D.serialiseToolbarDock({ edge: "right", align: "end" })),
  { edge: "right", align: "end" }, "the saved dock reads back");
eq(D.readToolbarDock(null), { edge: "bottom", align: "center" }, "no saved dock is bottom-centre");
eq(D.readToolbarDock("garbage"), { edge: "bottom", align: "center" }, "a corrupt record falls back");
eq(D.readToolbarDock('{"edge":"middle","align":"center"}'),
  { edge: "bottom", align: "center" }, "an unknown edge falls back");

// The marks panel opens toward the page from the bar, on every anchor:
// 54px of bar plus a 10px gap beyond the bar's own offset, so no dock
// leaves the bar standing over the panel's rows.
for (const dock of D.TOOLBAR_DOCKS) {
  const style = D.marksPanelStyle(dock);
  const at = `marks panel at ${dock.edge}-${dock.align}`;
  if (dock.edge === "bottom") {
    eq(style, { bottom: `calc(${D.BAR_BOTTOM_OFFSET} + 4rem)`, insetInlineEnd: "0.5rem" }, at);
  } else if (dock.edge === "top") {
    eq(style, { top: `calc(${D.BAR_TOP_OFFSET} + 4rem)`, insetInlineEnd: "0.5rem" }, at);
  } else {
    const along =
      dock.align === "start"
        ? { top: D.BAR_TOP_OFFSET }
        : dock.align === "end"
          ? { bottom: D.BAR_BOTTOM_OFFSET }
          : { top: "50%", transform: "translateY(-50%)" };
    eq(style, { [dock.edge]: "4.625rem", ...along }, at);
  }
}

if (failures.length) {
  console.error(`test-pdf-toolbar-dock: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-pdf-toolbar-dock: all checks passed");
