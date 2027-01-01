#!/usr/bin/env node
/** UX/QC round 140 regression, from a real-browser general round at
 * 412, 820 and 1280px, light and dark, English and Arabic, over the
 * dashboard, QBank, Library, Notes, Learn, plugins/settings and
 * search (84 combinations, no horizontal overflow, no console
 * errors). Two defects were found on the Settings -> Plugins surface:
 *
 * - On mobile the section title rendered twice, once from the
 *   settings shell's subpage header and once from the section's own
 *   h2, the only settings section that repeats it. The section
 *   heading is now desktop-only, where the shell titles the page
 *   ("Settings") instead of the section.
 * - Arabic strings glued the conjunction to a following Latin proper
 *   noun ("الإضافات وAnki"), which renders as "Ankiو" at the start of
 *   the RTL line and reads as a typo. Every و directly before a Latin
 *   capital in the Arabic dictionaries now carries its space
 *   ("الإضافات و Anki", "الصوت و OSCE", ...).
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

/* The plugins section heading must not repeat the mobile shell title. */
has(
  "src/components/osler/settings/plugins-section.tsx",
  '<h2 className="hidden text-xl font-bold tracking-tight md:block">{t("plugins.title")}</h2>',
  "plugins section heading is desktop-only",
);

/* No Arabic conjunction glued to a Latin proper noun, in any split. */
for (const dict of [
  "src/lib/osler/i18n/ar.ts",
  "src/lib/osler/i18n/ar-admin.ts",
  "src/lib/osler/i18n/ar-walkthrough.ts",
]) {
  const glued = read(dict).match(/و[A-Z][A-Za-z]*/g);
  if (glued) failures.push(`${dict} still glues و to a Latin noun: ${[...new Set(glued)].join(", ")}`);
}
has("src/lib/osler/i18n/ar.ts", '"settings.section.plugins": "الإضافات و Anki"', "plugins section label spaced");
has("src/lib/osler/i18n/ar.ts", '"plugins.title": "الإضافات و Anki"', "plugins title spaced");

if (failures.length) {
  console.error(`test-ux-qc-140: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log("test-ux-qc-140: OK");
