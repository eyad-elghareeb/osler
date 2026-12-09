#!/usr/bin/env node
/**
 * Article bookmarks: the two-phase LWW set - `npm run test:article-bookmarks`.
 *
 * This module was extracted out of storage.ts unchanged, so the test is here to
 * hold the behaviour still: a re-add outranks an earlier removal, a merge is a
 * per-field max that converges whichever device syncs first, a legacy bare
 * array still reads, and clear() wipes and notifies.
 *
 * Runs the real module against a fake localStorage instead of grepping source.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.article-bookmarks.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/article-bookmarks.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

// Minimal browser surface: the module only touches localStorage, window and
// CustomEvent, and only through typeof guards.
const store = new Map();
const events = [];
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};
globalThis.CustomEvent = class {
  constructor(type) {
    this.type = type;
  }
};
globalThis.window = { dispatchEvent: (e) => void events.push(e.type) };

const { articleBookmarks, ARTICLE_BOOKMARKS_KEY, readBookmarkState } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// toggle on, then off
store.clear();
eq(articleBookmarks.toggle("a/one.md"), ["a/one.md"], "toggle adds a live path");
eq(articleBookmarks.live(), ["a/one.md"], "live() reports the added path");
eq(articleBookmarks.toggle("a/one.md"), [], "toggling again removes it");
eq(articleBookmarks.live(), [], "live() is empty after removal");

// a re-add after a removal wins: both counters grow
const readded = articleBookmarks.toggle("a/one.md");
eq(readded, ["a/one.md"], "a re-add outranks the earlier removal");
const entry = readBookmarkState()["a/one.md"];
if (!(entry.a > (entry.d ?? 0))) failures.push("the re-add must read as live again");

// merge takes the max of each counter, and reports whether it changed anything
store.clear();
articleBookmarks.toggle("keep.md"); // local add
const merged = articleBookmarks.merge({
  "keep.md": { a: 1, d: Date.now() + 1000 }, // remote removal newer than the local add
  "remote.md": { a: Date.now() },
});
eq(merged, true, "merge reports a change");
eq(articleBookmarks.live(), ["remote.md"], "a newer remote removal wins over the local add");
eq(articleBookmarks.merge({ "remote.md": { a: 1 } }), false, "merging older counters changes nothing");

// legacy bare-array state still reads
store.clear();
store.set(ARTICLE_BOOKMARKS_KEY, JSON.stringify(["legacy/a.md", "legacy/b.md"]));
eq(articleBookmarks.live().sort(), ["legacy/a.md", "legacy/b.md"], "a legacy bare array still reads as bookmarked");

// Same for the older truthy-scalar shape.
store.clear();
store.set(ARTICLE_BOOKMARKS_KEY, JSON.stringify({ "legacy/c.md": true, "legacy/d.md": 1712345678 }));
eq(articleBookmarks.live().sort(), ["legacy/c.md", "legacy/d.md"], "legacy truthy scalars still read as bookmarked");

// ...and a real removal still outranks a migrated legacy entry.
store.clear();
store.set(ARTICLE_BOOKMARKS_KEY, JSON.stringify(["legacy/e.md"]));
eq(articleBookmarks.merge({ "legacy/e.md": { a: 1, d: Date.now() } }), true, "a removal can land on a migrated entry");
eq(articleBookmarks.live(), [], "the removal wins over the migrated legacy entry");

// garbage does not throw and does not resurrect anything
store.set(ARTICLE_BOOKMARKS_KEY, "{not json");
eq(articleBookmarks.live(), [], "unreadable state reads as empty");

// clear wipes and notifies the app
store.clear();
articleBookmarks.toggle("x.md");
events.length = 0;
articleBookmarks.clear();
eq(articleBookmarks.live(), [], "clear() wipes the set");
eq(events, ["osler-bookmarks-changed"], "clear() notifies listeners");

if (failures.length) {
  console.error(`FAIL - ${failures.length} bookmark problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - bookmarks: LWW add/remove, max-merge, legacy migration, clear");
