#!/usr/bin/env node
/**
 * Tests for scripts/lib/chunk-eval-scan.mjs.
 *
 * Two kinds, deliberately kept apart:
 *
 *   1. fixtures copied verbatim from the CI log that first failed this scan
 *      (scripts/fixtures/chunk-eval-windows.txt). These are the ones that matter:
 *      the first version of this scanner was green because its fixtures encoded
 *      its own guess about what minified output looks like, and real output then
 *      failed it on five chunks. Those five are checked here as they arrived,
 *      including the one that still carries an un-decoded `&amp;`.
 *
 *   2. structural tests for the rule itself — each idiom, and the ways a hit can
 *      fail to be guarded. These are written here rather than taken from a log,
 *      and they say so.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WINDOW_BEFORE, scanChunkText } from "./lib/chunk-eval-scan.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`OK  - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL - ${name}: ${error.message}`);
  }
}
function eq(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`);
}

// ---- 1. the five windows CI found, verbatim --------------------------------
check("every window from the CI log classifies as the log expects", () => {
  const file = join(root, "scripts/fixtures/chunk-eval-windows.txt");
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"));
  const guarded = lines.filter((line) => line.startsWith("guarded\t"));
  const bare = lines.filter((line) => line.startsWith("bare\t"));
  if (guarded.length < 5) {
    throw new Error(
      `only ${guarded.length} guarded fixtures; the CI log that failed this scan had five. ` +
        "Do not replace them with hand-written ones — that is how the first version went green on a wrong assumption.",
    );
  }
  if (bare.length < 1) throw new Error("no bare fixture: the widening must be proved not to swallow a gadget");
  for (const line of lines) {
    const [expected, where, window] = line.split("\t");
    const hits = scanChunkText(window);
    const got = hits.map((hit) => hit.shape).join(",") || "none";
    if (got !== expected) throw new Error(`${where}: expected ${expected}, got ${got}`);
  }
});

// ---- 2. the rule's own shapes ---------------------------------------------
check("the ternary on globalThis is guarded", () => {
  const hits = scanChunkText('var g=typeof globalThis<"u"?globalThis:Function("return this")();');
  eq(hits[0].shape, "guarded", "shape");
});

check("the unminified ternary is guarded", () => {
  const hits = scanChunkText(
    'var g = typeof globalThis !== "undefined" ? globalThis : Function("return this")();',
  );
  eq(hits[0].shape, "guarded", "shape");
});

check("a typeof test on a parameter, paired with it, is guarded", () => {
  const hits = scanChunkText('var w="object"==typeof t&&t||Function("return this")();');
  eq(hits[0].shape, "guarded", "shape");
});

check("a typeof test on a member expression is guarded", () => {
  const hits = scanChunkText('var w="object"==typeof t.e&&t.e||Function("return this")();');
  eq(hits[0].shape, "guarded", "shape");
});

check("self.Object===Object alone is guarded", () => {
  const hits = scanChunkText("var w=self&&self&&self.Object===Object&&self,e=i||n||Function(\"return this\")();");
  eq(hits[0].shape, "guarded", "shape");
});

check("self.self==self alone is guarded", () => {
  const hits = scanChunkText('var w=self.self==self?self:Function("return this")();');
  eq(hits[0].shape, "guarded", "shape");
});

check("single quotes are still the same needle", () => {
  const hits = scanChunkText("var g=typeof globalThis<\"u\"?globalThis:Function('return this')();");
  eq(hits.length, 1, "hits");
  eq(hits[0].shape, "guarded", "shape");
});

check("a bare call is bare", () => {
  const hits = scanChunkText('const w=Function("return this")();');
  eq(hits[0].shape, "bare", "shape");
});

check("the constructor held as a value is bare", () => {
  const hits = scanChunkText('var f=Function("return this");f().x=1;');
  eq(hits[0].shape, "bare", "shape");
});

check("an || chain with no global proof in it is bare", () => {
  const hits = scanChunkText('var r=x||y||Function("return this")();');
  eq(hits[0].shape, "bare", "shape");
});

check("a conditional that is not a typeof test does not launder the hit", () => {
  const hits = scanChunkText('var r=window?window:Function("return this")();');
  eq(hits[0].shape, "bare", "shape");
});

check("a typeof test on a different operand than the one used does not launder it", () => {
  const hits = scanChunkText('var r="object"==typeof a&&b||Function("return this")();');
  eq(hits[0].shape, "bare", "shape");
});

check("evidence beyond the fixed window is bare, not searched for", () => {
  const far = `var g=typeof globalThis<"u"?globalThis:0;${"x".repeat(WINDOW_BEFORE + 50)}`;
  const hits = scanChunkText(`${far}Function("return this")();`);
  eq(hits[0].shape, "bare", "shape");
});

check("text without the needle yields nothing", () => {
  eq(scanChunkText("function a(){return 1}").length, 0, "hits");
});

check("every occurrence in a file is found, not just the first", () => {
  const hits = scanChunkText(
    'a=Function("return this")();b=Function("return this")();c=Function("return this")();',
  );
  eq(hits.length, 3, "hits");
});

// The known false negative, asserted so it is visible rather than discovered:
// a bare call inside the window of a guarded shape inherits its evidence. The
// real idiom needs that leniency (lodash declares freeSelf in an earlier
// statement), and a regex cannot tell the two apart. Recorded, not hidden.
check("a bare call in the window after a guarded one is reported guarded (known false negative)", () => {
  const hits = scanChunkText(
    'a=typeof globalThis<"u"?globalThis:Function("return this")();b=Function("return this")();',
  );
  eq(hits.length, 2, "hits");
  eq(hits[0].shape, "guarded", "first");
  eq(hits[1].shape, "guarded", "second — see the blind-spots note in the scanner header");
});

if (failures > 0) {
  console.error(`\ntest-chunk-eval-scan: ${failures} failure(s)`);
  process.exit(1);
}
console.log("test-chunk-eval-scan: all assertions hold");
