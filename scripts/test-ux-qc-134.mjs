#!/usr/bin/env node
/** UX/QC round 134 regression, from a real-browser review at desktop,
 * mobile and iPad widths, English and Arabic: the profile streak
 * section's "30 Days / Activity" toggle was a hand-rolled pair of
 * buttons measuring 67x28px (60x28 in Arabic) even under coarse-pointer
 * emulation, and the selection existed in colour alone — no radiogroup,
 * no aria-checked/aria-pressed, both options in the tab order. Every
 * other segmented toggle uses the shared SegmentedControl, whose items
 * keep a 44px coarse-pointer target through the global button halo
 * (compact 36px visual track) and carry radio semantics with
 * roving focus. The profile toggle now uses it too, reusing the
 * existing bilingual labels (no new strings).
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

const profile = "src/components/osler/profile.tsx";
/* The toggle is the shared primitive, labelled by the section title. */
has(profile, "SegmentedControl,", "SegmentedControl imported from ui-primitives");
has(profile, '<SegmentedControl<"chart" | "heatmap">', "streak view toggle is a SegmentedControl");
has(profile, 'label={t("profile.streak.title")}', "radiogroup takes the existing bilingual section title");
has(profile, '{ value: "chart", label: t("profile.streak.days30") }', "chart option reuses its label");
has(profile, '{ value: "heatmap", label: t("profile.streak.modeActivity") }', "activity option reuses its label");
/* The hand-rolled 28px buttons are gone. */
lacks(profile, 'setView("chart")', "no hand-rolled chart button");
lacks(profile, 'setView("heatmap")', "no hand-rolled heatmap button");

/* The primitive really carries the semantics and target this relies on. */
const controls = "src/components/osler/ui-primitives/controls.tsx";
has(controls, 'role="radiogroup"', "primitive is a radiogroup");
has(controls, "aria-checked={selected}", "primitive announces the selection");
has(controls, "tabIndex={selected ? 0 : -1}", "primitive roves focus");
has("src/app/globals.css", "h-7 min-h-7", "segmented items stay visually compact");
has("src/app/globals.css", "height: max(100%, 44px);", "segmented items keep a 44px coarse-pointer halo target");
lacks("src/app/globals.css", "@media (pointer: coarse) {\n  .osler-segmented__item {", "segmented visual height is not inflated on coarse pointers");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-134: ok");
