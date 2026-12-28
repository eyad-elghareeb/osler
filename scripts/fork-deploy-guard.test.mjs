// Tests for fork-deploy-guard.mjs. Run with: npm run test:fork-deploy-guard
import test from "node:test";
import assert from "node:assert/strict";
import { decideForkDeploy, parseSiteUrl } from "./fork-deploy-guard.mjs";

const ok = {
  event: "push",
  ref: "refs/heads/main",
  repository: "some-school/osler",
  allowProduction: "true",
  dryRun: "",
  siteUrl: "https://osler-cloud.my-school.workers.dev",
  workerName: "",
};

test("a fork push to main with the switch on deploys", () => {
  const result = decideForkDeploy(ok);
  assert.equal(result.deploy, true);
  assert.equal(result.workerName, "osler-cloud");
  assert.equal(result.siteUrl, "https://osler-cloud.my-school.workers.dev");
});

test("a custom domain and worker name deploy", () => {
  const result = decideForkDeploy({ ...ok, siteUrl: "https://study.example.edu/", workerName: "my-school-osler" });
  assert.equal(result.deploy, true);
  assert.equal(result.workerName, "my-school-osler");
  assert.equal(result.siteUrl, "https://study.example.edu");
});

test("the upstream repository skips, never deploys and never fails", () => {
  for (const repository of ["eyad-elghareeb/osler", "Eyad-Elghareeb/Osler"]) {
    const result = decideForkDeploy({ ...ok, repository });
    assert.equal(result.deploy, false);
    assert.match(result.reason, /upstream/);
  }
});

test("an upstream dev push deploys nothing", () => {
  const result = decideForkDeploy({ ...ok, ref: "refs/heads/dev", repository: "eyad-elghareeb/osler" });
  assert.equal(result.deploy, false);
});

test("the switch off or unset skips, never fails", () => {
  for (const allowProduction of ["", "false", "yes", undefined]) {
    const result = decideForkDeploy({ ...ok, allowProduction });
    assert.equal(result.deploy, false);
    assert.match(result.reason, /ALLOW_PRODUCTION_DEPLOY/);
  }
});

test("a push to any branch but main skips", () => {
  assert.equal(decideForkDeploy({ ...ok, ref: "refs/heads/dev" }).deploy, false);
  assert.equal(decideForkDeploy({ ...ok, ref: "refs/heads/feat/x" }).deploy, false);
});

test("a manual dry run builds only, even upstream with the switch off", () => {
  const result = decideForkDeploy({
    ...ok,
    event: "workflow_dispatch",
    dryRun: "true",
    repository: "eyad-elghareeb/osler",
    allowProduction: "",
    siteUrl: "",
  });
  assert.deepEqual(
    { deploy: result.deploy, dryRun: result.dryRun },
    { deploy: false, dryRun: true },
  );
});

test("a manual real dispatch from main deploys; off main is refused", () => {
  assert.equal(decideForkDeploy({ ...ok, event: "workflow_dispatch", dryRun: "false" }).deploy, true);
  assert.throws(
    () => decideForkDeploy({ ...ok, event: "workflow_dispatch", dryRun: "false", ref: "refs/heads/dev" }),
    /must run from main/,
  );
});

test("a dispatch that does not say dry_run is refused rather than guessed", () => {
  assert.throws(() => decideForkDeploy({ ...ok, event: "workflow_dispatch", dryRun: "" }), /dry_run must be/);
});

test("osler-mu61 is a hard refusal in SITE_URL or the worker name, even on a dry run", () => {
  assert.throws(() => decideForkDeploy({ ...ok, siteUrl: "https://osler-mu61.example.workers.dev" }), /off limits/);
  assert.throws(() => decideForkDeploy({ ...ok, workerName: "osler-mu61" }), /off limits/);
  assert.throws(
    () => decideForkDeploy({ ...ok, event: "workflow_dispatch", dryRun: "true", siteUrl: "https://OSLER-MU61.example.edu" }),
    /off limits/,
  );
  // The refusal wins over the upstream skip: a mispointed upstream run is loud.
  assert.throws(
    () => decideForkDeploy({ ...ok, repository: "eyad-elghareeb/osler", siteUrl: "https://osler-mu61.example.edu" }),
    /off limits/,
  );
});

test("a real deploy needs a valid https origin SITE_URL", () => {
  assert.throws(() => decideForkDeploy({ ...ok, siteUrl: "" }), /SITE_URL is not set/);
  assert.throws(() => decideForkDeploy({ ...ok, siteUrl: "not a url" }), /not a valid URL/);
  assert.throws(() => decideForkDeploy({ ...ok, siteUrl: "http://study.example.edu" }), /must be https/);
  assert.throws(() => decideForkDeploy({ ...ok, siteUrl: "https://study.example.edu/app" }), /origin only/);
});

test("an invalid worker name is refused", () => {
  assert.throws(() => decideForkDeploy({ ...ok, workerName: "My Worker!" }), /not a Worker name/);
  assert.throws(() => decideForkDeploy({ ...ok, workerName: "-leading" }), /not a Worker name/);
});

test("other events deploy nothing", () => {
  assert.equal(decideForkDeploy({ ...ok, event: "pull_request" }).deploy, false);
  assert.equal(decideForkDeploy({ ...ok, event: "schedule" }).deploy, false);
});

test("parseSiteUrl tells workers.dev from a custom domain", () => {
  assert.equal(parseSiteUrl("https://osler-cloud.x.workers.dev").isWorkersDev, true);
  assert.equal(parseSiteUrl("https://study.example.edu").isWorkersDev, false);
  // A hostname that merely contains the string is not a workers.dev host.
  assert.equal(parseSiteUrl("https://workers.dev.example.edu").isWorkersDev, false);
});
