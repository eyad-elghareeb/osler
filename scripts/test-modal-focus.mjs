#!/usr/bin/env node
/**
 * Focus-trap arithmetic test — `npm run test:modal-focus`.
 *
 * The DOM half of the trap (`useModalFocus`) needs a browser, which this repo
 * has no harness for. The half that can be wrong in a way nobody notices is the
 * index arithmetic: a trap that stops one element short, or that sends Shift+Tab
 * from the first control to nowhere, leaves the keyboard user stuck. That part
 * is pure and is tested here against the real module the hook imports.
 */
import { build } from "esbuild";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(mkdtempSync(join(tmpdir(), "focus-trap-")), "focus-trap.mjs");

await build({
  entryPoints: [join(ROOT, "src/lib/osler/focus-trap.ts")],
  bundle: true,
  format: "esm",
  outfile,
  logLevel: "silent",
});

const { nextTrapIndex, FOCUSABLE_SELECTOR } = await import(pathToFileURL(outfile).href);

const cases = [
  // [label, activeIndex, count, shift, expected]
  ["Tab from the first of three moves on", 0, 3, false, 1],
  ["Tab from the last wraps to the first", 2, 3, false, 0],
  ["Shift+Tab from the first wraps to the last", 0, 3, true, 2],
  ["Shift+Tab from the middle steps back", 1, 3, true, 0],
  ["focus outside the list enters at the first", -1, 3, false, 0],
  ["focus outside the list with Shift enters at the last", -1, 3, true, 2],
  ["an empty trap reports no target", 0, 0, false, -1],
  ["a single control traps itself going forward", 0, 1, false, 0],
  ["a single control traps itself going back", 0, 1, true, 0],
];

const failures = [];
for (const [label, activeIndex, count, shift, expected] of cases) {
  const actual = nextTrapIndex(activeIndex, count, shift);
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
}

// The selector has to keep matching the controls the dialogs actually use; a
// typo here silently produces an empty list, which reads as "no focusables".
for (const needle of ["button:not([disabled])", "a[href]", "[tabindex]:not([tabindex='-1'])"]) {
  if (!FOCUSABLE_SELECTOR.includes(needle)) failures.push(`selector lost \`${needle}\``);
}

if (failures.length) {
  console.error(`\ntest:modal-focus — FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ok: focus trap arithmetic wraps correctly (${cases.length} cases) and the selector covers buttons, links and tabindex`);
