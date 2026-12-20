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
