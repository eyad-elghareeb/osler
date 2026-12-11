// Tests for deploy-guard.mjs. Run with: npm run test:deploy-guard
import test from "node:test";
import assert from "node:assert/strict";
import { decideDeploy } from "./deploy-guard.mjs";

const main = "refs/heads/main";
const ok = { event: "workflow_dispatch", ref: main, dryRun: "false", target: "both", allowProduction: "true" };

test("a dispatch from main with the switch on deploys", () => {
  assert.equal(decideDeploy(ok).deploy, true);
});

test("an unknown target is refused", () => {
  assert.throws(() => decideDeploy({ ...ok, target: "everything" }), /Unknown target/);
});

test("an empty target means both, so a push run still builds", () => {
  assert.deepEqual(decideDeploy({ ...ok, target: "", event: "push" }), {
    deploy: false,
    target: "both",
    reason: "event 'push' builds only",
  });
});

test("a push never deploys, whatever the other inputs say", () => {
  assert.equal(decideDeploy({ ...ok, event: "push" }).deploy, false);
});

test("a dry run never deploys", () => {
  assert.equal(decideDeploy({ ...ok, dryRun: "true" }).deploy, false);
});

test("a dispatch that does not say dry_run is refused rather than guessed", () => {
  assert.throws(() => decideDeploy({ ...ok, dryRun: "" }), /dry_run must be true or false/);
});

test("a production deploy off main is refused", () => {
  assert.throws(() => decideDeploy({ ...ok, ref: "refs/heads/dev" }), /must run from main/);
});

test("a production deploy with the switch off is refused", () => {
  assert.throws(() => decideDeploy({ ...ok, allowProduction: "" }), /switched off/);
  assert.throws(() => decideDeploy({ ...ok, allowProduction: "false" }), /switched off/);
});
