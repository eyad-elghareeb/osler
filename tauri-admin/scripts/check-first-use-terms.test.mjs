// Run with: node --test tauri-admin/scripts/check-first-use-terms.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkFirstUseTerms } from "./check-first-use-terms.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  "frontend/views/migrations.js": read("frontend/views/migrations.js"),
  "frontend/views/instance.js": read("frontend/views/instance.js"),
  "frontend/views/content.js": read("frontend/views/content.js"),
  i18n: read("frontend/i18n.js"),
};
const base = { files: { ...files, i18n: files.i18n }, i18n: files.i18n };

test("each of the four words is explained once, where it first matters", () => {
  assert.deepEqual(checkFirstUseTerms(base), []);
});

test("an explanation removed from its view is caught", () => {
  const broken = {
    i18n: base.i18n,
    files: { ...base.files, "frontend/views/migrations.js": base.files["frontend/views/migrations.js"].replace('t("term.bucket")', 't("migrations.cloudBucketLabel")') },
  };
  assert.match(checkFirstUseTerms(broken).join("; "), /term\.bucket is not shown in frontend\/views\/migrations\.js/);
});

test("an explanation that only exists in English is caught", () => {
  const broken = { ...base, i18n: base.i18n.replace(/\n      "term\.binding": "الربط[^"]*",/, "") };
  assert.match(checkFirstUseTerms(broken).join("; "), /term\.binding is missing a translation/);
});

test("a one-line stub instead of an explanation is caught", () => {
  const broken = { ...base, i18n: base.i18n.replace(/"term\.uid": "uid: a pack's permanent identifier[^"]*"/, '"term.uid": "uid: the id"') };
  assert.match(checkFirstUseTerms(broken).join("; "), /term\.uid is too short to explain the word/);
});
