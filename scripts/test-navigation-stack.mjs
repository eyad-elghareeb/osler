#!/usr/bin/env node
/**
 * NavigationStack layer invariants — `npm run test:navigation-stack`.
 *
 * The defect this guards: drilling EBM → AI Generated in QBank left the
 * child folder layer resting half-open over its parent (parent visible on
 * the left, child clipped on the right), with the covered folder's card
 * menu buttons painting through the layer on top. Two invariants in
 * navigation-stack.tsx prevent it, and both are source-level shapes:
 *
 *   1. A layer's drag gesture arms only after its enter spring settles
 *      (`entered`), and a watchdog snaps the layer to x:0 if the spring
 *      never finishes. A live drag during enter could interrupt the
 *      spring and `dragSnapToOrigin` would park the layer mid-enter.
 *   2. Every layer carries an explicit z-index by depth (home 0), so a
 *      positioned descendant of a covered layer (the folder cards'
 *      `relative z-10` overflow button) cannot paint or hit-test above
 *      the opaque layer covering it.
 *
 * There is no DOM harness in this repo, so this reads the source the way
 * test-export-layout does; the behaviour itself is exercised in the
 * browser flows.
 */
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "source: the layer invariants written in navigation-stack.tsx";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(
  join(ROOT, "src/components/osler/navigation-stack.tsx"),
  "utf8",
);

const failures = [];
const need = (pattern, message) => {
  if (!pattern.test(src)) failures.push(message);
};

// 1. Drag arms only after the enter settles, and only on the top layer.
need(
  /const dragProps = isTop && entered && isPresent \? dismissProps : \{\};/,
  "navigation-stack.tsx no longer gates drag on the enter settling (isTop && entered && isPresent) — a grab during the push can park the layer half-open over its parent",
);
// The watchdog snaps a layer whose enter spring never finished to rest,
// but stands down while the layer is exiting.
need(
  /controls\.set\(\{ x: 0 \}\)/,
  "navigation-stack.tsx lost the enter watchdog snap (controls.set x:0) — a starved enter spring can leave a subpage resting at a fractional offset",
);
need(
  /presentRef\.current/,
  "navigation-stack.tsx watchdog no longer checks presence — it could snap a layer back to x:0 while it is sliding out on pop",
);
// The enter runs through animation controls, not a declarative target a
// drag can interrupt with no recovery.
need(
  /animate=\{controls\}/,
  "navigation-stack.tsx layer no longer animates through controls — the watchdog has nothing to snap",
);

// 2. Explicit stacking by depth: home 0, subpages depth + 1.
need(
  /style=\{\{ zIndex: 0 \}\}/,
  "navigation-stack.tsx home layer lost its explicit zIndex 0 — positioned descendants can paint above a subpage",
);
need(
  /zIndex: depth \+ 1/,
  "navigation-stack.tsx subpage layers lost their depth z-index — a covered folder's z-10 card menu button paints and hit-tests above the layer covering it",
);

if (failures.length) {
  console.error(`test-navigation-stack: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-navigation-stack: layer invariants hold");
