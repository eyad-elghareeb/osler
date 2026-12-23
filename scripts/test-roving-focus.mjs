#!/usr/bin/env node
/** Roving tabindex arithmetic: arrows wrap, RTL flips Left/Right, Home/End jump. */
const CLAIM = "runs: rovingTargetIndex from src/lib/osler/roving-focus.ts, bundled with esbuild, over arrow, Home and End keys in LTR and RTL";
import assert from "node:assert/strict";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.roving-focus.cjs";
runNpx(
  ["esbuild", "src/lib/osler/roving-focus.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);
const { rovingTargetIndex } = createRequire(import.meta.url)(`../${OUT}`);

assert.equal(rovingTargetIndex("ArrowRight", 0, 3, false), 1);
assert.equal(rovingTargetIndex("ArrowRight", 2, 3, false), 0, "wraps at the end");
assert.equal(rovingTargetIndex("ArrowLeft", 0, 3, false), 2, "wraps at the start");
assert.equal(rovingTargetIndex("ArrowRight", 0, 3, true), 2, "RTL: Right points at the previous item");
assert.equal(rovingTargetIndex("ArrowLeft", 0, 3, true), 1, "RTL: Left points at the next item");
assert.equal(rovingTargetIndex("Home", 2, 3, false), 0);
assert.equal(rovingTargetIndex("End", 0, 3, true), 2);
assert.equal(rovingTargetIndex("Tab", 0, 3, false), -1);
assert.equal(rovingTargetIndex("ArrowRight", -1, 3, false), -1);

console.log("test:roving-focus - ok");
console.log(`  ${CLAIM}`);
