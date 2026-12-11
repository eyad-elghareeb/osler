// Run with: node --test tauri-admin/scripts/check-date-format.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkDateFormat } from "./check-date-format.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  migrationsJs: read("frontend/views/migrations.js"),
  mainJs: read("frontend/main.js"),
};

test("every timestamp in the migrations view goes through one formatter", () => {
  assert.deepEqual(checkDateFormat(files), []);
});

test("a locally formatted date is caught", () => {
  const broken = { ...files, migrationsJs: files.migrationsJs + '\nconst when = new Date(x * 1000).toLocaleString();\n' };
  assert.match(checkDateFormat(broken).join("; "), /formatted locally/);
});

test("Arabic losing Western digits is caught", () => {
  const broken = { ...files, mainJs: files.mainJs.replaceAll('"ar-EG-u-nu-latn"', '"ar"') };
  assert.match(checkDateFormat(broken).join("; "), /Western digits/);
});

test("a numeric month is caught", () => {
  const broken = { ...files, mainJs: files.mainJs.replace('month: "short"', 'month: "2-digit"') };
  assert.match(checkDateFormat(broken).join("; "), /names the month/);
});
