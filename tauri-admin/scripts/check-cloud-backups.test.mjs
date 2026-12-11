// Run with: node --test tauri-admin/scripts/check-cloud-backups.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkCloudBackups } from "./check-cloud-backups.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  migrationsJs: read("frontend/views/migrations.js"),
  i18nJs: read("frontend/i18n.js"),
  r2Rs: read("src/r2_backup.rs"),
};

test("pruning asks first, the empty state is shown, and no bucket is created", () => {
  assert.deepEqual(checkCloudBackups(files), []);
});

test("a prune that skips the confirmation is caught", () => {
  const broken = { ...files, migrationsJs: files.migrationsJs.replace(/migrations\.cloudPruneConfirm/g, "migrations.cloudPruneTypo") };
  assert.match(checkCloudBackups(broken).join("; "), /without first showing/);
});

test("the backend creating a bucket is caught", () => {
  const broken = { ...files, r2Rs: files.r2Rs + '\n// wrangler r2 bucket create osler-backups\n' };
  assert.match(checkCloudBackups(broken).join("; "), /creates a bucket/);
});

test("a language that loses the card's words is caught", () => {
  const broken = { ...files, i18nJs: files.i18nJs.replace(/"migrations\.cloudTitle"/g, '"migrations.cloudTitleTypo"') };
  assert.match(checkCloudBackups(broken).join("; "), /missing migrations\.cloudTitle/);
});
