#!/usr/bin/env node
/** UX/QC round 132 regressions, from a real-browser review of the first-run
 * onboarding wizard at desktop, mobile (390x844) and iPad (820x1180),
 * English and Arabic: changing step left keyboard focus on the Continue
 * button while the card swapped underneath it (no live region, heading not
 * focusable), so a screen reader announced nothing new and the next Tab
 * left the wizard instead of reaching the step's own controls; the goal
 * presets, language cards and content-language pills carried no
 * aria-pressed, so the selected option was visual-only (the theme step
 * already announced it); the language card's native name was aligned to
 * the far edge of the card by its own dir attribute ("Arabic" at the
 * start, "العربية" detached at the opposite edge, mirrored in Arabic UI);
 * and the permissions step shipped two buttons both named "Allow".
 * The settings language section duplicates the onboarding picker and had
 * the same pressed/alignment defects.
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
const count = (path, needle, n, label) => {
  const got = read(path).split(needle).length - 1;
  if (got !== n) failures.push(`${label}: ${path} has ${got} x ${JSON.stringify(needle)}, expected ${n}`);
};

/* Wizard: focus lands on the new step group, never on first mount. */
const wizard = "src/components/osler/onboarding/onboarding-wizard.tsx";
has(wizard, "stepRef.current?.focus()", "step change moves focus");
has(wizard, "mountedRef", "first mount does not steal focus");
has(wizard, "tabIndex={-1}", "step group is programmatically focusable");
has(wizard, 'aria-label={t("onboarding.progress", { current: index + 1, total })}', "step group announces progress");

/* Language picker (onboarding + settings twin): pressed state, labelled
 * groups, native name pinned to the card's start edge. */
for (const path of [
  "src/components/osler/onboarding/language-step.tsx",
  "src/components/osler/settings/language-section.tsx",
]) {
  count(path, "aria-pressed={active}", 2, "language + content options announce selection");
  has(path, 'role="group" aria-label={t("settings.language.uiLang")}', "interface-language group is labelled");
  has(path, 'role="group" aria-label={t("settings.language.contentLang")}', "content-language group is labelled");
  has(path, 'rtl ? "text-right" : "text-left"', "native name aligns to card start, not its own dir edge");
}

/* Goal step: presets and the custom toggle announce selection; the toggle
 * names the field it reveals. */
const goal = "src/components/osler/onboarding/goal-step.tsx";
has(goal, 'role="group" aria-label={t("onboarding.goal.selectTarget")}', "goal presets group is labelled");
has(goal, "aria-pressed={active}", "goal preset announces selection");
has(goal, "aria-pressed={isCustom}", "custom toggle announces selection");
has(goal, 'aria-controls="onboarding-goal-custom"', "custom toggle controls its field");
has(goal, 'id="onboarding-goal-custom"', "custom field carries the controlled id");

/* Permissions: the two Allow buttons are distinguishable by name. */
has(
  "src/components/osler/onboarding/permissions-step.tsx",
  'aria-label={`${t("onboarding.permissions.allow")}: ${t(titleKey)}`}',
  "Allow buttons name their permission",
);

if (failures.length) {
  console.error("test-ux-qc-132 failures:");
  for (const f of failures) console.error(" -", f);
  process.exit(1);
}
console.log("test-ux-qc-132: ok");
