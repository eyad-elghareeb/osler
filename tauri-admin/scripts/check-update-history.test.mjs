// Run with: node --test tauri-admin/scripts/check-update-history.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkUpdateHistory } from "./check-update-history.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", "..", p), "utf8");
const files = { updateWorkflow: read(".github/workflows/update.yml") };

test("an instance with no shared history is told so, not sent to fix a conflict", () => {
  assert.deepEqual(checkUpdateHistory(files), []);
});

test("dropping the check is caught", () => {
  const broken = { ...files, updateWorkflow: files.updateWorkflow.replace(/if ! git merge-base HEAD[^\n]*\n/, "") };
  assert.match(checkUpdateHistory(broken).join("; "), /no longer checks for a shared commit/);
});

test("a check placed after the merge is caught", () => {
  const body = files.updateWorkflow;
  const checkBlock = body.slice(body.indexOf("          # Two repositories with no shared commit"), body.indexOf("          head=\"update/from-"));
  const broken = { ...files, updateWorkflow: body.replace(checkBlock, "") + "\n" + checkBlock };
  assert.match(checkUpdateHistory(broken).join("; "), /runs after the merge/);
});

test("calling it a conflict again is caught", () => {
  const broken = {
    ...files,
    updateWorkflow: files.updateWorkflow.replace("have no commit in common, so there is nothing to merge.", "have no commit in common, so the merge has conflicts."),
  };
  assert.match(checkUpdateHistory(broken).join("; "), /still calls itself a conflict/);
});

test("losing the real-conflict message is caught", () => {
  const broken = { ...files, updateWorkflow: files.updateWorkflow.replace("The merge has conflicts", "The merge failed") };
  assert.match(checkUpdateHistory(broken).join("; "), /real-conflict message is gone/);
});
