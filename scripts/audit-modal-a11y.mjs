#!/usr/bin/env node
/**
 * Dialog modality audit — `npm run audit:modal-a11y`.
 *
 * `role="dialog"` alone tells a screen reader nothing about whether the rest of
 * the page is still reachable. That is the bug this catches: an overlay that
 * looks modal but never says so, so assistive technology still offers the page
 * behind it, and (if it also lacks a trap) the keyboard walks out of a blocking
 * decision into a screen the user cannot see.
 *
 * Every `role="dialog"` in the app must therefore declare which it is:
 *
 *   - `aria-modal="true"` on the element, for a real modal overlay; or
 *   - `aria-modal="false"` on the element, for an overlay that is deliberately
 *     not modal (a floating window that shares the screen with its host); or
 *   - a `modal-a11y-ok: <why>` comment on or directly above the attribute, for a
 *     docked panel or a popover whose focus belongs to its own surface.
 *
 * Radix dialogs need neither: the primitive emits its own dialog markup and
 * manages focus, so there is no `role="dialog"` in our source for them.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["src/components/osler", "src/app"];
const OPT_OUT = "modal-a11y-ok";
const WINDOW = 8;

function files(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files(full, acc);
    else if (/\.tsx$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

const failures = [];

/**
 * Second rule, learned from a real defect: a dialog that declares
 * `aria-modal="false"` is telling assistive tech the page behind is still
 * reachable — so it must not also catch pointer events over that page. The
 * Quick Guide did exactly that: a full-screen dim layer with
 * `pointer-events-auto` inside a non-modal dialog swallowed every click on the
 * app behind it, including on parts it did not visually cover, and nothing on
 * screen explained why. A dim layer is a picture, not a wall.
 */
function checkNonModalScrims(file, src) {
  if (!src.includes('aria-modal="false"')) return;
  const rel = relative(ROOT, file);
  const lines = src.split("\n");
  lines.forEach((line, i) => {
    if (!line.includes("osler-scrim")) return;
    if (!line.includes("pointer-events-auto")) return;
    failures.push(
      `${rel}:${i + 1} a non-modal dialog (aria-modal="false") has a scrim that takes pointer events - it will swallow clicks meant for the page behind it. Use pointer-events-none: the dim is visual, the card is the interactive part.`,
    );
  });
}

let dialogs = 0;
let modals = 0;
let panels = 0;

for (const root of ROOTS) {
  for (const file of files(join(ROOT, root))) {
    const src = readFileSync(file, "utf8");
    checkNonModalScrims(file, src);
    const lines = src.split("\n");
    lines.forEach((line, i) => {
      if (!/role="dialog"/.test(line)) return;
      dialogs++;
      const window = lines.slice(Math.max(0, i - WINDOW), i + WINDOW).join("\n");
      const isModal = /aria-modal="true"/.test(window);
      const declaresNotModal = /aria-modal="false"/.test(window);
      const optedOut = window.includes(OPT_OUT);
      if (isModal) modals++;
      else if (declaresNotModal || optedOut) panels++;
      else {
        failures.push(
          `${relative(ROOT, file)}:${i + 1} — role="dialog" with no modality: add aria-modal="true", aria-modal="false", or a \`${OPT_OUT}: <why>\` comment`,
        );
      }
    });
  }
}

if (failures.length) {
  console.error(`\naudit:modal-a11y — FAILED (${failures.length} of ${dialogs} dialogs)\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `ok: ${dialogs} dialog(s) declare their modality (${modals} modal, ${panels} deliberately non-modal)`,
);
