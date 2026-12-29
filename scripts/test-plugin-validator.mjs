#!/usr/bin/env node
/**
 * Plugin manifest validator contract: example validates, bad input refuses.
 *
 * CLAIM: runs: scripts/validate-plugin-manifest.mjs on the example source,
 * a bad manifest, --help and no arguments.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "runs: scripts/validate-plugin-manifest.mjs on the example source, a bad manifest, --help and no arguments";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "scripts", "validate-plugin-manifest.mjs");
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8" });

let r = run(["--help"]);
assert.equal(r.status, 0);
assert.match(r.stdout, /Usage:/);

r = run([
  "docs/examples/plugins/example-source/manifest.json",
  "--index", "docs/examples/plugins/example-source/index.json",
  "--json",
]);
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.equal(JSON.parse(r.stdout).ok, true);

const dir = mkdtempSync(join(tmpdir(), "osler-plugin-validator-"));
const bad = join(dir, "manifest.json");
writeFileSync(bad, JSON.stringify({ id: "Bad Id", version: "1", apiVersion: 2 }));
r = run([bad]);
assert.equal(r.status, 1);
assert.match(r.stdout, /FAIL/);

r = run([]);
assert.equal(r.status, 2);

console.log("OK  - plugin manifest validator: example valid, bad manifest refused, usage exit 2");
