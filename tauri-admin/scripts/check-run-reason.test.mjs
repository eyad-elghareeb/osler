// Run with: node --test tauri-admin/scripts/check-run-reason.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkRunReason, GUARDS } from "./check-run-reason.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const read = (p) => readFileSync(join(repo, p), "utf8");
const files = {
  runReason: read("scripts/run-reason.mjs"),
  guards: Object.fromEntries(GUARDS.map((g) => [g, read(`scripts/${g}.mjs`)])),
  githubRs: read("tauri-admin/src/github.rs"),
  deployJs: read("tauri-admin/frontend/views/deploy.js"),
  migrationsJs: read("tauri-admin/frontend/views/migrations.js"),
  i18n: read("tauri-admin/frontend/i18n.js"),
};

test("a refused run publishes why, and both cards show it", () => {
  assert.deepEqual(checkRunReason(files), []);
});

test("a guard that stops publishing is caught", () => {
  const broken = { ...files, guards: { ...files.guards, "migrate-guard": files.guards["migrate-guard"].replace(/from "\.\/run-reason\.mjs"/, 'from "./other.mjs"') } };
  assert.match(checkRunReason(broken).join("; "), /migrate-guard\.mjs does not publish why it refused/);
});

test("a guard that exits before publishing is caught", () => {
  const body = files.guards["deploy-guard"];
  const broken = {
    ...files,
    guards: { ...files.guards, "deploy-guard": body.replace("    publishReasonQuietly(e.message);\n", "").replace("  } catch (e) {", "  } catch (e) {\n    process.exit(1);\n    publishReasonQuietly(e.message);") },
  };
  assert.match(checkRunReason(broken).join("; "), /exits before it publishes its reason/);
});

test("a publisher that can throw is caught", () => {
  const broken = { ...files, runReason: files.runReason.replace(/  } catch \(e\) \{\n    return \{ published: false/, "  } finally {\n    return { published: false") };
  assert.match(checkRunReason(broken).join("; "), /can throw/);
});

test("the backend dropping the reason is caught", () => {
  const broken = { ...files, githubRs: files.githubRs.replace('"reason": reason,', "") };
  assert.match(checkRunReason(broken).join("; "), /no longer returns the reason/);
});

test("a card that ignores the reason is caught", () => {
  const broken = { ...files, migrationsJs: files.migrationsJs.replace(/run\.reasonPublished/g, "run.failed") };
  assert.match(checkRunReason(broken).join("; "), /migrations\.js does not show the reason/);
});

test("a missing Arabic line is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/      "run\.reasonPublished": "ليه وقف[^\n]*\n/, "") };
  assert.match(checkRunReason(broken).join("; "), /run\.reasonPublished is missing a translation/);
});
