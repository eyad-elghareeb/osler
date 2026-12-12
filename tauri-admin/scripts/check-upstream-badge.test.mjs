// Tests for check-upstream-badge.mjs and for the rule that decides a badge.
// Run with: node --test tauri-admin/scripts/check-upstream-badge.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkUpstreamBadge } from "./check-upstream-badge.mjs";

const require = createRequire(import.meta.url);
const { badgesFrom, badgeKey } = require("../frontend/upstream.js");

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, "..", "frontend", rel), "utf8");
const mainJs = read("main.js");
const indexHtml = read("index.html");
const instancesJs = read(join("views", "instances.js"));

test("the real app asks on launch and draws the badge", () => {
  assert.deepEqual(checkUpstreamBadge({ mainJs, indexHtml, instancesJs }), []);
});

test("removing the launch check is caught", () => {
  const broken = mainJs.replace(
    "if (window.OslerAdminUpstream) window.OslerAdminUpstream.start();\n      navigateDefault",
    "navigateDefault"
  );
  assert.match(
    checkUpstreamBadge({ mainJs: broken, indexHtml, instancesJs }).join("; "),
    /boot never starts the upstream check/
  );
});

test("removing the script tag is caught", () => {
  const broken = indexHtml.replace('  <script src="upstream.js"></script>\n', "");
  assert.match(
    checkUpstreamBadge({ mainJs, indexHtml: broken, instancesJs }).join("; "),
    /does not load upstream\.js/
  );
});

test("a badge that does nothing when pressed is caught", () => {
  const broken = instancesJs.replace('badge.addEventListener("click"', 'badge.setAttribute("data-click"');
  assert.match(checkUpstreamBadge({ mainJs, indexHtml, instancesJs: broken }).join("; "), /badge is not pressable/);
});

test("an update button that ignores the badge is caught", () => {
  const broken = instancesJs.replace("const behind = linked.find(", "const behind = linked.slice(");
  assert.match(checkUpstreamBadge({ mainJs, indexHtml, instancesJs: broken }).join("; "), /no longer prefers the instance the badge is on/);
});

test("a list that never reads the badge is caught", () => {
  const broken = instancesJs.replaceAll("window.OslerAdminUpstream.stateFor(", "(function(){})(");
  assert.match(
    checkUpstreamBadge({ mainJs, indexHtml, instancesJs: broken }).join("; "),
    /never asks for a badge/
  );
});

test("a list that never redraws when the answer lands is caught", () => {
  const broken = instancesJs.replace("window.OslerAdminUpstream.subscribe(", "(() => {})(");
  assert.match(
    checkUpstreamBadge({ mainJs, indexHtml, instancesJs: broken }).join("; "),
    /does not redraw/
  );
});

test("only an instance that is really behind earns a badge", () => {
  const badges = badgesFrom([
    { path: "/home/eyad/osler-school", state: "behind", behind: 4 },
    { path: "/home/eyad/osler-exams", state: "current", behind: 0 },
    { path: "/home/eyad/osler-old", state: "unknown" },
    { path: "", state: "behind", behind: 2 },
    null,
  ]);
  assert.deepEqual(Object.keys(badges), ["/home/eyad/osler-school"]);
  assert.deepEqual(badges["/home/eyad/osler-school"], { behind: 4 });
});

test("a count GitHub did not give is not invented", () => {
  const badges = badgesFrom([{ path: "/x", state: "behind" }]);
  assert.deepEqual(badges["/x"], { behind: null });
});

test("the same folder written two ways is one row", () => {
  const badges = badgesFrom([{ path: "C:\\Osler\\School\\", state: "behind", behind: 1 }]);
  assert.deepEqual(Object.keys(badges), ["c:/osler/school"]);
});

test("a count is shown as a count and a move is not dressed up as one", () => {
  // GitHub compared the branches: the number is exact.
  assert.equal(badgeKey({ behind: 3 }), "instances.upstreamAheadCount");
  assert.equal(badgeKey({ behind: 0 }), "instances.upstreamAheadCount");
  // GitHub refused the comparison and the recorded commit is not main's tip:
  // the app knows something moved, not how far, and says exactly that.
  assert.equal(badgeKey({ behind: null }), "instances.upstreamMoved");
  assert.equal(badgeKey(null), null);
});

test("the two badge sentences are never the same sentence", () => {
  // "main is ahead: null commits" would be worse than no badge at all.
  assert.notEqual(badgeKey({ behind: 3 }), badgeKey({ behind: null }));
});
