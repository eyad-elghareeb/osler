#!/usr/bin/env node
/** UX/QC round 129 regressions, from a real-browser review at desktop,
 * mobile and iPad widths, English and Arabic: the dashboard streak card's
 * "Change Goal" button measured 74x16px (63x16 in Arabic) — below the
 * 24px WCAG 2.5.8 minimum and far below the app's 44px finger target —
 * and the card's 7d/14d segmented toggle shrank to 28px tall at sm:
 * widths, which is iPad touch territory, not just mouse density. The
 * compact-spacing round later kept the 36px visual track and moved the
 * 44px coarse target into the global button halo.
 * CLAIM: source: the component and stylesheet text named below, read
 * from the working tree; the browser measurements are in the PR. */
const CLAIM = "source: the component and stylesheet text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const has = (path, needle, label) => {
  if (!read(path).includes(needle)) failures.push(`${label}: ${path} is missing ${JSON.stringify(needle)}`);
};

/* Change Goal: a 44px target whose negative margins keep the row height. */
has(
  "src/components/osler/streak-card.tsx",
  "-mx-2 -my-3.5 inline-flex min-h-11 items-center px-2",
  "change-goal target height",
);

/* Segmented items stay visually compact (28px item, 36px track); coarse
 * pointers keep a 44px finger target through the global button halo, not
 * by inflating the visual height back to 54px on iPad. */
{
  const css = read("src/app/globals.css");
  if (css.includes("@media (pointer: coarse) {\n  .osler-segmented__item {")) {
    failures.push("segmented coarse target: visual min-height must not return; the button halo carries the 44px target");
  }
  has("src/app/globals.css", "h-7 min-h-7", "segmented compact item height");
  has("src/app/globals.css", "width: max(100%, 44px);", "coarse button halo width");
  has("src/app/globals.css", "height: max(100%, 44px);", "coarse button halo height");
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-129: ok");
