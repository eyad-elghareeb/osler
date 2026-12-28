#!/usr/bin/env node
/** UX/QC round 137 regression, from a real-browser review at desktop,
 * mobile and iPad widths, English and Arabic: the study tracker's
 * Customize-board dialog gave every subject row the same accessible
 * names — eight "Subject label" inputs, eight 16x16px "Remove subject"
 * buttons and eight "Color" radiogroups of 20px swatches — so a screen
 * reader (or a finger) could not tell which subject a destructive
 * button belonged to, and below the sm breakpoint the colour picker
 * was hidden outright, leaving the subject colour unchangeable on a
 * phone. Rows now name their subject/field/option in both languages,
 * the delete buttons are 32px targets, the swatches meet the 24px
 * minimum, and on a phone the swatches wrap onto their own row.
 * CLAIM: source: the component and dictionary text named below, read
 * from the working tree; the browser measurements are in the PR. */
const CLAIM = "source: the component and dictionary text named below, read from the working tree";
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

const board = "src/components/osler/study-tracker/board-settings.tsx";
/* Every row control names the row it acts on. */
has(board, 'aria-label={t("studyTracker.settings.renameSubject", { name: label })}', "subject rename names the subject");
has(board, 'aria-label={t("studyTracker.settings.deleteSubject", { name: label })}', "subject delete names the subject");
has(board, 'aria-label={t("studyTracker.settings.renameField", { name: label })}', "field rename names the field");
has(board, 'aria-label={t("studyTracker.settings.deleteField", { name: label })}', "field delete names the field");
has(board, 'aria-label={t("studyTracker.settings.renameOption", { name: `${label} — ${o.label}` })}', "option rename names field and option");
has(board, 'aria-label={t("studyTracker.settings.deleteOption", { name: `${label} — ${o.label}` })}', "option delete names field and option");
has(board, 'aria-label={t("studyTracker.settings.color", { name: label })}', "colour radiogroup names the subject");
/* Targets: 32px delete buttons, 24px swatches, picker visible on phones. */
has(board, "flex size-8 shrink-0 items-center justify-center rounded-md", "delete buttons are 32px targets");
has(board, '"size-6 shrink-0 rounded-full transition-transform"', "swatches meet the 24px minimum");
has(board, 'className="order-last w-full sm:order-none sm:w-auto"', "colour picker wraps to its own row on a phone");
lacks(board, 'className="hidden sm:flex"', "colour picker is not hidden below sm");
lacks(board, '"size-5 shrink-0 rounded-full', "no 20px swatches");

/* Both dictionaries carry the named strings in the same commit. */
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  for (const key of ["color", "renameSubject", "deleteSubject", "renameField", "deleteField", "renameOption", "deleteOption"]) {
    const line = read(dict).split("\n").find((l) => l.includes(`"studyTracker.settings.${key}"`)) || "";
    if (!line.includes("{name}")) failures.push(`${dict}: studyTracker.settings.${key} does not interpolate {name}`);
  }
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-137: ok");
