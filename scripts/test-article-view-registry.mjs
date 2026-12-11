#!/usr/bin/env node
/**
 * Article-view registry: `npm run test:article-view-registry`.
 *
 * `article-view-registry.ts` holds the stack of open article readers that the
 * global content context menu acts on. A wrong answer is a wrong action on the
 * wrong article: Share and Copy link producing another article's URL, or Export
 * PDF opening a dialog on a reader that is no longer on screen.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/article-view-registry.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.article-view-registry.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { setArticleViewContext, clearArticleViewContext, getArticleViewContext } = requireBundle("../out/.article-view-registry.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const reader = { title: "Community-acquired pneumonia", specialty: "Respiratory", link: "/library/?article=pneumonia.md" };
let exported = 0;
const modal = { title: "STEMI", link: "/library/?article=stemi.md", requestExportPdf: () => { exported += 1; } };

// --- empty -----------------------------------------------------------------
eq(getArticleViewContext(), null, "no open article reads as null");

// --- one reader ------------------------------------------------------------
setArticleViewContext(reader);
eq(getArticleViewContext(), reader, "the open reader is the current context");

// --- the modal opens on top ------------------------------------------------
setArticleViewContext(modal);
eq(getArticleViewContext(), modal, "the newest context wins");
getArticleViewContext().requestExportPdf();
eq(exported, 1, "the menu calls the top reader's export");

// --- the modal closes ------------------------------------------------------
clearArticleViewContext(modal);
eq(getArticleViewContext(), reader, "closing the modal restores the reader underneath");
ok(getArticleViewContext().requestExportPdf === undefined, "and the menu sees a reader with no export flow");

// --- closing something that was never registered --------------------------
const stray = { title: "Never opened" };
clearArticleViewContext(stray);
eq(getArticleViewContext(), reader, "clearing an unregistered context leaves the stack alone");

// --- closing the reader ----------------------------------------------------
clearArticleViewContext(reader);
eq(getArticleViewContext(), null, "closing the last reader empties the stack");

// --- closing a context that is not on top ---------------------------------
const a = { title: "A" };
const b = { title: "B" };
const c = { title: "C" };
setArticleViewContext(a);
setArticleViewContext(b);
setArticleViewContext(c);
clearArticleViewContext(a);
eq(getArticleViewContext(), c, "clearing a buried context leaves the top alone");
clearArticleViewContext(c);
eq(getArticleViewContext(), b, "and the next close falls through to what is left");

// --- an equal-but-different object is not the registered one --------------
const lookalike = { title: "B" };
clearArticleViewContext(lookalike);
eq(getArticleViewContext(), b, "a different object with the same title does not deregister the real one");

// --- the same context registered twice ------------------------------------
// A reader that re-registers on a re-render must not leave a ghost behind
// after it closes once.
const twice = { title: "Re-registered" };
setArticleViewContext(b);
setArticleViewContext(twice);
setArticleViewContext(twice);
clearArticleViewContext(twice);
eq(getArticleViewContext()?.title, "Re-registered", "a re-registered context still has one entry after one close");
clearArticleViewContext(twice);
eq(getArticleViewContext(), b, "and closing again falls through to the reader beneath");

if (failures.length) {
  console.error(`test:article-view-registry - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:article-view-registry - ok");
