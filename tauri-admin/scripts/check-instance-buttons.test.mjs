// Run with: node --test tauri-admin/scripts/check-instance-buttons.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkInstanceButtons } from "./check-instance-buttons.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = { instancesJs: read("frontend/views/instances.js"), i18n: read("frontend/i18n.js") };

test("the repository update is in plain sight and the local one is a choice", () => {
  assert.deepEqual(checkInstanceButtons(files), []);
});

test("demoting the repository button is caught", () => {
  const broken = {
    ...files,
    instancesJs: files.instancesJs.replace('class: "btn btn-sm btn-primary" }, t("instances.updateOnGithub")', 'class: "btn btn-sm" }, t("instances.updateOnGithub")'),
  };
  assert.match(checkInstanceButtons(broken).join("; "), /no longer the primary button/);
});

test("unhiding the local update is caught", () => {
  const broken = { ...files, instancesJs: files.instancesJs.replace('el("details"', 'el("div"') };
  assert.match(checkInstanceButtons(broken).join("; "), /no longer behind a disclosure/);
});

test("promising an update with no repository is caught", () => {
  const broken = { ...files, instancesJs: files.instancesJs.replace("ghUpdateBtn.disabled = linked.length === 0;", "ghUpdateBtn.disabled = false;") };
  assert.match(checkInstanceButtons(broken).join("; "), /offered even when no instance is linked/);
});

test("dropping the reason next to the button is caught", () => {
  const broken = { ...files, instancesJs: files.instancesJs.replace(/instances\.updateOnGithubNoLink/g, "instances.updateOnGithubNeedsRepo") };
  assert.match(checkInstanceButtons(broken).join("; "), /nothing on the page says a repository link/);
});

test("a missing Arabic line is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/      "instances\.advanced": "متقدّم[^\n]*\n/, "") };
  assert.match(checkInstanceButtons(broken).join("; "), /instances\.advanced is missing a translation/);
});
