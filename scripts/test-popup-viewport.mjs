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

const checks = [
  ["src/components/ui/popover.tsx", ["max-w-[calc(100vw-1rem)]", "max-h-(--radix-popover-content-available-height)", "collisionPadding"]],
  ["src/components/ui/dropdown-menu.tsx", ["max-w-[calc(100vw-1rem)]"]],
  ["src/components/ui/context-menu.tsx", ["max-w-[calc(100vw-1rem)]"]],
  ["src/components/ui/select.tsx", ["max-w-[calc(100vw-1rem)]"]],
  // The custom content menu grows when its download item resolves async;
  // it must re-clamp then, and never exceed the viewport width.
  ["src/components/osler/content-context-menu.tsx", ["max-w-[calc(100vw-1rem)]", "[open, downloadNode, hasSelection]"]],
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
if (failed) process.exit(1);
console.log("ok: popover/dropdown/context-menu/select/content-menu are viewport-bounded");
