#!/usr/bin/env node
/**
 * Popup viewport guard — every floating surface must be bounded by the
 * viewport by default, so a caller asking for a fixed width (w-80 forms,
 * long Arabic menu labels) cannot spill past a 320/390px phone or run off
 * the bottom edge. Radix already caps height via its available-height
 * variable for dropdown/select/context menus; popover did not, and none of
 * them capped width.
 */
import { readFileSync } from "node:fs";

const CLAIM = "source: the popup primitive and content-menu text named below, read from the working tree";
void CLAIM;

const checks = [
  ["src/components/ui/popover.tsx", ["max-w-[calc(100vw-1rem)]", "max-h-(--radix-popover-content-available-height)", "collisionPadding"]],
  ["src/components/ui/dropdown-menu.tsx", ["max-w-[calc(100vw-1rem)]"]],
  ["src/components/ui/context-menu.tsx", ["max-w-[calc(100vw-1rem)]"]],
  ["src/components/ui/select.tsx", ["max-w-[calc(100vw-1rem)]"]],
  ["src/components/osler/content-context-menu.tsx", ["max-w-[calc(100vw-1rem)]"]],
];

let failed = 0;
for (const [file, needles] of checks) {
  const src = readFileSync(file, "utf8");
  for (const needle of needles) {
    if (!src.includes(needle)) {
      console.error(`FAIL ${file}: missing ${needle}`);
      failed++;
    }
  }
}

// The custom content menu grows when its download item resolves async;
// it must re-clamp then. The re-clamp effect's dependency array must
// name open/downloadNode/hasSelection — a superset is fine (plugin
// actions and the confirm row also change its height), so parse the
// arrays instead of pinning one exact spelling, which went red the
// day two more deps were added and then sat unwired and failing.
const menu = readFileSync("src/components/osler/content-context-menu.tsx", "utf8");
const depArrays = [...menu.matchAll(/\}, \[([^\]]*)\]\);/g)].map((m) =>
  m[1].split(",").map((d) => d.trim()),
);
const reclamps = depArrays.some((deps) =>
  ["open", "downloadNode", "hasSelection"].every((d) => deps.includes(d)),
);
if (!reclamps) {
  console.error("FAIL content-context-menu: no effect re-clamps on [open, downloadNode, hasSelection, …]");
  failed++;
}
if (failed) process.exit(1);
console.log("ok: popover/dropdown/context-menu/select/content-menu are viewport-bounded");
