// Run with: node --test tauri-admin/scripts/check-cli-proof.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkCliProof, checkCargoMainBinary } from "./check-cli-proof.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", "..", p), "utf8");
const files = { releaseYml: read(".github/workflows/release.yml") };
const crate = { cargoToml: read("tauri-admin/Cargo.toml") };

test("the cli proof grants what it reads and writes its evidence even when it fails", () => {
  assert.deepEqual(checkCliProof(files), []);
});

test("dropping actions: read is caught", () => {
  const broken = {
    releaseYml: files.releaseYml.replace("      actions: read\n", ""),
  };
  assert.match(checkCliProof(broken).join("; "), /does not grant contents: write and actions: read/);
});

test("a read-only token on the portable job is caught", () => {
  const broken = {
    releaseYml: files.releaseYml.replace(
      "    permissions:\n      contents: write\n    steps:",
      "    permissions:\n      contents: read\n    steps:"
    ),
  };
  assert.match(checkCliProof(broken).join("; "), /portable job does not grant contents: write/);
});

test("uploading the evidence only on success is caught", () => {
  const broken = {
    releaseYml: files.releaseYml.replace(
      "        if: always()\n        with:\n          name: cli-evidence",
      "        with:\n          name: cli-evidence"
    ),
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

test("a snake_case token fixture is caught", () => {
  const broken = { releaseYml: files.releaseYml.replace('avatarUrl = ""', 'avatar_url = ""') };
  assert.match(checkCliProof(broken).join("; "), /snake_case/);
});

test("the crate names its window binary as the default run target", () => {
  assert.deepEqual(checkCargoMainBinary(crate), []);
});

test("dropping default-run is caught", () => {
  const broken = { cargoToml: crate.cargoToml.replace(/^default-run = "[^"]+"\n/m, "") };
  assert.match(checkCargoMainBinary(broken).join("; "), /declares no default-run/);
});

test("pointing default-run at the console binary is caught", () => {
  const broken = { cargoToml: crate.cargoToml.replace(/^default-run = "osler-admin"/m, 'default-run = "osler"') };
  assert.match(checkCargoMainBinary(broken).join("; "), /not the window binary/);
});
