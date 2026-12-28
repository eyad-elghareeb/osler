#!/usr/bin/env node
/** UX/QC round 135 regression, from a real-browser review at desktop,
 * mobile and iPad widths, English and Arabic: the notes tag-filter chips
 * (notes page toolbar and the in-session notes panel) were hand-rolled
 * 24px-tall buttons (28px in Arabic) whose active state existed in colour
 * alone — no aria-pressed, no focus ring recipe. The global search kind
 * chips already carry the canonical recipe (min-h-8, px-3, text-xs,
 * aria-pressed, focus ring); both notes surfaces now use it too. The tag
 * text itself is the student's own, so no new strings ship.
 * CLAIM: source: the component text named below, read from the working
 * tree; the browser measurements are in the PR. */
const CLAIM = "source: the component text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const has = (path, needle, label) => {
  if (!read(path).includes(needle)) failures.push(`${label}: ${path} is missing ${JSON.stringify(needle)}`);
};
const lacks = (path, needle, label) => {
  if (read(path).includes(needle)) failures.push(`${label}: ${path} still contains ${JSON.stringify(needle)}`);
};

const recipe =
  "min-h-8 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40";

/* The canonical chip recipe this aligns to really exists. */
has("src/components/osler/global-search-panel.tsx", recipe, "search kind chips carry the canonical recipe");
has("src/components/osler/global-search-panel.tsx", "aria-pressed={kindFilter === chip.kind}", "search chips announce selection");

/* Notes page toolbar chips. */
const studio = "src/components/osler/notes-studio.tsx";
has(studio, "aria-pressed={tagFilter === tag}", "studio tag chip announces selection");
has(studio, recipe, "studio tag chip uses the canonical recipe");
lacks(studio, '"px-2 py-0.5 rounded-full text-2xs border transition-colors"', "no 24px studio tag chip");

/* In-session notes panel chips. */
const panel = "src/components/osler/notes-panel.tsx";
has(panel, "aria-pressed={active}", "panel tag chip announces selection");
has(panel, recipe, "panel tag chip uses the canonical recipe");
lacks(panel, '"px-2 py-0.5 rounded-full text-2xs font-medium border transition-colors"', "no 24px panel tag chip");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-135: ok");
