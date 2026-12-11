// Run with: node --test tauri-admin/scripts/check-run-explanation.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkRunExplanation, RUN_STATES } from "./check-run-explanation.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  githubRs: read("src/github.rs"),
  mainJs: read("frontend/main.js"),
  deployJs: read("frontend/views/deploy.js"),
  migrationsJs: read("frontend/views/migrations.js"),
  i18n: read("frontend/i18n.js"),
};

test("a run GitHub refused before it started is explained in both cards", () => {
  assert.deepEqual(checkRunExplanation(files), []);
});

test("the backend dropping noSteps is caught", () => {
  const broken = { ...files, githubRs: files.githubRs.replace('"noSteps": no_steps,', "") };
  assert.match(checkRunExplanation(broken).join("; "), /no longer reports noSteps/);
});

test("a card that stops explaining the refusal is caught", () => {
  const broken = { ...files, migrationsJs: files.migrationsJs.replace(/run\.refusedBeforeStart/g, "run.failed") };
  assert.match(checkRunExplanation(broken).join("; "), /migrations\.js does not say why GitHub refused/);
});

test("a card that ignores noSteps is caught", () => {
  const broken = { ...files, deployJs: files.deployJs.replace(/noSteps/g, "hasSteps") };
  assert.match(checkRunExplanation(broken).join("; "), /deploy\.js does not check noSteps/);
});

test("printing GitHub's own words again is caught", () => {
  const broken = {
    ...files,
    deployJs: files.deployJs.replace('runState(run.status, run.conclusion)', '(run.status || "") + (run.conclusion ? " · " + run.conclusion : "")'),
  };
  assert.match(checkRunExplanation(broken).join("; "), /prints GitHub's own status words/);
});

test("a status word with no Arabic is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('"run.conclusion.failure": "فشل",', "") };
  assert.match(checkRunExplanation(broken).join("; "), /run\.conclusion\.failure is missing a translation/);
});

test("a word left identical in both languages is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('"run.status.queued": "في الطابور",', '"run.status.queued": "queued",') };
  assert.match(checkRunExplanation(broken).join("; "), /run\.status\.queued is the same in both languages/);
});

test("the translator is required to look up the keys", () => {
  const broken = { ...files, mainJs: files.mainJs.replace('say("run.status", status)', 'say("status", status)') };
  assert.match(checkRunExplanation(broken).join("; "), /no longer looks up run\.status/);
});

test("a card that dispatches before checking the branch is caught", () => {
  const broken = {
    ...files,
    migrationsJs: files.migrationsJs.replace("const refusal = await branchRefusal(target, gh.ref.trim());", 'const refusal = "";'),
  };
  assert.match(checkRunExplanation(broken).join("; "), /dispatches without checking the branch/);
});

test("losing the policy command is caught", () => {
  const broken = { ...files, githubRs: files.githubRs.replace(/gh_environment_policy/g, "gh_env_policy") };
  const found = checkRunExplanation(broken).join("; ");
  assert.match(found, /no longer exposes the production environment/);
});

test("a card that dispatches without naming a missing setting is caught", () => {
  const broken = { ...files, deployJs: files.deployJs.replace('missingDeploySettings(state, "deploy")', "[]") };
  assert.match(checkRunExplanation(broken).join("; "), /deploy\.js does not check the settings a deploy run reads/);
});

test("a required setting the check forgets is caught", () => {
  const broken = { ...files, mainJs: files.mainJs.replaceAll('"CF_PAGES_PROJECT"', '"SOMETHING_ELSE"') };
  assert.match(checkRunExplanation(broken).join("; "), /does not look for CF_PAGES_PROJECT/);
});

test("every state GitHub can send has a word", () => {
  for (const value of [...RUN_STATES.status, ...RUN_STATES.conclusion]) {
    assert.match(files.i18n, new RegExp(`"run\\.(status|conclusion)\\.${value}":`), value);
  }
});
