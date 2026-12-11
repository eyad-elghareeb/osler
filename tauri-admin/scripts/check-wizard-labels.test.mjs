// Run with: node --test tauri-admin/scripts/check-wizard-labels.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkWizardLabels } from "./check-wizard-labels.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  wizardJs: read("frontend/views/wizard.js"),
  i18nJs: read("frontend/i18n.js"),
};

test("every wizard step has a title in both languages, and the chip uses it", () => {
  assert.deepEqual(checkWizardLabels(files), []);
});

test("a chip that prints the constant again is caught", () => {
  const broken = { ...files, wizardJs: files.wizardJs.replace("stepTitle(s)", "s.label") };
  assert.match(checkWizardLabels(broken).join("; "), /prints a constant/);
});

test("a step with no Arabic title is caught", () => {
  const broken = { ...files, i18nJs: files.i18nJs.replace(/"wizard\.step\.review\.title"/g, '"wizard.step.review.titleX"') };
  assert.match(checkWizardLabels(broken).join("; "), /step review is missing a title/);
});
