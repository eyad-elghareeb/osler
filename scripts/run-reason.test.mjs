// Run with: node --test scripts/run-reason.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { publishReason, reasonDescription, REASON_CONTEXT } from "./run-reason.mjs";

test("a long sentence is flattened and cut to what GitHub accepts", () => {
  const long = "A production deploy must run from main; this dispatch targets refs/heads/dev.\n" + "x".repeat(200);
  const out = reasonDescription(long);
  assert.ok(out.length <= 140, `length ${out.length}`);
  assert.ok(!out.includes("\n"));
  assert.ok(out.endsWith("…"));
  assert.equal(reasonDescription("short"), "short");
  assert.equal(reasonDescription("  spaced   out  "), "spaced out");
});

test("nothing is published outside Actions", async () => {
  let called = false;
  const res = await publishReason("refused", {}, () => {
    called = true;
  });
  assert.equal(res.published, false);
  assert.equal(called, false, "a local run must not touch the network");
});

test("inside Actions the reason is posted on the commit", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 201 };
  };
  const res = await publishReason("A production deploy must run from main.", {
    GITHUB_ACTIONS: "true",
    GITHUB_TOKEN: "t",
    GITHUB_REPOSITORY: "owner/name",
    GITHUB_SHA: "abc123",
  }, fetchImpl);
  assert.equal(res.published, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /repos\/owner\/name\/statuses\/abc123$/);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.context, REASON_CONTEXT);
  assert.equal(body.state, "failure");
  assert.match(body.description, /must run from main/);
});

test("a network failure is reported, never thrown", async () => {
  const res = await publishReason("refused", {
    GITHUB_ACTIONS: "true",
    GITHUB_TOKEN: "t",
    GITHUB_REPOSITORY: "owner/name",
    GITHUB_SHA: "abc123",
  }, async () => {
    throw new Error("offline");
  });
  assert.equal(res.published, false);
  assert.match(String(res.why), /offline/);
});

test("a rejected post is reported, never thrown", async () => {
  const res = await publishReason("refused", {
    GITHUB_ACTIONS: "true",
    GITHUB_TOKEN: "t",
    GITHUB_REPOSITORY: "owner/name",
    GITHUB_SHA: "abc123",
  }, async () => ({ ok: false, status: 403 }));
  assert.equal(res.published, false);
  assert.equal(res.status, 403);
});
