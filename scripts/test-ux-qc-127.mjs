#!/usr/bin/env node
/** UX/QC round 127 regressions, from a real-browser review at desktop,
 * mobile and iPad widths, English and Arabic: the NBME stem column stayed
 * capped at 56vw on narrow screens because the zoom caps outranked the
 * ≤900px full-width rule, the Review tab's group and explanation toggles
 * were 20px-tall touch targets, and the streak milestone read
 * "7 to 7 days" for a student seven days from a seven-day streak.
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
const lacks = (path, needle, label) => {
  if (read(path).includes(needle)) failures.push(`${label}: ${path} still contains ${JSON.stringify(needle)}`);
};

/* NBME: the narrow full-width stem must be restated after the zoom caps,
 * at matching specificity, or the caps win and the stem squeezes. */
{
  const css = read("src/components/osler/qbank/nbme/nbme.module.css");
  const zoomAt = css.indexOf(".zoom200 .column");
  const narrowAt = css.indexOf(".skin .column { max-width: 100%; }");
  if (zoomAt === -1 || narrowAt === -1 || narrowAt < zoomAt) {
    failures.push("nbme narrow stem: the ≤900px full-width rule must follow the zoom caps");
  }
}

/* Review tab: disclosure toggles are finger-sized. */
has("src/components/osler/qbank/review-tab.tsx", "flex min-h-10 w-full items-center gap-2", "review group toggle height");
has("src/components/osler/qbank/review-tab.tsx", "inline-flex min-h-9 items-center gap-1 rounded-full", "review explanation toggle height");

/* Streak milestone: say what the numbers mean, in both dictionaries. */
has("src/lib/osler/i18n/en.ts", '"dash.streak.nextMilestone": "{n} days to a {milestone}-day streak"', "milestone wording en");
lacks("src/lib/osler/i18n/en.ts", '"{n} to {milestone} days"', "milestone wording en old");
has("src/lib/osler/i18n/ar.ts", '"dash.streak.nextMilestone": "باقي {n} يوم على إكمال {milestone} يوم متتالية"', "milestone wording ar");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-127: ok");
