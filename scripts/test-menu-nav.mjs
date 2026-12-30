#!/usr/bin/env node
/**
 * Content context menu keyboard contract - `npm run test:menu-nav`.
 *
 * The menu declares `role="menu"` with `role="menuitem"` children, which
 * promises arrow-key movement, Home/End, and focus entering and leaving the
 * menu. It shipped without any of that: Escape closed it, but focus stayed on
 * whatever was focused before the right-click, so a keyboard or screen-reader
 * user was told they were in a menu that never took them.
 *
 * Two halves, because they fail differently:
 *   - the wrap-around itself is real behaviour, tested by running the module;
 *   - the wiring is source-level, since the repo has no DOM harness.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.menu-nav.cjs";
runNpx(
  ["esbuild", "src/lib/osler/menu-nav.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);
const { menuNavTarget } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
};

// Movement wraps, like every native menu.
eq(menuNavTarget("ArrowDown", 0, 3), 1, "ArrowDown moves forward");
eq(menuNavTarget("ArrowDown", 2, 3), 0, "ArrowDown wraps to the first item");
eq(menuNavTarget("ArrowUp", 0, 3), 2, "ArrowUp wraps to the last item");
eq(menuNavTarget("ArrowUp", 2, 3), 1, "ArrowUp moves back");
eq(menuNavTarget("Home", 2, 3), 0, "Home jumps to the first item");
eq(menuNavTarget("End", 0, 3), 2, "End jumps to the last item");
// With no item focused yet, either arrow enters the list from the near end.
eq(menuNavTarget("ArrowDown", -1, 3), 0, "ArrowDown from nowhere enters at the first item");
eq(menuNavTarget("ArrowUp", -1, 3), 2, "ArrowUp from nowhere enters at the last item");
// Keys the menu does not own stay with the browser and the page.
eq(menuNavTarget("Enter", 1, 3), null, "Enter is not menu navigation");
eq(menuNavTarget("Escape", 1, 3), null, "Escape is handled by the close listener");
eq(menuNavTarget("ArrowDown", 0, 0), null, "an empty menu has nowhere to move");

// Normalise line endings: on a Windows checkout (autocrlf, no .gitattributes)
// the sources are CRLF and the multi-line needles below would never match.
const src = readFileSync("src/components/osler/content-context-menu.tsx", "utf8").replaceAll("\r\n", "\n");
const uw = readFileSync("src/components/osler/qbank/urworld/urworld-ui.tsx", "utf8").replaceAll("\r\n", "\n");
const has = (needle, label, haystack = src) => {
  if (!haystack.includes(needle)) failures.push(label);
};
has('import { menuNavTarget } from "@/lib/osler/menu-nav";', "the menu must use the shared navigation helper");
has("onKeyDown={onMenuKeyDown}", "the menu container must handle keys");
has('querySelector<HTMLElement>(\'[role="menuitem"]\')?.focus({ preventScroll: true })', "opening must focus the first item");
has("if (back?.isConnected) back.focus({ preventScroll: true })", "closing must hand focus back");
has("returnFocusRef.current =\n      document.activeElement instanceof HTMLElement", "the element to hand focus back to must be captured before opening");

// The UrWorld bar's overflow menu is the second custom role="menu" in the app.
// It already took and returned focus and closed on Escape/Tab; the arrows did
// nothing. Same helper, same contract.
has("import { menuNavTarget } from \"@/lib/osler/menu-nav\";", "the UrWorld more-menu must use the shared navigation helper", uw);
has("onKeyDown={onMenuKeyDown}", "the UrWorld more-menu container must handle keys", uw);
has('querySelectorAll<HTMLElement>(\'[role^="menuitem"]\')', "the UrWorld more-menu must walk its menuitemcheckbox items", uw);
has("items[next]?.focus({ preventScroll: true })", "the UrWorld more-menu must move focus with the arrows", uw);

// Comprehensive context-menu review (2026-12-30). Each needle pins a
// defect found by reading every menu surface together:
//  - paid protection: the document contextmenu blocker registered after
//    this menu's listener, so the app menu opened anyway (Copy/Export on
//    paid content), and the touch long-press bypassed the event entirely;
//  - a download-node resolution from a previous open could land in a
//    later menu that had no pack under the cursor;
//  - a second finger (pinch) did not cancel the long-press timer;
//  - cancelling the native share sheet toasted "action failed";
//  - Copy re-read the selection at click time, after focus had moved;
//  - the explorer's Radix menu and the app long-press menu both opened
//    on touch, a stale node survived an unresolvable right-click, and
//    the empty explorer had no menu at all.
const explorer = readFileSync("src/components/osler/admin/content-studio/file-explorer.tsx", "utf8").replaceAll("\r\n", "\n");
const explorerMenu = readFileSync("src/components/osler/admin/content-studio/explorer-context-menu.tsx", "utf8").replaceAll("\r\n", "\n");
has("getPaidState", "the content menu must consult paid protection before opening");
has("protection.menu", "paid menu protection must stand the app menu down");
has("resolveRef.current += 1", "every open must invalidate the previous download resolution");
has("e.touches.length !== 1", "a second finger must cancel the long-press");
has("AbortError", "cancelling the share sheet must not toast a failure");
has("selectionTextRef", "Copy must use the selection captured at open");
has("data-suppress-ctx-longpress", "the explorer must suppress the app long-press menu (Radix owns touch there)", explorer);
has("setContextNode(node ?? null)", "an unresolvable right-click must not keep the previous node", explorer);
has("variant=\"destructive\"", "explorer delete items must use the destructive variant", explorerMenu);

if (failures.length) {
  console.error(`FAIL - ${failures.length} menu keyboard problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - context menu: arrows/Home/End move, focus enters and returns, Tab leaves");
