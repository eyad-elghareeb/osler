// Run with: node --test tauri-admin/scripts/check-view-guards.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkViewGuards } from "./check-view-guards.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  gitJs: read("frontend/views/git.js"),
  buildJs: read("frontend/views/build.js"),
  i18n: read("frontend/i18n.js"),
};

test("the buttons that reach outside the window ask first", () => {
  assert.deepEqual(checkViewGuards(files), []);
});

test("Push publishing without a question is caught", () => {
  const broken = {
    ...files,
    gitJs: files.gitJs.replace(/const ok = window\.confirm\(named[\s\S]*?t\("git\.pushConfirmBare"\)\);/, ""),
  };
  assert.match(checkViewGuards(broken).join("; "), /Push no longer asks/);
});

test("Commit with nothing staged is caught", () => {
  const broken = { ...files, gitJs: files.gitJs.replace("if (commitBtnEl) commitBtnEl.disabled = staged === 0;", "") };
  assert.match(checkViewGuards(broken).join("; "), /Commit is available again with nothing staged/);
});

test("a silently widened Stage all is caught", () => {
  const broken = { ...files, gitJs: files.gitJs.replace('paths: ["public/osler-content"]', 'paths: ["."]') };
  assert.match(checkViewGuards(broken).join("; "), /no longer names the folder it stages/);
});

test("Stop that ignores the run is caught", () => {
  const broken = { ...files, buildJs: files.buildJs.replace("if (stopBtn) stopBtn.disabled = !status.running;", "") };
  assert.match(checkViewGuards(broken).join("; "), /Stop is available again/);
});

test("Clear that wipes the log without asking is caught", () => {
  const broken = { ...files, buildJs: files.buildJs.replace('if (!window.confirm(t("build.clearConfirm"))) return;', "") };
  assert.match(checkViewGuards(broken).join("; "), /Clear no longer asks/);
});

test("a question that only exists in English is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/\n      "git\.pushConfirm": "تبعت[^"]*",/, "") };
  assert.match(checkViewGuards(broken).join("; "), /git\.pushConfirm is missing a translation/);
});

test("an empty state that stops naming the next step is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/"git\.empty": "Nothing has changed yet[^"]*"/, '"git.empty": "No changes in the working tree."') };
  assert.match(checkViewGuards(broken).join("; "), /git\.empty does not name the next step/);
});
