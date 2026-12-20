#!/usr/bin/env node
/**
 * Tests for scripts/lib/chunk-eval-scan.mjs. Runs without a build: the scanner
 * is a pure function over text, and the fixtures are the shapes a minifier
 * actually emits for the globalThis fallback.
 */
import { scanChunkText } from "./lib/chunk-eval-scan.mjs";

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

check("terser's guarded fallback is guarded", () => {
  const hits = scanChunkText('var g=typeof globalThis<"u"?globalThis:Function("return this")();');
  eq(hits.length, 1, "hits");
  eq(hits[0].shape, "guarded", "shape");
});

check("the unminified guarded fallback is guarded", () => {
  const hits = scanChunkText(
    'var g = typeof globalThis !== "undefined" ? globalThis : Function("return this")();',
  );
  eq(hits[0].shape, "guarded", "shape");
});

check("esbuild's typeof-with-!== spelling is guarded", () => {
  const hits = scanChunkText('var g="undefined"!=typeof globalThis?globalThis:Function("return this")();');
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

check("a guard that guards something else does not launder the hit", () => {
  const hits = scanChunkText('var g=typeof window<"u"?window:Function("return this")();');
  eq(hits[0].shape, "bare", "shape");
});

check("text without the needle yields nothing", () => {
  eq(scanChunkText("function a(){return 1}").length, 0, "hits");
});

check("every occurrence in a file is found, not just the first", () => {
  const hits = scanChunkText(
    'a=typeof globalThis<"u"?globalThis:Function("return this")();b=Function("return this")();',
  );
  eq(hits.length, 2, "hits");
  eq(hits[0].shape, "guarded", "first");
  eq(hits[1].shape, "bare", "second");
});

if (failures > 0) {
  console.error(`\ntest-chunk-eval-scan: ${failures} failure(s)`);
  process.exit(1);
}
console.log("test-chunk-eval-scan: all assertions hold");
