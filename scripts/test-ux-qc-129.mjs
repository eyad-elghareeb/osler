#!/usr/bin/env node
/** UX/QC round 129 regressions, from a real-browser review at desktop,
 * mobile and iPad widths, English and Arabic: the dashboard streak card's
 * "Change Goal" button measured 74x16px (63x16 in Arabic) — below the
 * 24px WCAG 2.5.8 minimum and far below the app's 44px finger target —
 * and the card's 7d/14d segmented toggle shrank to 28px tall at sm:
 * widths, which is iPad touch territory, not just mouse density.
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

/* Segmented items: coarse pointers keep 44px even where sm: shrinks to 28. */
{
  const css = read("src/app/globals.css");
  const coarseAt = css.indexOf("@media (pointer: coarse) {\n  .osler-segmented__item {");
  const itemAt = css.indexOf(".osler-segmented__item {");
  if (coarseAt === -1 || itemAt === -1 || coarseAt < itemAt) {
    failures.push("segmented coarse target: the pointer:coarse 44px rule must follow the base item rule");
  }
  has("src/app/globals.css", "min-height: 2.75rem;", "segmented coarse target height");
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-129: ok");
