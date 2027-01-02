#!/usr/bin/env node
/**
 * Touch targets clear 44px and keyboard focus is visible, by construction.
 *
 * Measured 2026-12-23 before this guard: the coarse-pointer rules covered
 * only size-6/7 (and h-8.w-8) icon buttons on phones. The app also ships
 * size-8/9 icon buttons, h-7/h-8 text buttons, 16px checkboxes, 32x18px
 * switches and h-8/h-9 fields — every one under Apple's 44pt guideline —
 * and focus rings existed only where a component remembered one.
 *
 * The fix lives in globals.css (a centred 44px hit halo on every button
 * under a coarse pointer, 44px field heights, and a :focus-visible
 * outline for anything without its own ring). This audit pins those rules
 * so deleting one fails here instead of silently shrinking targets again,
 * and reports how many sub-44 size utilities the halo is covering.
 */
const CLAIM = "source: the coarse-pointer halo, field-height and focus-visible rules declared in src/app/globals.css, plus a count of sub-44 size utilities in src tsx";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stripCssComments } from "./lib/code-text.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const css = stripCssComments(readFileSync(join(ROOT, "src/app/globals.css"), "utf8"));

const required = [
  ["coarse-pointer button halo", /button::after \{\s*content: "";\s*position: absolute;[^}]*width: max\(100%, 44px\);[^}]*height: max\(100%, 44px\);/],
  ["coarse-pointer field height", /@media \(pointer: coarse\) \{[\s\S]*?textarea \{\s*min-height: 44px;/],
  ["halo keeps positioned buttons positioned", /button:not\(\.fixed\):not\(\.absolute\):not\(\.sticky\) \{\s*position: relative;/],
  // The calculator surface is exempt: its body artwork auto-focuses
  // for keyboard entry and the outline framed it. An explicit
  // focus-visible:outline-none is also exempt (UX round 4): those
  // surfaces carry their own indicator (stretched-link ::after ring,
  // context-menu focus background, composite-field wrapper ring) and
  // the fallback painted a second square frame over them.
  ["focus-visible fallback outline", /:focus-visible:not\(\[class\*="focus-visible:ring"\]\):not\(\[class\*="focus:ring"\]\):not\(\[class\*="focus-visible:outline-none"\]\) \{\s*outline: 2px solid var\(--ring\);/],
];

// iOS auto-zooms on focus of any text field under 16px, and a
// contenteditable root is a text field: the notes editor's ProseMirror
// sits at 15px, so both 16px floors (coarse pointer, and the iOS-only
// @supports probe for trackpad iPads) must name it, or tapping into a
// note zooms the page and never zooms back.
const floors = css.match(/\[contenteditable\]:not\(\[contenteditable="false"\]\) \{[^}]*font-size: 16px !important;/g) ?? [];
// transition-all animates whatever changes next, layout included; the
// vendored primitives name their properties instead.
const uiDir = join(ROOT, "src/components/ui");
const transitionAll = readdirSync(uiDir)
  .filter((name) => name.endsWith(".tsx"))
  .filter((name) => readFileSync(join(uiDir, name), "utf8").includes("transition-all"))
  .map((name) => `src/components/ui/${name} uses transition-all; name the animated properties`);

const failures = [
  ...required.filter(([, re]) => !re.test(css)).map(([name]) => `globals.css lost the ${name} rule`),
  ...(floors.length >= 2 ? [] : [`globals.css 16px field floor must cover [contenteditable] in both the coarse-pointer and iOS @supports rules (found ${floors.length})`]),
  ...transitionAll,
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith(".tsx")) out.push(path);
  }
  return out;
}

let small = 0;
for (const file of [...walk(join(ROOT, "src")), ...walk(join(ROOT, "plugins"))]) {
  const src = readFileSync(file, "utf8");
  small += (src.match(/\b(?:size|h)-(?:6|7|8|9|10)\b/g) ?? []).length;
}

if (failures.length) {
  console.error(`audit:touch-focus - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`audit:touch-focus - ok (44px halo + field height + focus outline + 16px editable floor pinned; ${small} sub-44 size utilities covered)`);
console.log(`  ${CLAIM}`);
