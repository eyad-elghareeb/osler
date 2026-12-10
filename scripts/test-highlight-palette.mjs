#!/usr/bin/env node
/**
 * Highlight palette and colour resolution: `npm run test:highlight-palette`.
 *
 * `src/lib/osler/highlight-palette.ts` is the one palette the Library reader
 * and the QBank studio both paint from, and `resolveHighlightColor` is what
 * turns a stored value into a colour. Stored values are untrusted: highlights
 * sync between devices, and the resolved string lands in an inline style
 * attribute. A loose check here is an injection surface, and a wrong key
 * silently paints a highlight in the wrong colour or in no colour at all.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/highlight-palette.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.highlight-palette.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { HIGHLIGHT_PALETTE, HIGHLIGHT_COLOR_KEYS, ERASER_TOOL, isHighlightColorKey, resolveHighlightColor } = requireBundle("../out/.highlight-palette.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

// A <html> element whose class list the resolver reads for the theme.
let rootClasses = [];
globalThis.document = { documentElement: { classList: { contains: (name) => rootClasses.includes(name) } } };

// --- the palette -----------------------------------------------------------
eq(HIGHLIGHT_COLOR_KEYS.length, 6, "there are six highlight colours");
eq([...HIGHLIGHT_COLOR_KEYS].sort(), Object.keys(HIGHLIGHT_PALETTE).sort(), "the key list and the palette name the same colours");
eq(new Set(HIGHLIGHT_COLOR_KEYS).size, HIGHLIGHT_COLOR_KEYS.length, "and no colour is listed twice");
for (const key of HIGHLIGHT_COLOR_KEYS) {
  const swatch = HIGHLIGHT_PALETTE[key];
  eq(swatch.key, key, `the "${key}" swatch carries its own key`);
  eq(swatch.label, key.charAt(0).toUpperCase() + key.slice(1), `the "${key}" label is its name, capitalised`);
  ok(/^#[0-9a-f]{6}$/i.test(swatch.light), `the "${key}" light colour is a full hex value`);
  ok(/^#[0-9a-f]{6}$/i.test(swatch.dark), `the "${key}" dark colour is a full hex value`);
  ok(swatch.light !== swatch.dark, `the "${key}" light and dark colours differ`);
}
eq(ERASER_TOOL, "eraser", "the eraser is its own tool, not a colour");

// --- key detection ---------------------------------------------------------
for (const key of HIGHLIGHT_COLOR_KEYS) ok(isHighlightColorKey(key), `"${key}" is recognised as a palette key`);
for (const value of ["", "Yellow", "dark", "transparent", "#fff", "eraser"]) {
  eq(isHighlightColorKey(value), false, `"${value}" is not a palette key`);
}
// Inherited object properties are not colours: a synced payload must not be
// able to name one and get a function back as its colour.
for (const value of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
  eq(isHighlightColorKey(value), false, `"${value}" is not a palette key, because it only exists on the prototype`);
}

// --- resolving a stored value ---------------------------------------------
rootClasses = [];
eq(resolveHighlightColor("yellow"), HIGHLIGHT_PALETTE.yellow.light, "a palette key resolves to its light colour in light mode");
eq(resolveHighlightColor("yellow", true), HIGHLIGHT_PALETTE.yellow.dark, "and to its dark colour when asked for dark");
eq(resolveHighlightColor("purple", false), HIGHLIGHT_PALETTE.purple.light, "the explicit flag beats the document theme");

rootClasses = ["dark"];
eq(resolveHighlightColor("green"), HIGHLIGHT_PALETTE.green.dark, "the document's dark class is honoured when no flag is given");
rootClasses = [];
eq(resolveHighlightColor("green"), HIGHLIGHT_PALETTE.green.light, "and light mode resolves the light colour");

// Legacy raw hex values are still accepted, because older highlights stored one.
for (const hex of ["#abc", "#aabbcc", "#AABBCC", "#aabbccdd"]) {
  eq(resolveHighlightColor(hex), hex, `a legacy hex value "${hex}" passes through unchanged`);
}

// Everything else is rejected: the result lands in an inline style, so a
// stored value must not be able to smuggle anything else into it.
for (const value of [
  "",
  "red",
  "Yellow",
  "#",
  "#12",
  "#aabbccddee",
  "rgb(0,0,0)",
  "var(--x)",
  "url(https://evil.example/x)",
  "#fff;background-image:url(https://evil.example/x)",
  "#fff;position:fixed",
  " #fff",
  "#fff ",
  "#fff}body{display:none",
  "expression(alert(1))",
]) {
  eq(resolveHighlightColor(value), "", `the stored value ${JSON.stringify(value)} resolves to nothing`);
}

// The eraser is a tool, not a colour, so it must not resolve to one.
eq(resolveHighlightColor(ERASER_TOOL), "", "the eraser tool does not resolve to a colour");

if (failures.length) {
  console.error(`test:highlight-palette - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:highlight-palette - ok");
