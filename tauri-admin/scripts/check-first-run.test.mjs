// Run with: node --test tauri-admin/scripts/check-first-run.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkFirstRun } from "./check-first-run.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  instancesJs: read("frontend/views/instances.js"),
  i18n: read("frontend/i18n.js"),
};

test("a new window offers the three first steps, in both languages", () => {
  assert.deepEqual(checkFirstRun(files), []);
});

test("a step that only describes itself and does nothing is caught", () => {
  const broken = { ...files, instancesJs: files.instancesJs.replace('go: () => addFolder()', 'go: () => {}') };
  assert.match(checkFirstRun(broken).join("; "), /does not open the folder picker/);
});

test("an untranslated line is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(
      '"firstRun.newAction": "ابدأ instance جديدة"',
      '"firstRun.newAction": "Create an instance"'
    ),
  };
  assert.match(checkFirstRun(broken).join("; "), /firstRun\.newAction is the same in both languages/);
});

test("a missing key is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('      "firstRun.later": "These three steps stay on this page, so closing the app now loses nothing.",\n', "") };
  assert.match(checkFirstRun(broken).join("; "), /firstRun\.later is missing a translation/);
});

test("going back to a bare empty card is caught", () => {
  const broken = { ...files, instancesJs: files.instancesJs.replace("body.appendChild(firstRunPanel());", "body.appendChild(el(\"div\", {}, t(\"instances.emptyTitle\")));") };
  assert.match(checkFirstRun(broken).join("; "), /no longer renders the first-run panel/);
});
