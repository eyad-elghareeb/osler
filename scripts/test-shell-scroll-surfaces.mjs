#!/usr/bin/env node
/**
 * Shell scroll-surface guard — `npm run test:shell-scroll-surfaces`.
 *
 * The defects this guards (UX round 10 visual review, local static export):
 *
 * 1. The student MCP consent page (`/mcp-authorize`) and the ink preview
 *    (`/ink-preview`) mounted directly in the app shell without the
 *    `.osler-page` scroll container every other view root carries. The shell
 *    is `overflow-hidden` and the phone header/tab bar float over content,
 *    so on a 390px phone the consent card's title sat at y=-26 (above the
 *    viewport, under the floating header) and its Deny/Authorize buttons
 *    ended at y=875 in an 844px viewport with no scroller to reach them.
 *    `.osler-page` is what reserves the floating-header top padding and the
 *    tab-bar bottom padding (globals.css) and registers the scroller the
 *    scroll-away bar listens to.
 *
 * 2. The ink preview's query parser turned a missing parameter into 0
 *    (`Number(null)` is 0, which is finite, so the fallback never fired):
 *    opened with no query string — its documented default view — both
 *    panels rendered a 0x0 SVG at pressure 0, altitude 0. The preview was
 *    blank exactly when opened the plain way.
 *
 * A source-level test is the right shape here: there is no DOM harness in
 * this repo, and the invariants are class names plus one null check.
 */
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM =
  "source: the root class names in src/app/(app)/mcp-authorize/page.tsx and src/app/(app)/ink-preview/page.tsx and the num() helper in ink-preview/page.tsx as written";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

const failures = [];

// 1a. Student MCP consent must mount inside the shell's scroll container.
const mcpPage = read("src/app/(app)/mcp-authorize/page.tsx");
if (!/className="[^"]*\bosler-page\b[^"]*\bflex-1\b[^"]*\bmin-h-0\b/.test(mcpPage)) {
  failures.push(
    "src/app/(app)/mcp-authorize/page.tsx has no osler-page flex-1 min-h-0 scroll root — the consent card will sit under the floating phone header with its buttons past the viewport and no scroller",
  );
}

// 1b. Ink preview root likewise.
const inkPage = read("src/app/(app)/ink-preview/page.tsx");
if (!/className="[^"]*\bosler-page\b[^"]*\bflex-1\b[^"]*\bmin-h-0\b/.test(inkPage)) {
  failures.push(
    "src/app/(app)/ink-preview/page.tsx has no osler-page flex-1 min-h-0 scroll root — its title slides under the floating phone header and the panels cannot scroll",
  );
}

// 2. A missing query parameter must reach the fallback, not Number(null)=0.
if (!/value === null/.test(inkPage)) {
  failures.push(
    "ink-preview num() does not special-case a missing (null) parameter — Number(null) is 0, so the documented defaults (900x320, pressure 0.7) render as a blank 0x0 preview",
  );
}

if (failures.length > 0) {
  console.error(`\ntest:shell-scroll-surfaces — FAILED (${failures.length})\n`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  "test:shell-scroll-surfaces ok: mcp-authorize and ink-preview carry the shell scroll root; ink defaults survive a missing parameter",
);
console.log(`  ${CLAIM}`);
