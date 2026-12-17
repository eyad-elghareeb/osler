#!/usr/bin/env node
/**
 * NBME block flow: `npm run test:nbme-mode`.
 *
 * The rules here decide when a student sees an answer during a sitting, so the
 * failure mode that matters is a block boundary that is off by one — it either
 * hides feedback that was earned or leaks it mid-block.
 */
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".nbme-build";
let mod = null;
try {
  await esbuild.build({ entryPoints: ["src/lib/osler/qbank/nbme-mode.ts"], bundle: true, format: "cjs", platform: "node", outdir: DIR, logLevel: "silent" });
  mod = require(path.resolve(DIR, "nbme-mode.js"));
} catch (e) {
  console.log("  FAIL module missing or unbuildable:", String(e.message).split("\n")[0]);
}
let pass = 0, fail = 0;
const check = (name, cond) => { if (cond) { pass++; console.log("  ok  ", name); } else { fail++; console.log("  FAIL", name); } };

if (!mod) {
  console.log(`\n${pass} passed, ${fail} failed (module not built)`);
  process.exit(1);
}
const { planNbmeBlocks, blockOfQuestion, blockForQuestion, isBlockComplete, canRevealAnswer, nextBlock, NBME_DEFAULT_BLOCK_SIZE } = mod;

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

check("40 questions at 40 is one full block", eq(planNbmeBlocks(40, 40), [{ index: 0, first: 0, last: 39, count: 40 }]));
check("50 at 40 is 40 plus a short 10", eq(planNbmeBlocks(50, 40).map((b) => b.count), [40, 10]));
check("the short block keeps its real bounds", eq(planNbmeBlocks(50, 40)[1], { index: 1, first: 40, last: 49, count: 10 }));
check("80 at 40 is two blocks", planNbmeBlocks(80, 40).length === 2);
check("exact multiples do not produce an empty tail", planNbmeBlocks(80, 40).every((b) => b.count > 0));
check("zero questions is no blocks", eq(planNbmeBlocks(0, 40), []));
check("a negative total is no blocks", eq(planNbmeBlocks(-5, 40), []));
check("a fractional total floors", eq(planNbmeBlocks(40.9, 40).map((b) => b.count), [40]));
check("block size 0 falls back to the default", planNbmeBlocks(80, 0)[0].count === NBME_DEFAULT_BLOCK_SIZE);
check("a fractional block size floors", eq(planNbmeBlocks(30, 20.7).map((b) => b.count), [20, 10]));
check("one question is one block of one", eq(planNbmeBlocks(1, 40), [{ index: 0, first: 0, last: 0, count: 1 }]));

check("question 0 is in block 0", blockOfQuestion(0, 40) === 0);
check("question 39 is still block 0", blockOfQuestion(39, 40) === 0);
check("question 40 opens block 1", blockOfQuestion(40, 40) === 1);
check("a negative index has no block", blockOfQuestion(-1, 40) === -1);

const blocks = planNbmeBlocks(50, 40);
check("blockForQuestion finds the block by range", eq(blockForQuestion(45, 50, 40), blocks[1]));
check("blockForQuestion past the end is null", blockForQuestion(60, 50, 40) === null);

check("a block is complete at its own size", isBlockComplete(blocks[0], 40) === true);
check("one short is not complete", isBlockComplete(blocks[0], 39) === false);
check("a short block completes at its own size", isBlockComplete(blocks[1], 10) === true);

check("answers stay shut before submission", canRevealAnswer({ blockSubmitted: false }) === false);
check("answers open after submission", canRevealAnswer({ blockSubmitted: true }) === true);

check("the next block is the following one", eq(nextBlock(blocks, 0), blocks[1]));
check("there is no block after the last", nextBlock(blocks, 1) === null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
