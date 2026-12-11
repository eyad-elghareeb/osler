// Run with: node --test tauri-admin/scripts/check-restore-proof.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkRestoreProof } from "./check-restore-proof.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  migrationsJs: read("frontend/views/migrations.js"),
  i18nJs: read("frontend/i18n.js"),
  d1Rs: read("src/d1.rs"),
};

test("both restore paths check, and the backend refuses without a check", () => {
  assert.deepEqual(checkRestoreProof(files), []);
});

test("a path that skips the check is caught", () => {
  const broken = { ...files, migrationsJs: files.migrationsJs.replace(/await ensureRestoreProof\(\)/g, "true") };
  assert.match(checkRestoreProof(broken).join("; "), /does not run the restore check/);
});

test("a path that ignores the refusal is caught", () => {
  const broken = { ...files, migrationsJs: files.migrationsJs.replace(/res && res\.needsProof/g, "false") };
  assert.match(checkRestoreProof(broken).join("; "), /ignores the backend refusing/);
});

test("a backend that stops consulting the record is caught", () => {
  const broken = { ...files, d1Rs: files.d1Rs.replace(/proof_is_fresh\(&proof, now_secs\(\)\)/g, "true") };
  assert.match(checkRestoreProof(broken).join("; "), /does not consult the recorded check/);
});

test("a language that loses the check's words is caught", () => {
  const broken = { ...files, i18nJs: files.i18nJs.replace(/"migrations\.proofDone"/g, '"migrations.proofDoneTypo"') };
  assert.match(checkRestoreProof(broken).join("; "), /missing migrations\.proofDone/);
});
