#!/usr/bin/env node
/**
 * Viewport values come from the query, not from a stale width read.
 *
 * The defect this guards: `useIsMobile` and `useIsTablet` stored a boolean that
 * a listener re-derived from `window.innerWidth`. On iOS during an orientation
 * change the media-query change can be delivered while innerWidth still reports
 * the pre-rotation width, so the listener stored the OLD answer, and because
 * the query never changed again nothing corrected it - the split/swipe layout
 * stayed latched until a reload. Deriving the layout was never the problem; the
 * stored value was.
 *
 * A synchronous `window.innerWidth` read is still allowed, and only in the
 * first-render initialiser, where nothing else exists and the phone must paint
 * its layout immediately. That asymmetry is deliberate and is what a later
 * reader will want to "clean up", so it is pinned here rather than described.
 */
import fs from "node:fs";
import { stripComments } from "./lib/code-text.mjs";

const FILES = ["src/hooks/use-mobile.ts", "src/components/osler/qbank/quiz-view.tsx"];
const problems = [];

for (const file of FILES) {
  const src = stripComments(fs.readFileSync(file, "utf8"));
  const lines = src.split("\n");
  lines.forEach((line, i) => {
    if (!line.includes("innerWidth")) return;
    // Allowed only on a first-render initialiser: `useState(() => ... innerWidth`
    // on the same statement, which in this codebase is written across two lines
    // for the ternary. A listener or an observer callback may never read it.
    // Walk up to the nearest boundary: a `useState(` initialiser (allowed) or
    // anything that could be a listener or callback body (not allowed). Multi-
    // line initialisers are the normal shape here, so a fixed line count would
    // either miss them or wave a listener through.
    let inInitialiser = false;
    for (let back = 0; back <= 5 && i - back >= 0; back++) {
      const above = lines[i - back];
      if (/useState\s*(<[^>]*>)?\s*\(/.test(above)) { inInitialiser = true; break; }
      if (/useEffect\s*\(|addEventListener\s*\(|Observer\s*\(|=>\s*\{/.test(above)) break;
    }
    if (!inInitialiser) {
      problems.push(`${file}:${i + 1}: innerWidth read outside a first-render initialiser - a listener must write the media query's own answer`);
    }
  });
}

// The two hooks must write `mql.matches`, and must never write a fresh read.
const hooks = stripComments(fs.readFileSync("src/hooks/use-mobile.ts", "utf8"));
for (const setter of ["setIsMobile", "setIsTablet"]) {
  if (!new RegExp(`${setter}\\(mql\\.matches\\)`).test(hooks)) {
    problems.push(`src/hooks/use-mobile.ts: ${setter} is not written from mql.matches`);
  }
  if (new RegExp(`${setter}\\(window\\.innerWidth`).test(hooks)) {
    problems.push(`src/hooks/use-mobile.ts: ${setter} is written from window.innerWidth - that is the stale read that latched the layout`);
  }
}

if (problems.length) {
  console.log(`  FAIL viewport sources:\n    ${problems.join("\n    ")}`);
  process.exit(1);
}
console.log("  ok viewport: listeners write the query's answer, and innerWidth lives only in first-render initialisers");
