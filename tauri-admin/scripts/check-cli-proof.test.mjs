// Run with: node --test tauri-admin/scripts/check-cli-proof.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkCliProof } from "./check-cli-proof.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", "..", p), "utf8");
const files = { releaseYml: read(".github/workflows/release.yml") };

test("the cli proof grants what it reads and writes its evidence even when it fails", () => {
  assert.deepEqual(checkCliProof(files), []);
});

test("dropping actions: read is caught", () => {
  const broken = {
    releaseYml: files.releaseYml.replace("      actions: read\n", ""),
  };
  assert.match(checkCliProof(broken).join("; "), /does not grant actions: read/);
});

test("uploading the evidence only on success is caught", () => {
  const broken = {
    releaseYml: files.releaseYml.replace("        if: always()\n        with:\n          name: cli-evidence", "        with:\n          name: cli-evidence"),
  };
  assert.match(checkCliProof(broken).join("; "), /not uploaded when a check fails/);
});

test("dropping the finally block is caught", () => {
  const broken = { releaseYml: files.releaseYml.replace("} finally {", "} if ($false) {") };
  assert.match(checkCliProof(broken).join("; "), /finally block/);
});

test("a release workflow with no cli-proof job is caught", () => {
  assert.match(checkCliProof({ releaseYml: "name: x\n" }).join("; "), /cli-proof job is gone/);
});
