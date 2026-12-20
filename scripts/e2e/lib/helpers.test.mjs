/**
 * The suite's assertion helpers, tested against the cases they are supposed to
 * catch.
 *
 * Three checks in this suite have been found checking nothing, and the reason
 * was always the same shape: the helper was handed something it could not read
 * and returned quietly. A helper that cannot fail on bad input reports green
 * forever, so each one gets fed the failing cases here - no element, no
 * attribute, the wrong value - and each case asserts the exact message.
 *
 * Run with: node --test scripts/e2e/lib/helpers.test.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertDialogOrigin, dialogOrigins, resetDialogOrigins } from "./dialogs.mjs";
import { assertPointsClear, samplePoints } from "./hit-test.mjs";
import { assertPaused, assertResumed } from "./motion.mjs";

/** A locator stand-in: what the helper is allowed to call. */
function fakeDialog({ count = 1, attribute = null, throwOnRead = false } = {}) {
  const self = {
    count: async () => count,
    first: () => self,
    getAttribute: async () => {
      if (throwOnRead) throw new Error("locator timed out");
      return attribute;
    },
    evaluate: async () => ({ role: "alertdialog", slot: null, cls: "fixed z-50" }),
  };
  return self;
}

test("a dialog with no element is a failure, not a pass", async () => {
  resetDialogOrigins();
  await assert.rejects(() => assertDialogOrigin(fakeDialog({ count: 0 }), "the delete confirmation"), (e) =>
    /no dialog content matched, so nothing was asserted/.test(e.message),
  );
  assert.deepEqual(dialogOrigins, [{ label: "the delete confirmation", origin: "absent" }]);
});

test("a dialog whose attribute cannot be read names the read failure", async () => {
  resetDialogOrigins();
  await assert.rejects(() => assertDialogOrigin(fakeDialog({ throwOnRead: true }), "the submit confirmation"), (e) =>
    /could not be read \(locator timed out\)/.test(e.message),
  );
});

test("a dialog with no data-origin says the attribute is missing", async () => {
  resetDialogOrigins();
  await assert.rejects(() => assertDialogOrigin(fakeDialog({ attribute: null }), "the preview dialog"), (e) =>
    /carries no data-origin.*role="alertdialog"/.test(e.message),
  );
  assert.deepEqual(dialogOrigins, [{ label: "the preview dialog", origin: null }]);
});

test("a dialog that fell back to the centre is a failure", async () => {
  resetDialogOrigins();
  await assert.rejects(() => assertDialogOrigin(fakeDialog({ attribute: "centre" }), "the guest dialog"), (e) =>
    /scaled from the centre/.test(e.message),
  );
});

test("an unexpected origin value is a failure that prints the value", async () => {
  resetDialogOrigins();
  await assert.rejects(() => assertDialogOrigin(fakeDialog({ attribute: "top-left" }), "the guest dialog"), (e) =>
    /resolved data-origin="top-left"/.test(e.message),
  );
});

test("press and anchor both pass, and are recorded", async () => {
  resetDialogOrigins();
  assert.equal(await assertDialogOrigin(fakeDialog({ attribute: "press" }), "a"), "press");
  assert.equal(await assertDialogOrigin(fakeDialog({ attribute: "anchor" }), "b"), "anchor");
  assert.deepEqual(dialogOrigins, [
    { label: "a", origin: "press" },
    { label: "b", origin: "anchor" },
  ]);
});

/* ── hit testing: the dim must not catch the pointer ────────────────────── */

test("a strip that catches the pointer is a failure, naming the point", () => {
  const hits = [
    { x: 10, y: 20, where: "centre", blocked: false, hit: "button" },
    { x: 30, y: 40, where: "top-left third", blocked: true, hit: "div", strip: "1" },
  ];
  assert.throws(() => assertPointsClear(hits, "the dim"), (e) =>
    /catches the pointer at 1 of 2 sampled point\(s\): \(30, 40\) top-left third hits div inside strip 1/.test(e.message),
  );
});

test("nothing sampled is a failure, not a clear result", () => {
  assert.throws(() => assertPointsClear([], "the dim"), /nothing was sampled/);
  assert.throws(() => assertPointsClear(undefined, "the dim"), /nothing was sampled/);
});

test("a clear sample set passes and reports how many points were checked", () => {
  const hits = [{ x: 1, y: 2, where: "centre", blocked: false, hit: "button" }];
  assert.equal(assertPointsClear(hits, "the dim"), 1);
});

test("sampling a rect gives five points inside it, none on the edges", () => {
  const points = samplePoints({ left: 0, top: 0, width: 300, height: 90 });
  assert.equal(points.length, 5);
  for (const p of points) {
    assert.ok(p.x > 0 && p.x < 300, `x ${p.x} outside the rect`);
    assert.ok(p.y > 0 && p.y < 90, `y ${p.y} outside the rect`);
  }
  assert.deepEqual(
    points.map((p) => p.where),
    ["centre", "top-left third", "top-right third", "bottom-left third", "bottom-right third"],
  );
});

test("a zero-size rect samples nothing rather than a point at the origin", () => {
  assert.deepEqual(samplePoints({ left: 5, top: 5, width: 0, height: 40 }), []);
  assert.deepEqual(samplePoints({ left: 5, top: 5, width: 40, height: 0 }), []);
});

/* ── the pause-under-modal judge ────────────────────────────────────────── */

const anim = (id, state, time, name = `anim-${id}`) => ({ id, state, time, name });

test("an animation still running under the modal is a failure, named", () => {
  assert.throws(() => assertPaused([anim(1, "running", 500)], 4, "the pause"), (e) =>
    /1 animation\(s\) still running inside \.osler-page while the modal is open, e\.g\. anim-1/.test(e.message),
  );
});

test("a document with nothing running cannot be read as paused", () => {
  assert.throws(() => assertPaused([anim(1, "paused", 500)], 0, "the pause"), /nothing at all was running in the document/);
});

test("a paused page with motion outside it passes and reports the count", () => {
  assert.equal(assertPaused([anim(1, "paused", 500), anim(2, "paused", 40)], 3, "the pause"), 2);
});

test("an animation that resumed from zero is a failure with both times", () => {
  const before = [anim(1, "running", 900)];
  const after = [anim(1, "running", 12)];
  assert.throws(() => assertResumed(before, after, "the resume"), (e) =>
    /anim-1 resumed at 12ms after being at 900ms, so it restarted instead of continuing/.test(e.message),
  );
});

test("an animation that was replaced rather than resumed is a failure", () => {
  const before = [anim(1, "running", 900)];
  const after = [anim(2, "running", 950)];
  assert.throws(() => assertResumed(before, after, "the resume"), /replaced rather than resumed, e\.g\. anim-1/);
});

test("resuming forward passes, and nothing running beforehand is a failure", () => {
  assert.equal(assertResumed([anim(1, "running", 900)], [anim(1, "running", 1400)], "the resume"), 1);
  assert.throws(() => assertResumed([], [anim(1, "running", 10)], "the resume"), /nothing was running before the modal opened/);
});
