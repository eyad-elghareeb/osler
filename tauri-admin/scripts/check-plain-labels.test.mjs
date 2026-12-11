// Run with: node --test tauri-admin/scripts/check-plain-labels.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkPlainLabels } from "./check-plain-labels.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = { gitJs: read("frontend/views/git.js"), buildJs: read("frontend/views/build.js"), i18n: read("frontend/i18n.js") };

test("a plain label leads and the git name stays beside it", () => {
  assert.deepEqual(checkPlainLabels(files), []);
});

test("a bare git verb coming back is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('"git.push": "Send to GitHub (git push)"', '"git.push": "Push"') };
  assert.match(checkPlainLabels(broken).join("; "), /git\.push no longer keeps the git name/);
});

test("a dash where a value is missing is caught", () => {
  const broken = { ...files, gitJs: files.gitJs.replace('remote = r.remote || t("git.remoteNotSet");', 'remote = r.remote || "—";') };
  assert.match(checkPlainLabels(broken).join("; "), /a dash is back where a missing value/);
});

test("an untranslated Build tab is caught", () => {
  const broken = { ...files, buildJs: files.buildJs.replace('t("build.tabPreview")', '"Preview"') };
  assert.match(checkPlainLabels(broken).join("; "), /Build tab label is hardcoded/);
});

test("a bare jargon tab coming back is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('"config.tab.raw": "The file itself (JSON)"', '"config.tab.raw": "Raw JSON"') };
  assert.match(checkPlainLabels(broken).join("; "), /config\.tab\.raw is back to a bare jargon word/);
});

test("a Stage all note that names a button that no longer exists is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('"git.stageAll": "Prepare changes (git add)"', '"git.stageAll": "Stage all (git add)"') };
  assert.match(checkPlainLabels(broken).join("; "), /does not name the button/);
});
