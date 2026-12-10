#!/usr/bin/env node
/**
 * Callout menu icons: `npm run test:callout-icons`.
 *
 * `src/lib/osler/callout-icons.ts` feeds Milkdown's slash menu and top-bar
 * selector with inline SVG. Two silent failures live here: a menu type that
 * is not a real callout id inserts a callout the article pipeline will not
 * style, and a type with no icon of its own quietly gets the pencil glyph, so
 * "mnemonic" and "note" look identical in the menu. The per-path attributes
 * are also load-bearing: Crepe's stylesheet floods any path that does not set
 * its own `fill="none"` and `stroke="currentColor"`.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import { runNpx } from "./lib/npx.mjs";

fs.writeFileSync("out/.callout-icons-entry.ts", `
export { CALLOUT_MENU_TYPES, calloutIconSvg } from "@/lib/osler/callout-icons";
export { CALLOUTS } from "@/lib/osler/callouts";
`);
runNpx(
  ["esbuild", "out/.callout-icons-entry.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.callout-icons.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { CALLOUT_MENU_TYPES, calloutIconSvg, CALLOUTS } = requireBundle("../out/.callout-icons.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

// --- the menu offers real callouts ----------------------------------------
const registryIds = CALLOUTS.map((def) => def.id);
eq(new Set(CALLOUT_MENU_TYPES).size, CALLOUT_MENU_TYPES.length, "no callout appears in the menu twice");
for (const type of CALLOUT_MENU_TYPES) {
  ok(registryIds.includes(type), `the menu's "${type}" is a callout the article pipeline styles`);
}
// The four types left out of the menu are deliberate: they exist for authors
// who type the marker, but the menu stays curated.
const notInMenu = registryIds.filter((id) => !CALLOUT_MENU_TYPES.includes(id));
eq(notInMenu.sort(), ["abstract", "bug", "failure"], "the menu leaves out exactly the types it means to leave out");

// --- every menu entry has its own glyph ----------------------------------
const noteIcon = calloutIconSvg("note");
for (const type of CALLOUT_MENU_TYPES) {
  const icon = calloutIconSvg(type);
  ok(icon.includes("<svg") && icon.includes("</svg>"), `the "${type}" icon is a complete <svg> element`);
  ok(icon.includes('viewBox="0 0 24 24"'), `the "${type}" icon declares the 24x24 viewBox the menu lays out against`);
  ok(icon.length > noteIcon.length / 4, `the "${type}" icon carries real path data`);
  if (type !== "note") {
    ok(icon !== noteIcon, `the "${type}" icon is its own glyph, not the pencil fallback`);
  }
}

// Distinct glyphs across the menu: two types sharing one icon makes the menu
// ambiguous about what it is about to insert.
const icons = CALLOUT_MENU_TYPES.map((type) => calloutIconSvg(type));
eq(new Set(icons).size, icons.length, "every menu entry draws a different glyph");

// --- the per-path attributes the Crepe stylesheet depends on --------------
for (const type of CALLOUT_MENU_TYPES) {
  const icon = calloutIconSvg(type);
  const paths = icon.match(/<(path|circle)\b[^>]*>/g) ?? [];
  ok(paths.length > 0, `the "${type}" icon draws at least one shape`);
  for (const tag of paths) {
    ok(/fill="none"/.test(tag), `every shape in the "${type}" icon sets fill="none", so Crepe's stylesheet cannot flood it`);
    ok(/stroke="currentColor"/.test(tag), `and stroke="currentColor", so it follows the menu's hover colour`);
  }
  ok(!/<svg[^>]*fill=/.test(icon), `the "${type}" icon keeps its attributes off the <svg> root`);
}

// --- the fallback ---------------------------------------------------------
eq(calloutIconSvg("not-a-callout"), noteIcon, "an unknown type falls back to the note glyph rather than an empty icon");
eq(calloutIconSvg(""), noteIcon, "and so does an empty one");

if (failures.length) {
  console.error(`test:callout-icons - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:callout-icons - ok");
