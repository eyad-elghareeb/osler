// Tests for update-guard.mjs. Run with: npm run test:update-guard
import test from "node:test";
import assert from "node:assert/strict";
import { decideUpdate, upstreamUrl } from "./update-guard.mjs";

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

// The upstream is public in production, so a missing token must not stop an
// update; a token is for a private upstream only.
test("a public upstream is read without a token", () => {
  const url = upstreamUrl({ upstream: "eyad-elghareeb/osler", token: "" });
  assert.equal(url, "https://github.com/eyad-elghareeb/osler.git");
  assert.equal(url.includes("@"), false);
});

test("a token is used when one is set", () => {
  const url = upstreamUrl({ upstream: "eyad-elghareeb/osler", token: "abc123" });
  assert.equal(url, "https://x-access-token:abc123@github.com/eyad-elghareeb/osler.git");
});

test("a secret with a newline still makes a usable url", () => {
  const url = upstreamUrl({ upstream: " eyad-elghareeb/osler ", token: "abc123\n" });
  assert.equal(url, "https://x-access-token:abc123@github.com/eyad-elghareeb/osler.git");
});

test("an upstream typed with .git does not become name.git.git", () => {
  const url = upstreamUrl({ upstream: "eyad-elghareeb/osler.git", token: "" });
  assert.equal(url, "https://github.com/eyad-elghareeb/osler.git");
});

test("no upstream at all is refused", () => {
  assert.throws(() => upstreamUrl({ upstream: "  ", token: "" }), /No upstream repository/);
});
