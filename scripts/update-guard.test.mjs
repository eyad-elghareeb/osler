// Tests for update-guard.mjs. Run with: npm run test:update-guard
import test from "node:test";
import assert from "node:assert/strict";
import { decideUpdate } from "./update-guard.mjs";

const base = {
  event: "workflow_dispatch",
  ref: "refs/heads/main",
  upstream: "eyad-elghareeb/osler",
  branch: "main",
  repository: "eyad/osler-site",
};

test("an update from another repository runs", () => {
  assert.equal(decideUpdate(base).run, true);
});

test("a push merges nothing", () => {
  assert.equal(decideUpdate({ ...base, event: "push" }).run, false);
});

test("the upstream has to be owner/name", () => {
  assert.throws(() => decideUpdate({ ...base, upstream: "" }), /owner\/name/);
  assert.throws(() => decideUpdate({ ...base, upstream: "osler" }), /owner\/name/);
  assert.throws(() => decideUpdate({ ...base, upstream: "https://github.com/eyad/osler" }), /owner\/name/);
});

test("a branch name that is really a flag is refused", () => {
  assert.throws(() => decideUpdate({ ...base, branch: "../main" }), /not a branch name/);
  assert.throws(() => decideUpdate({ ...base, branch: "main --force" }), /not a branch name/);
  assert.throws(() => decideUpdate({ ...base, branch: "" }), /not a branch name/);
});

test("a repository does not update from itself", () => {
  assert.throws(
    () => decideUpdate({ ...base, upstream: "eyad/osler-site", repository: "eyad/osler-site" }),
    /nothing to update from/,
  );
});

test("an update off main is refused", () => {
  assert.throws(() => decideUpdate({ ...base, ref: "refs/heads/dev" }), /must run from main/);
});
