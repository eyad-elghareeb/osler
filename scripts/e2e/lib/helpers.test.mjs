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
import { MODAL_DIALOG_SELECTOR, assertDialogOrigin, dialogLocator, dialogOrigins, resetDialogOrigins } from "./dialogs.mjs";
import { assertPointsClear, samplePoints } from "./hit-test.mjs";
import { assertPaused, assertResumed } from "./motion.mjs";
import { callBursts, recordCall } from "./world.mjs";
import { landedOn, normalisePath } from "./landed.mjs";
import { nextFrame, paintReady, waitForPaint } from "./paint.mjs";

/** A locator stand-in: what the helper is allowed to call. */
function fakeDialog({ count = 1, attribute = null, throwOnRead = false, attributes = {}, describe = null } = {}) {
  const self = {
    count: async () => count,
    first: () => self,
    getAttribute: async (name) => {
      if (throwOnRead) throw new Error("locator timed out");
      if (name in attributes) return attributes[name];
      return attribute;
    },
    evaluate: async () => describe ?? { role: "alertdialog", slot: "alert-dialog-content", cls: "fixed z-50" },
  };
  return self;
}

test("a dialog with no element is a failure, not a pass", async () => {
  resetDialogOrigins();
  await assert.rejects(() => assertDialogOrigin(fakeDialog({ count: 0 }), "the delete confirmation"), (e) =>
    /no modal dialog was open, so nothing was asserted/.test(e.message),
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

test("a non-modal container is never mistaken for the dialog the user is looking at", async () => {
  // The case that cost a run: the walkthrough overlay is role="dialog"
  // aria-modal="false", mounted whenever a tour runs. A first-match query
  // returned it as the QBank submit confirmation.
  resetDialogOrigins();
  await assert.rejects(
    () =>
      assertDialogOrigin(
        fakeDialog({ attribute: null, attributes: { "aria-modal": "false" }, describe: { role: "dialog", slot: null, cls: "fixed inset-0 z-[9999]" } }),
        "the submit confirmation",
      ),
    (e) => /carries no data-origin/.test(e.message) && /aria-modal="false".*click-through container/.test(e.message),
  );
});

test("the modal locator excludes non-modal containers and prefers the primitives", async () => {
  // The selector is the filter, so its shape is the guarantee: a query that
  // means "the dialog the user is looking at" must not be able to return a
  // click-through guide container.
  assert.match(MODAL_DIALOG_SELECTOR, /\[data-slot="alert-dialog-content"\]/);
  assert.match(MODAL_DIALOG_SELECTOR, /\[data-slot="dialog-content"\]/);
  assert.match(MODAL_DIALOG_SELECTOR, /:not\(\[aria-modal="false"\]\)/);
  assert.match(MODAL_DIALOG_SELECTOR, /\[role="dialog"\]\[aria-modal="true"\]/);
  assert.match(MODAL_DIALOG_SELECTOR, /\[role="alertdialog"\]\[aria-modal="true"\]/);
  assert.equal(MODAL_DIALOG_SELECTOR.includes('[role="dialog"], '), false, "the bare role selector is back: it matches the walkthrough");
  assert.ok(dialogLocator({ locator: (sel) => sel }));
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

/* ── call bursts: a retry loop and a concurrent burst are different bugs ──── */

test("a burst of simultaneous arrivals is not the same finding as a retry loop", () => {
  // Sequential retries: the minimum gap is the loop's own delay, and only one
  // request is ever inside the window.
  for (let i = 0; i < 12; i += 1) recordCall("POST", "/v1/retry-loop", 1_000 + i * 100);
  // Simultaneous: twelve arrivals in the same millisecond.
  for (let i = 0; i < 12; i += 1) recordCall("POST", "/v1/concurrent", 2_000);

  const bursts = callBursts();
  const loop = bursts.find((b) => b.route === "POST /v1/retry-loop");
  const concurrent = bursts.find((b) => b.route === "POST /v1/concurrent");
  assert.equal(loop.count, 12);
  assert.equal(loop.minGapMs, 100);
  assert.equal(loop.maxInWindow, 1);
  assert.equal(concurrent.count, 12);
  assert.equal(concurrent.maxInWindow, 12);
});

test("a route called a handful of times is not reported as a burst", () => {
  for (let i = 0; i < 9; i += 1) recordCall("GET", "/v1/rare", 3_000 + i);
  assert.equal(callBursts().some((b) => b.route === "GET /v1/rare"), false);
});

/* ── where a flow landed: a redirect must never read as a pass ────────────── */

test("a flow that lands on another route fails, and says where it went", () => {
  const login = landedOn("/login", "/admin/users");
  assert.equal(login.ok, false);
  assert.match(login.reason, /asked for \/admin\/users and landed on \/login/);
  assert.match(login.reason, /session did not restore/);

  const home = landedOn("/", "/qbank");
  assert.equal(home.ok, false);
  assert.match(home.reason, /redirected/);
});

test("trailing slashes and query strings are the same place", () => {
  assert.equal(normalisePath("/qbank/"), "/qbank");
  assert.equal(normalisePath("/qbank?tab=tracker"), "/qbank");
  assert.equal(normalisePath("/"), "/");
  assert.equal(normalisePath(""), "/");
  assert.equal(landedOn("/admin/content/", "/admin/content").ok, true);
});

test("a deliberate redirect passes only when it is listed, with its reason", () => {
  // The three the app performs on purpose.
  assert.equal(landedOn("/admin/dashboard", "/admin", ["/admin/dashboard"]).ok, true);
  assert.equal(landedOn("/qbank", "/cram", ["/qbank"]).ok, true);
  assert.equal(landedOn("/", "/login", ["/"]).ok, true);
  // The same redirects, unlisted, are failures - the rule is the list, not the
  // route's habits.
  assert.equal(landedOn("/admin/dashboard", "/admin").ok, false);
  assert.equal(landedOn("/qbank", "/cram").ok, false);
});

test("an authenticated route landing on /login is always a failure", () => {
  const result = landedOn("/login", "/admin/users", []);
  assert.equal(result.ok, false);
  assert.match(result.reason, /session did not restore/);
});

/* ── waiting for paint: a slow screen is not an unpainted one ────────────── */

const paint = (over = {}) => ({
  chars: 0,
  mainChars: 0,
  blocks: 0,
  blockText: [],
  loading: 0,
  title: "",
  ...over,
});

/** A fake clock: sleep advances it, so waits are exact and instant. */
function fakeClock() {
  let at = 0;
  return {
    now: () => at,
    sleep: async (ms) => {
      at += ms;
    },
  };
}

/** A read that walks a script of paints, then holds the last one. */
function scriptedRead(script) {
  let i = 0;
  return async () => script[Math.min(i++, script.length - 1)];
}

test("a spinner or skeleton standing in for content is never paint-ready", () => {
  // The loaded-runner shape: shell painted, route chunk still resolving.
  assert.equal(paintReady(paint({ chars: 800, mainChars: 0, loading: 1 })), false);
  // Even with blocks behind it, a placeholder still up means not settled.
  assert.equal(paintReady(paint({ chars: 900, mainChars: 400, blocks: 3, loading: 2 })), false);
  assert.equal(paintReady(paint()), false);
  assert.equal(paintReady(null), false);
});

test("paint-ready needs main content, not the shell around a blank route", () => {
  // Hundreds of shell chars, nothing in <main>: the blank-panel shape.
  assert.equal(paintReady(paint({ chars: 800, mainChars: 0, blocks: 0 })), false);
  // A brand mark and a spinner label stay under the text floor.
  assert.equal(paintReady(paint({ chars: 40, mainChars: 40, blocks: 0 })), false);
  // The /nbme shape: no block the scan can read, plenty of main text.
  assert.equal(paintReady(paint({ chars: 946, mainChars: 946, blocks: 0 })), true);
  // The ordinary shape: blocks the scan can read.
  assert.equal(paintReady(paint({ chars: 465, mainChars: 300, blocks: 2 })), true);
});

test("waitForPaint waits out a slow route instead of photographing its spinner", async () => {
  const clock = fakeClock();
  const blank = paint();
  const spinner = paint({ chars: 800, loading: 1 });
  const content = paint({ chars: 1265, mainChars: 465, blocks: 4 });
  const result = await waitForPaint(null, {
    ...clock,
    read: scriptedRead([blank, spinner, spinner, content, content]),
  });
  assert.equal(result.settled, true);
  assert.equal(result.paint, content);
  // Past the old fixed 900ms, because the screen was not there at 900ms.
  assert.ok(result.waitedMs >= 900, `waited ${result.waitedMs}ms`);
});

test("waitForPaint keeps the settle floor on a fast route", async () => {
  const clock = fakeClock();
  const content = paint({ chars: 811, mainChars: 600, blocks: 5 });
  const result = await waitForPaint(null, { ...clock, read: scriptedRead([content]) });
  assert.equal(result.settled, true);
  // DOM text at 0ms is not pixels presented; entrance animations get their
  // old 900ms before the photograph - exactly 900ms, not an interval past
  // it, and in two reads (one interval before the floor, one on it), not
  // the six polls spacing alone used to spend inside the floor.
  assert.equal(result.waitedMs, 900);
  assert.equal(result.polls, 2);
});

test("content landing inside the settle floor settles one interval after it", async () => {
  const clock = fakeClock();
  const spinner = paint({ chars: 800, loading: 1 });
  const content = paint({ chars: 811, mainChars: 600, blocks: 5 });
  // The screen arrives at 800ms: the 700ms read sees the spinner, the
  // 900ms read the content, and stability is proven at 1100ms - the old
  // spacing read at 800/1000/1200 and settled 100ms later for the same
  // two agreeing reads a full interval apart.
  const result = await waitForPaint(null, {
    ...clock,
    read: async () => (clock.now() < 800 ? spinner : content),
  });
  assert.equal(result.settled, true);
  assert.equal(result.waitedMs, 1_100);
});

test("the post-walk settle is spent proving stability, not slept then polled", async () => {
  const clock = fakeClock();
  const content = paint({ chars: 811, mainChars: 600, blocks: 5 });
  // The sweep's second wait: 120ms back-at-the-top settle, reads at its
  // start and its end. Sleeping the 120ms and then polling at settle 0
  // cost 320ms a shot for the same two agreeing reads.
  const result = await waitForPaint(null, {
    ...clock,
    timeout: 5_000,
    settleMs: 120,
    intervalMs: 120,
    read: scriptedRead([content]),
  });
  assert.equal(result.settled, true);
  assert.equal(result.waitedMs, 120);
  assert.equal(result.polls, 2);
});

test("a cap sooner than the settle floor is honoured exactly, unsettled", async () => {
  const clock = fakeClock();
  const content = paint({ chars: 811, mainChars: 600, blocks: 5 });
  const result = await waitForPaint(null, {
    ...clock,
    timeout: 500,
    read: scriptedRead([content]),
  });
  // Stability cannot be proven inside a cap the settle floor outlasts, so
  // the shot is taken at the cap and reported unsettled, never early.
  assert.equal(result.settled, false);
  assert.equal(result.waitedMs, 500);
});

test("a zero interval cannot spin the poll forever", async () => {
  const clock = fakeClock();
  const result = await waitForPaint(null, {
    ...clock,
    timeout: 300,
    settleMs: 0,
    intervalMs: 0,
    read: scriptedRead([paint({ chars: 800, loading: 1 })]),
  });
  assert.equal(result.settled, false);
  assert.equal(result.waitedMs, 300);
});

test("a page that never paints times out unsettled, it does not throw or hang", async () => {
  const clock = fakeClock();
  const result = await waitForPaint(null, {
    ...clock,
    timeout: 3_000,
    read: scriptedRead([paint({ chars: 800, loading: 1 })]),
  });
  assert.equal(result.settled, false);
  assert.equal(result.waitedMs, 3_000);
  assert.equal(result.paint.loading, 1);
});

test("a page whose text never settles is photographed at the cap, unsettled", async () => {
  const clock = fakeClock();
  let chars = 500;
  const result = await waitForPaint(null, {
    ...clock,
    timeout: 2_000,
    read: async () => paint({ chars: (chars += 7), mainChars: chars, blocks: 3 }),
  });
  assert.equal(result.settled, false);
  assert.equal(result.waitedMs, 2_000);
});

test("a read that throws mid-navigation is waited through, not fatal", async () => {
  const clock = fakeClock();
  const content = paint({ chars: 811, mainChars: 600, blocks: 5 });
  let calls = 0;
  const result = await waitForPaint(null, {
    ...clock,
    read: async () => {
      calls += 1;
      if (calls <= 2) throw new Error("Execution context was destroyed");
      return content;
    },
  });
  assert.equal(result.settled, true);
  assert.equal(result.paint, content);
});

test("nextFrame resolves on presented frames and never hangs a throttled page", async () => {
  await nextFrame({ evaluate: async () => true }, 50);
  const started = Date.now();
  await nextFrame({ evaluate: () => new Promise(() => {}) }, 30);
  assert.ok(Date.now() - started < 1_000, "a page that runs no frames must not hang the shot");
  await nextFrame(
    {
      evaluate: async () => {
        throw new Error("page closed");
      },
    },
    50,
  );
});
