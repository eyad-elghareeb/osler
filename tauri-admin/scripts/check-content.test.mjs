// Run with: node --test tauri-admin/scripts/check-content.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkContent, problemKinds } from "./check-content.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  contentRs: read("src/content.rs"),
  contentJs: read("frontend/views/content.js"),
  i18n: read("frontend/i18n.js"),
  mainJs: read("frontend/main.js"),
  libRs: read("src/lib.rs"),
  commandsRs: read("src/commands.rs"),
  mainRs: read("src/main.rs"),
};

test("the content view reports every type and writes nothing", () => {
  assert.deepEqual(checkContent(files), []);
});

test("the five types are all read", () => {
  assert.deepEqual(problemKinds(files.contentRs).length > 0, true);
  for (const kind of ["qbank", "flashcard", "library", "osce", "videos"]) {
    assert.match(files.contentRs, new RegExp(`"${kind}"`));
  }
});

test("a write creeping into the module is caught", () => {
  const broken = { ...files, contentRs: files.contentRs + "\nfn save(p: &std::path::Path) { let _ = std::fs::write(p, \"\"); }\n" };
  assert.match(checkContent(broken).join("; "), /must stay read-only/);
});

test("an English sentence built in Rust is caught", () => {
  const broken = {
    ...files,
    contentRs: files.contentRs.replace('"count": times,', '"detail": format!("{} packs share this uid", times),'),
  };
  const found = checkContent(broken).join("; ");
  assert.match(found, /builds a user-facing sentence with format!/);
  assert.match(found, /no longer carries its count/);
});

test("a problem kind with no label in the view is caught", () => {
  const broken = { ...files, contentJs: files.contentJs.replace('"empty-pack": "content.problem.emptyPack",\n', "") };
  assert.match(checkContent(broken).join("; "), /no label for the "empty-pack" problem/);
});

test("a problem label with no Arabic translation is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace('"content.problem.missingFile": "ملف مذكور في الحزمة ناقص",', ""),
  };
  assert.match(checkContent(broken).join("; "), /content\.problem\.missingFile is missing a translation/);
});

test("an untranslated label is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace('"content.problem.emptyPack": "حزمة فاضية",', '"content.problem.emptyPack": "A pack is empty",'),
  };
  assert.match(checkContent(broken).join("; "), /content\.problem\.emptyPack is the same in both languages/);
});

test("dropping the sidebar entry is caught", () => {
  const broken = { ...files, mainJs: files.mainJs.replace('{ route: "content",', '{ route: "content-removed",') };
  assert.match(checkContent(broken).join("; "), /no sidebar entry/);
});

test("losing the command registration is caught", () => {
  const broken = { ...files, mainRs: files.mainRs.replace("commands::content_report,", "") };
  assert.match(checkContent(broken).join("; "), /not registered with the runtime/);
});

test("losing the duplicate count translation is caught", () => {
  const broken = { ...files, contentJs: files.contentJs.replace(/content\.problem\.duplicateDetail/g, "content.problem.duplicateUid") };
  assert.match(checkContent(broken).join("; "), /no longer translates the duplicate-uid count/);
});
