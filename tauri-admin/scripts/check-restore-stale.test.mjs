// Run with: node --test tauri-admin/scripts/check-restore-stale.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkRestoreStale } from "./check-restore-stale.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsJs = readFileSync(join(here, "..", "frontend", "views", "migrations.js"), "utf8");

test("both restore paths ask before undoing later work", () => {
  assert.deepEqual(checkRestoreStale({ migrationsJs }), []);
});

test("a path that ignores the refusal is caught", () => {
  const broken = migrationsJs.replace("if (res && res.stale) {", "if (false) {");
  assert.match(checkRestoreStale({ migrationsJs: broken }).join("; "), /does not handle a refused/);
});

test("a path that never restores anyway is caught", () => {
  const broken = migrationsJs.replace(/force: true/g, "force: false");
  assert.match(checkRestoreStale({ migrationsJs: broken }).join("; "), /never asks the backend/);
});
