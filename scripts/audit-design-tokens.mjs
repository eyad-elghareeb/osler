#!/usr/bin/env node
/**
 * Design-token guard - `npm run audit:design-tokens`.
 *
 * Spacing, radius and elevation come from the token scale in
 * `src/app/globals.css` (see DESIGN.md "Spacing, borders, radius, elevation"):
 * the 4px Tailwind spacing scale, `rounded-xs|sm|md|lg|xl|2xl|full`, and
 * `shadow-e1..e4|glow|none`. Bare `rounded`/`shadow` are Tailwind's defaults
 * (4px / a stock shadow) - they look like tokens but bypass the scale, which
 * is how 200+ one-off surfaces drifted from the cards beside them. Arbitrary
 * `rounded-[Npx]` and the stock `shadow-xs|sm|md|lg|xl` steps are the same
 * drift with the value spelled out.
 *
 * The type floor is guarded here too: `--text-2xs` is the 11px meta step of
 * the 14/12/11 ladder (DESIGN.md "Typography"), and no visible text renders
 * below it. The token once sat at 0.75rem, indistinguishable from `text-xs`,
 * while the docs claimed an 11px floor - the value check below is what keeps
 * the token and the docs from drifting apart again.
 *
 * Exempt, deliberately:
 * - NBME / UrWorld exam skins: they keep their own classic exam chrome;
 *   Osler's radius scale would make them less consistent with that chrome,
 *   not more consistent overall.
 * - Files owned by an open PR when this guard landed (annotations-bar,
 *   admin AI settings): listed so the guard is green today and
 *   each entry is removed by the PR that next touches that file. Do not add
 *   new entries - fix the class instead.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const CLAIM = "source: class tokens in src tsx/css files against the radius, shadow and spacing token scale";

const roots = process.argv[2] ? [process.argv[2]] : ["src", "plugins"];
const EXEMPT = new Set([
  "src/components/osler/pdf-reader/annotations-bar.tsx",
  "src/components/osler/pdf-reader/ink-layer.tsx",
  "src/components/osler/pdf-reader/tool-icons.tsx",
  "src/app/admin/settings/page.tsx",
  "src/components/osler/admin/admin-ai-hub-section.tsx",
  "src/components/osler/admin/admin-api.ts",
  "src/components/osler/admin/ai-usage-chart.tsx",
  "src/components/osler/settings/ai-provider-section.tsx",
]);
const EXEMPT_DIRS = [
  "src/components/osler/qbank/nbme/",
  "src/components/osler/qbank/urworld/",
];
// A class token starts after whitespace/quote/backtick/colon (variant) and
// ends at whitespace/quote/backtick. The lookarounds keep `box-shadow`
// inside transition-[...] and prose uses of rounded/shadow legal.
const RULES = [
  [/(?<=[\s"'`:])rounded(?=[\s"'`]|$)/g, "bare `rounded` (Tailwind 4px default) - use rounded-xs"],
  [/(?<=[\s"'`:])rounded-\[\d+(?:\.\d+)?px\]/g, "arbitrary radius - use rounded-xs|sm|md|lg|xl|2xl"],
  [/(?<=[\s"'`:])shadow(?=[\s"'`]|$)/g, "bare `shadow` (Tailwind stock shadow) - use shadow-e1..e4"],
  [/(?<=[\s"'`:])shadow-(?:xs|sm|md|lg|xl|2xl)(?=[\s"'`]|$)/g, "stock shadow step - use shadow-e1..e4"],
  [/(?<=[\s"'`:])(?:p|px|py|pt|pb|ps|pe|m|mx|my|mt|mb|ms|me|gap|gap-x|gap-y)-\[\d+(?:\.\d+)?(?:px|rem)\]/g,
   "arbitrary spacing - use the 4px scale, or a named --osler-indent-* token for alignment indents"],
  [/(?<=[\s"'`:])text-\[(?:[0-9]|10)(?:\.\d+)?px\]/g,
   "sub-11px text - 11px (`text-2xs`) is the floor, Arabic x-height sits below the Latin faces"],
];
const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (/\.(tsx|css)$/.test(entry)) files.push(full); // .ts is prompts/logic, not class recipes
  }
}
for (const root of roots) walk(root);

const hits = [];
for (const file of files) {
  const rel = relative(process.cwd(), file).split("\\").join("/");
  if (EXEMPT.has(rel) || EXEMPT_DIRS.some((d) => rel.startsWith(d))) continue;
  const lines = readFileSync(file, "utf8").split("\n");
  let inBlock = false;
  lines.forEach((line, i) => {
    const wasInBlock = inBlock;
    if (line.includes("/*") && !line.includes("*/")) inBlock = true;
    else if (inBlock && line.includes("*/")) inBlock = false;
    if (wasInBlock || line.includes("/*")) return; // class strings never contain a comment opener
    // Comments explain the scale; they are not surfaces. Skip comment lines
    // and block-comment continuations so prose naming a banned class (this
    // file's own header, globals.css token notes) stays legal.
    const trimmed = line.trimStart();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
    for (const [re, why] of RULES) {
      for (const m of line.matchAll(re)) hits.push(`${rel}:${i + 1}  ${m[0]}  - ${why}`);
    }
  });
}
// The meta step itself: exactly 11px, distinct from `text-xs` (12px).
const globals = readFileSync(join("src", "app", "globals.css"), "utf8");
const metaStep = globals.match(/--text-2xs:\s*([0-9.]+rem)/)?.[1];
if (metaStep !== "0.6875rem") {
  hits.push(`src/app/globals.css  --text-2xs is ${metaStep ?? "missing"} - the meta step is 0.6875rem (11px), the floor of the 14/12/11 ladder`);
}
if (hits.length) {
  console.error(`design-token audit: ${hits.length} off-scale value(s)\n` + hits.join("\n"));
  process.exit(1);
}
console.log(`design-token audit: clean (${files.length} files, radius/shadow/spacing/type floor on token scale)`);
