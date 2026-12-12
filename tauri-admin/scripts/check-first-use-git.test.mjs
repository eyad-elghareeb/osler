// Run with: node --test tauri-admin/scripts/check-first-use-git.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkFirstUseGit } from "./check-first-use-git.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = { gitJs: read("frontend/views/git.js"), configJs: read("frontend/views/config.js"), i18n: read("frontend/i18n.js") };

test("the git words are explained once, on the page that uses them", () => {
  assert.deepEqual(checkFirstUseGit(files), []);
});

test("an explanation dropped from the page is caught", () => {
  const broken = { ...files, gitJs: files.gitJs.replace('t("git.termPush")', 't("git.push")') };
  assert.match(checkFirstUseGit(broken).join("; "), /git\.termPush is not shown/);
});

test("the banner going back to a bare schema number is caught", () => {
  const broken = { ...files, configJs: files.configJs.replace('t("config.wizard.schema", { version: String(cfg.schemaVersion ?? 1) })', '" · schema v" + (cfg.schemaVersion ?? 1)') };
  assert.match(checkFirstUseGit(broken).join("; "), /schema v/);
});

test("a banner with no way to finish setup is caught", () => {
  const broken = { ...files, configJs: files.configJs.replace('t("config.wizard.finish")', 't("config.wizard.pendingPlain")') };
  assert.match(checkFirstUseGit(broken).join("; "), /no way to finish setup|is not shown/);
});

test("a stub instead of an explanation is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/"git\.termPull": "Getting the latest[^"]*"/, '"git.termPull": "Pull means pull."') };
  assert.match(checkFirstUseGit(broken).join("; "), /git\.termPull is too short/);
});
