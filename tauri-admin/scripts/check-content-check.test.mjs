// Run with: node --test tauri-admin/scripts/check-content-check.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkContentCheck } from "./check-content-check.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  contentJs: read("frontend/views/content.js"),
  validatorJs: read("frontend/content-validate.js"),
  i18n: read("frontend/i18n.js"),
};

test("the import check reads, refuses what is wrong, and counts what it would create", () => {
  assert.deepEqual(checkContentCheck(files), []);
});

test("a write command creeping into the check is caught", () => {
  const broken = { ...files, contentJs: files.contentJs.replace('invoke("load_file", { path })', 'invoke("save_file", { path })') };
  assert.match(checkContentCheck(broken).join("; "), /calls save_file/);
});

test("accepting a uid the site already has is caught", () => {
  const broken = { ...files, validatorJs: files.validatorJs.replace('else if (known.has(uid)) problems.push({ code: "uid-already-on-site", detail: uid });', "") };
  assert.match(checkContentCheck(broken).join("; "), /already exists on the site is accepted/);
});

test("filling in a missing title instead of refusing is caught", () => {
  const broken = { ...files, validatorJs: files.validatorJs.replace('if (!title) problems.push({ code: "title-missing", detail: uid || where });', "") };
  assert.match(checkContentCheck(broken).join("; "), /a missing title is refused/);
});

test("a problem with no sentence in one language is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/\n      "content\.check\.uidShape": "الـ uid[^"]*",/, "") };
  assert.match(checkContentCheck(broken).join("; "), /content\.check\.uidShape is missing a translation/);
});
