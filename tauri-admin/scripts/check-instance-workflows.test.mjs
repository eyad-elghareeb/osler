// Run with: node --test tauri-admin/scripts/check-instance-workflows.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkInstanceWorkflows, dispatchedWorkflows, copiedInstanceFiles } from "./check-instance-workflows.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const read = (p) => readFileSync(join(repo, p), "utf8");

const names = ["deploy.yml", "migrate.yml", "update.yml"];
const files = {
  githubRs: read("tauri-admin/src/github.rs"),
  configRs: read("tauri-admin/src/config.rs"),
  tauriConf: read("tauri-admin/tauri.conf.json"),
  workflows: Object.fromEntries(
    names.map((n) => [n, existsSync(join(repo, ".github/workflows", n)) ? read(`.github/workflows/${n}`) : undefined]),
  ),
  scripts: readdirSync(join(repo, "scripts")).map((f) => `scripts/${f}`),
};

test("every workflow the app dispatches is shipped in a generated instance", () => {
  assert.deepEqual(checkInstanceWorkflows(files), []);
});

test("the three dispatched names are read out of github.rs", () => {
  assert.deepEqual(dispatchedWorkflows(files.githubRs), names.slice().sort());
  assert.deepEqual(copiedInstanceFiles(files.configRs).sort(), names.map((n) => `.github/workflows/${n}`).sort());
});

test("a workflow dropped from the generator is caught", () => {
  const broken = {
    ...files,
    configRs: files.configRs.replace('    ".github/workflows/migrate.yml",\n', ""),
  };
  assert.match(checkInstanceWorkflows(broken).join("; "), /migrate\.yml is dispatched by the app but the generator does not copy it/);
});

test("a workflow missing from the bundle is caught", () => {
  const conf = JSON.parse(files.tauriConf);
  delete conf.bundle.resources["../.github/workflows/update.yml"];
  const broken = { ...files, tauriConf: JSON.stringify(conf) };
  assert.match(checkInstanceWorkflows(broken).join("; "), /update\.yml is not bundled/);
});

test("a workflow that also runs on push is caught", () => {
  const broken = {
    ...files,
    workflows: { ...files.workflows, "deploy.yml": files.workflows["deploy.yml"].replace("on:\n  workflow_dispatch:", "on:\n  push:\n    branches: [main]\n  workflow_dispatch:") },
  };
  assert.match(checkInstanceWorkflows(broken).join("; "), /deploy\.yml also runs on push/);
});

test("a workflow without a manual trigger is caught", () => {
  const broken = {
    ...files,
    workflows: { ...files.workflows, "migrate.yml": files.workflows["migrate.yml"].replace("  workflow_dispatch:", "  schedule:") },
  };
  const found = checkInstanceWorkflows(broken).join("; ");
  assert.match(found, /migrate\.yml has no workflow_dispatch trigger/);
});

test("a workflow running a guard script an instance does not get is caught", () => {
  const broken = { ...files, scripts: files.scripts.filter((s) => !s.endsWith("update-guard.test.mjs")) };
  assert.match(checkInstanceWorkflows(broken).join("; "), /update\.yml runs scripts\/update-guard\.test\.mjs/);
});

test("a renamed workflow in github.rs is caught", () => {
  const broken = { ...files, githubRs: files.githubRs.replace('DEPLOY_WORKFLOW_FILE: &str = "deploy.yml"', 'DEPLOY_WORKFLOW_FILE: &str = "deploy-v2.yml"') };
  const found = checkInstanceWorkflows(broken).join("; ");
  assert.match(found, /deploy-v2\.yml is dispatched by the app but the generator does not copy it/);
});
