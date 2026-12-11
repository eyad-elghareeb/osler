// Run with: node --test tauri-admin/scripts/check-version-parity.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkVersionParity } from "./check-version-parity.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  tauriConf: read("tauri.conf.json"),
  cargoToml: read("Cargo.toml"),
  cargoLock: read("Cargo.lock"),
  pages: {
    "frontend/index.html": read("frontend/index.html"),
    "frontend/instance-manager.html": read("frontend/instance-manager.html"),
  },
};

test("the manifest, the crate and the lock file carry one version", () => {
  assert.deepEqual(checkVersionParity(files), []);
});

test("the window and the crate disagreeing is caught", () => {
  const broken = { ...files, tauriConf: files.tauriConf.replace(/"version": "\d+\.\d+\.\d+"/, '"version": "9.9.9"') };
  assert.match(checkVersionParity(broken).join("; "), /tauri\.conf\.json says 9\.9\.9 and Cargo\.toml/);
});

test("a stale lock file is caught", () => {
  const broken = {
    ...files,
    cargoLock: files.cargoLock.replace(/name = "osler-admin"\nversion = "[^"]+"/, 'name = "osler-admin"\nversion = "0.0.1"'),
  };
  assert.match(checkVersionParity(broken).join("; "), /Cargo\.lock says 0\.0\.1/);
});

test("a version the tag cannot name cleanly is caught", () => {
  const broken = { ...files, tauriConf: files.tauriConf.replace(/"version": "[^"]+"/, '"version": "0.4.4-beta.1"') };
  assert.match(checkVersionParity(broken).join("; "), /not plain major\.minor\.patch/);
});

test("a missing version is caught rather than passing as empty", () => {
  const broken = { ...files, cargoToml: files.cargoToml.replace(/^version = "[^"]+"/m, "") };
  assert.match(checkVersionParity(broken).join("; "), /Cargo\.toml has no version/);
});

test("a stale version in the window's sidebar is caught", () => {
  const broken = {
    ...files,
    pages: { ...files.pages, "frontend/index.html": files.pages["frontend/index.html"].replace(/v\d+\.\d+\.\d+<\/div>/, "v0.4.2</div>") },
  };
  assert.match(checkVersionParity(broken).join("; "), /shows v0\.4\.2 while the app is/);
});

test("a sidebar with no version line at all is caught", () => {
  const broken = {
    ...files,
    pages: { "frontend/index.html": files.pages["frontend/index.html"].replace(/<div class="version"[^>]*>[^<]*<\/div>/, "") },
  };
  assert.match(checkVersionParity(broken).join("; "), /has no version line/);
});
