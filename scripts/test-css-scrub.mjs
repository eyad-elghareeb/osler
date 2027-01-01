#!/usr/bin/env node
/**
 * Authored-CSS scrubber: `npm run test:css-scrub`.
 *
 * Table-cell `style` attributes (markdown pipelines) and mermaid diagram
 * styles cross into the app document, where the upstream sanitizers judge
 * tags/attributes but never CSS values. The scrubbers that did judge values
 * matched the literal spelling, and CSS does not: escapes decode inside
 * identifiers and function names, so `\70 osition:fixed` pinned a cell over
 * the question and `background:\75 rl(…)` phoned home, while a mermaid
 * selector merely CONTAINING a `#` (`:root:has(#x)`, `#id ~ div`) styled the
 * whole page and any `@keyframes` name redefined a global animation.
 *
 * The contract pinned here:
 *   1. banned declarations drop in every spelling (plain, escaped, commented);
 *   2. resource loads drop (url(), image-set()), fragment paint refs stay
 *      only where the surface allows them;
 *   3. ordinary authored/diagram declarations survive verbatim;
 *   4. mermaid rules survive only when anchored at the diagram id with no
 *      sibling escape, and only mermaid's own keyframe names survive;
 *   5. the no-DOM mermaid fallback drops style elements/attributes outright;
 *   6. the rehype plugin scrubs cell styles and pins authored iframes to the
 *      authored-frame sandbox in the serialized HTML.
 */
const CLAIM = "runs: the shared CSS scrubber, mermaid stylesheet scrubber and rehype plugin over hostile and ordinary declarations";
void CLAIM;
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

mkdirSync("out", { recursive: true });
writeFileSync("out/.css-scrub-entry.mjs", [
  'export { scrubCssDeclarations, authoredHtmlScrubber, CELL_CSS_PROPS, OVERLAY_CSS_PROPS } from "../src/lib/osler/css-scrub";',
  'export { sanitizeMermaidSvg, scrubMermaidStyleSheet } from "../src/lib/osler/mermaid-frame";',
  'export { AUTHORED_FRAME_SANDBOX } from "../src/lib/osler/frame-sandbox";',
  "",
].join("\n"));

runNpx([
  "esbuild", "out/.css-scrub-entry.mjs", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src", "--outfile=out/.css-scrub.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const {
  scrubCssDeclarations, authoredHtmlScrubber, CELL_CSS_PROPS, OVERLAY_CSS_PROPS,
  sanitizeMermaidSvg, scrubMermaidStyleSheet, AUTHORED_FRAME_SANDBOX,
} = requireBundle("../out/.css-scrub.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const lacks = (actual, needle, label) => {
  if (String(actual).includes(needle)) failures.push(`${label}: expected NOT to contain ${JSON.stringify(needle)}, got ${JSON.stringify(actual)}`);
};
const has = (actual, needle, label) => {
  if (!String(actual).includes(needle)) failures.push(`${label}: expected to contain ${JSON.stringify(needle)}, got ${JSON.stringify(actual)}`);
};

const cell = (css) => scrubCssDeclarations(css, { bannedProps: CELL_CSS_PROPS });
const diagram = (css) => scrubCssDeclarations(css, { bannedProps: OVERLAY_CSS_PROPS, allowFragmentUrl: true });

// --- 1. banned declarations, however spelled --------------------------------
for (const [css, label] of [
  ["position:fixed", "plain position"],
  ["\\70 osition:fixed", "escaped position"],
  ["positio\\6e:fixed", "escaped position tail"],
  ["pos/**/ition:fixed", "commented position"],
  ["inset:0", "inset"],
  ["inset-inline-start:0", "logical inset"],
  ["z-index:9999", "z-index"],
  ["transform:scale(50)", "cell transform"],
  ["scale:50", "cell scale"],
]) {
  eq(cell(css), "", `cell drops ${label}`);
}
eq(diagram("transform:translate(4px,2px)"), "transform:translate(4px,2px)", "diagram keeps its transform");

// --- 2. resource loads --------------------------------------------------------
for (const [css, label] of [
  ["background:url(https://evil.example/pixel)", "url()"],
  ["background:\\75 rl(https://evil.example/pixel)", "escaped url()"],
  ["background:url/**/(https://evil.example/pixel)", "commented url()"],
  ['background:image-set("https://evil.example/pixel" 1x)', "image-set string form"],
  ["background:url(data:image/png;base64,AAA)", "data url in a cell"],
]) {
  eq(cell(css), "", `cell drops ${label}`);
}
eq(diagram("fill:url(#gradient)"), "fill:url(#gradient)", "diagram keeps fragment paint ref");
eq(diagram("fill:url(https://evil.example/x)"), "", "diagram drops remote paint ref");

// --- 3. ordinary declarations survive verbatim --------------------------------
eq(cell("text-align:center;background:#fef08a"), "text-align:center;background:#fef08a", "cell shading/alignment kept");
eq(diagram("fill:#fff;stroke-width:1.5px"), "fill:#fff;stroke-width:1.5px", "diagram paint kept");

// --- 4. mermaid stylesheet scoping --------------------------------------------
const sheet = scrubMermaidStyleSheet([
  "#d1 .node rect{fill:red}",
  "#d1 .node, #d1 .edge{stroke:blue}",
  ":root:has(#x){opacity:0}",
  "body{display:none}",
  '#d1 ~ div{display:none}',
  "#d1 + div{display:none}",
  "#d1 .node:has(> rect){fill:green}",
  '[href="#"]{color:red}',
  "@keyframes dash{to{stroke-dashoffset:10}}",
  "@keyframes osler-shimmer{to{opacity:0}}",
  "@media (min-width:1px){#d1 .node{fill:pink} body{display:none}}",
  "#d1 .node{\\70 osition:fixed;fill:gold}",
].join(""));
has(sheet, "#d1 .node rect{fill:red}", "id-anchored rule kept");
has(sheet, "#d1 .edge{stroke:blue}", "id-anchored selector list kept");
lacks(sheet, ":root", ":root:has(#) rule dropped");
lacks(sheet, "body{", "unscoped body rule dropped");
lacks(sheet, "~ div", "sibling combinator rule dropped");
lacks(sheet, "+ div", "adjacent combinator rule dropped");
lacks(sheet, ":has", ":has rule dropped");
lacks(sheet, '[href="#"]', "attribute-# rule dropped");
has(sheet, "@keyframes dash", "mermaid keyframes kept");
lacks(sheet, "osler-shimmer", "global keyframes redefinition dropped");
has(sheet, "#d1 .node{fill:pink}", "scoped rule inside @media kept");
lacks(sheet, "osition:fixed", "escaped position inside a kept rule dropped");
has(sheet, "fill:gold", "sibling declaration in that rule kept");

// --- 5. no-DOM fallback drops style outright ----------------------------------
const fallback = sanitizeMermaidSvg(
  '<svg id="d1"><style>:root:has(#x){opacity:0}</style>' +
  '<g style="\\70 osition:fixed"><rect width="1" height="1"/></g></svg>',
);
lacks(fallback, "<style", "fallback drops the style element");
lacks(fallback, "osition:fixed", "fallback drops the style attribute");
has(fallback, "<rect", "fallback keeps the diagram shapes");

// --- 6. rehype plugin: cells scrubbed, iframes pinned --------------------------
const tree = {
  type: "root",
  children: [
    { type: "element", tagName: "td", properties: { style: "\\70 osition:fixed;background:#fff" }, children: [] },
    { type: "element", tagName: "iframe", properties: { src: "/admin", allow: "camera", srcDoc: "<p>x</p>" }, children: [] },
  ],
};
authoredHtmlScrubber()(tree);
eq(tree.children[0].properties.style, "background:#fff", "plugin scrubs the cell style");
eq(tree.children[1].properties.sandbox, AUTHORED_FRAME_SANDBOX, "plugin pins the iframe sandbox");
eq(tree.children[1].properties.referrerPolicy, "no-referrer", "plugin pins the iframe referrer policy");
eq("allow" in tree.children[1].properties, false, "plugin drops authored allow");
eq("srcDoc" in tree.children[1].properties, false, "plugin drops authored srcDoc");

if (failures.length) {
  console.error(`test:css-scrub - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:css-scrub - ok");
