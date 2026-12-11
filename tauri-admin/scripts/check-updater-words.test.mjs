// Run with: node --test tauri-admin/scripts/check-updater-words.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkUpdaterWords } from "./check-updater-words.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  updaterRs: read("src/instance_updater.rs"),
  updaterJs: read("frontend/views/instance-updater.js"),
  i18n: read("frontend/i18n.js"),
};

test("the Instance Updater speaks the window's language", () => {
  assert.deepEqual(checkUpdaterWords(files), []);
});

test("an English sentence creeping back into the Rust list is caught", () => {
  const broken = {
    ...files,
    updaterRs: files.updaterRs.replace(
      'PreservedPath { path: "public/osler-content/".into(), reason: "content".into() }',
      'PreservedPath { path: "public/osler-content/ (All question banks)".into(), reason: "content".into() }',
    ),
  };
  assert.match(checkUpdaterWords(broken).join("; "), /carries a sentence/);
});

test("dropping the reason is caught", () => {
  const broken = {
    ...files,
    updaterRs: files.updaterRs.replace('PreservedPath { path: "public/osler-content/".into(), reason: "content".into() }', 'PreservedPath { path: "public/osler-content/".into(), reason: "".into() }'),
  };
  assert.match(checkUpdaterWords(broken).join("; "), /unknown kept-path reason/);
});

test("a view that stops translating the reasons is caught", () => {
  const broken = { ...files, updaterJs: files.updaterJs.replace(/updater\.kept\./g, "updater.why.") };
  assert.match(checkUpdaterWords(broken).join("; "), /no longer translates why a path is kept/);
});

test("a view that stops translating the diff status is caught", () => {
  const broken = { ...files, updaterJs: files.updaterJs.replace(/updater\.diff\./g, "updater.state.") };
  assert.match(checkUpdaterWords(broken).join("; "), /no longer translates the diff status/);
});

test("a missing Arabic word is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('"updater.kept.secrets": "كل الأسرار والبيانات السرية",', "") };
  assert.match(checkUpdaterWords(broken).join("; "), /updater\.kept\.secrets is missing a translation/);
});

test("a word left identical in both languages is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('"updater.diff.added": "جديد",', '"updater.diff.added": "added",') };
  assert.match(checkUpdaterWords(broken).join("; "), /updater\.diff\.added is the same in both languages/);
});
