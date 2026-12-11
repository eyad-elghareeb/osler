// Run with: node --test tauri-admin/scripts/check-migrations-plain.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkMigrationsPlain } from "./check-migrations-plain.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = { migrationsJs: read("frontend/views/migrations.js"), i18n: read("frontend/i18n.js") };

test("the migrations page says nothing is broken before it asks for anything", () => {
  assert.deepEqual(checkMigrationsPlain(files), []);
});

test("dropping the reassurance is caught", () => {
  const broken = { ...files, migrationsJs: files.migrationsJs.replace('t("migrations.reassure")', 't("migrations.subtitle")') };
  assert.match(checkMigrationsPlain(broken).join("; "), /no longer opens by saying nothing is broken/);
});

test("shorthand creeping back onto a button is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace('"migrations.putBack": "Go back to this point"', '"migrations.putBack": "Put it back"'),
  };
  assert.match(checkMigrationsPlain(broken).join("; "), /back to the shorthand "Put it back"/);
});

test("a reassurance that only exists in English is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/\n      "migrations\.reassure": "مفيش[^"]*",/, "") };
  assert.match(checkMigrationsPlain(broken).join("; "), /migrations\.reassure is missing a translation/);
});

test("a reassurance that stops promising an undo is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(
      /"migrations\.reassure": "Nothing here is broken[^"]*"/,
      '"migrations.reassure": "Nothing here is broken, and this page is safe to use whenever you need it to be used."',
    ),
  };
  assert.match(checkMigrationsPlain(broken).join("; "), /no longer says both that nothing is broken and that it can be undone/);
});
