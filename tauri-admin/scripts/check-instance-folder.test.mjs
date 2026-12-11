// Run with: node --test tauri-admin/scripts/check-instance-folder.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkInstanceFolder } from "./check-instance-folder.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = { commandsRs: read("src/commands.rs"), mainJs: read("frontend/main.js"), i18n: read("frontend/i18n.js") };

test("a folder that is not an instance is refused with one sentence", () => {
  assert.deepEqual(checkInstanceFolder(files), []);
});

test("losing the instance flag in the backend is caught", () => {
  const broken = { ...files, commandsRs: files.commandsRs.replace('"hasConfig": has_config,', "") };
  assert.match(checkInstanceFolder(broken).join("; "), /no longer reports whether the folder is an instance/);
});

test("a view deciding for itself is caught", () => {
  const broken = { ...files, mainJs: files.mainJs.replace("projectIsInstance()", "projectState.hasPackageJson && projectState.hasContentDir") };
  assert.match(checkInstanceFolder(broken).join("; "), /no longer has a single answer|decided from package\.json/);
});

test("a refusal that stops naming the folder is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/This folder is not an Osler instance: \{root\} has no public\/osler\.config\.json\./, "That folder is not an instance.") };
  assert.match(checkInstanceFolder(broken).join("; "), /does not name the folder it refused|does not say what is missing/);
});

test("a missing Arabic sentence is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/      "project\.notAnInstance": "المجلد ده مش نسخة Osler[^\n]*\n/, "") };
  assert.match(checkInstanceFolder(broken).join("; "), /project\.notAnInstance is missing a translation/);
});
