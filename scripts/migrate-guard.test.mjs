// Tests for migrate-guard.mjs. Run with: npm run test:migrate-guard
import test from "node:test";
import assert from "node:assert/strict";
import { decideMigration } from "./migrate-guard.mjs";

const BOOKMARK = "0000000a-00000000-0000-0000-000000000000";
const main = "refs/heads/main";

test("apply from main takes a bookmark first", () => {
  const r = decideMigration({ event: "workflow_dispatch", ref: main, action: "apply", database: "osler-cloud" });
  assert.equal(r.run, true);
  assert.equal(r.needsBookmark, true);
});

test("plan is read only, so it may run from a branch and needs no bookmark", () => {
  const r = decideMigration({ event: "workflow_dispatch", ref: "refs/heads/dev", action: "plan", database: "osler-cloud" });
  assert.equal(r.run, true);
  assert.equal(r.needsBookmark, false);
});

test("apply from a branch is refused", () => {
  assert.throws(
    () => decideMigration({ event: "workflow_dispatch", ref: "refs/heads/dev", action: "apply", database: "osler-cloud" }),
    /must run from main/,
  );
});

test("a restore without a bookmark is refused", () => {
  assert.throws(
    () => decideMigration({ event: "workflow_dispatch", ref: main, action: "restore", database: "osler-cloud", bookmark: "" }),
    /needs the Time Travel bookmark/,
  );
});

test("a restore with a bookmark runs and takes one first", () => {
  const r = decideMigration({ event: "workflow_dispatch", ref: main, action: "restore", database: "osler-cloud", bookmark: BOOKMARK });
  assert.equal(r.run, true);
  assert.equal(r.needsBookmark, true);
});

test("an unknown action or a database name that is not a plain name is refused", () => {
  assert.throws(() => decideMigration({ event: "workflow_dispatch", ref: main, action: "drop", database: "osler-cloud" }), /Unknown action/);
  assert.throws(() => decideMigration({ event: "workflow_dispatch", ref: main, action: "plan", database: "../osler-cloud" }), /not a D1 database name/);
  assert.throws(() => decideMigration({ event: "workflow_dispatch", ref: main, action: "plan", database: "osler-cloud --remote" }), /not a D1 database name/);
});

test("a push run changes nothing", () => {
  const r = decideMigration({ event: "push", ref: main, action: "apply", database: "osler-cloud" });
  assert.equal(r.run, false);
  assert.equal(r.needsBookmark, false);
});
