#!/usr/bin/env node
/**
 * Osler — Safari lookbehind compatibility codemod (postinstall).
 *
 * WHY: Safari <= 16.3 (notably every iPad stuck on iPadOS 15.x, and macOS
 * users on Safari 15.4–16.3) throws a SyntaxError while PARSING any script
 * containing a regex literal with a lookbehind `(?<=` / `(?<!`. The whole
 * chunk fails to evaluate — no error reaches the app — so every surface that
 * loads it renders nothing (the "content does not show" class of report).
 * Three runtime dependencies ship lookbehind literals into the bundle:
 *
 *   1. @milkdown/preset-commonmark — strong input rule (`**bold**` / `__bold__`)
 *   2. @milkdown/preset-gfm        — strikethrough input rule (`~~del~~` / `~del~`)
 *      (both load with the milkdown article reader/editor chunks used by the
 *      Learn + Library article surfaces and the admin content studio)
 *   3. mdast-util-gfm-autolink-literal — email autolink regex (loads with the
 *      remark-gfm chunk used by the student article pipeline + AI markdown)
 *
 * WHAT: rewrites those three literals to lookbehind-free equivalents with
 * identical semantics:
 *   - the two input rules get a tiny `{ exec }` matcher that enforces the
 *     `(?<![\w:/])` boundary with an explicit char-code check between
 *     candidate matches (prosemirror-inputrules only ever calls `.exec()`);
 *   - the email lookbehind is simply dropped: `findEmail` already gates on
 *     `previous()`, which enforces the exact same left-boundary in plain JS
 *     (findUrl relies on `previous()` alone for the identical rule).
 *
 * Idempotent (safe on every `npm install`), verifies its own output, and
 * warns loudly — without failing the install — if a dependency update moves
 * or removes the target pattern. Run with --strict (or --check) from CI to
 * turn that warning into a failure, or to assert the patched state without
 * writing.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has("--check");
const STRICT = args.has("--strict") || CHECK_ONLY;

const MARKER = "osler:safari-lookbehind-fix";

/** Boundary check shared by both input-rule rewrites: `(?<![\w:/])`.
 *  \w is ASCII-only in JS regex — replicate it with char codes so no
 *  lookaround and no unicode class escapes are needed. Tab-indented to
 *  match the milkdown lib files. */
const BOUNDARY_CHECK = [
  "\t\t\t\t\t\tif (m.index === 0) return m;",
  "\t\t\t\t\t\tconst c = text.charCodeAt(m.index - 1);",
  "\t\t\t\t\t\tif (!(c === 58 /* : */ || c === 47 /* / */ || c === 95 /* _ */ ||",
  "\t\t\t\t\t\t\t(c >= 48 && c <= 57) /* 0-9 */ || (c >= 65 && c <= 90) /* A-Z */ || (c >= 97 && c <= 122) /* a-z */))",
  "\t\t\t\t\t\t\treturn m;",
].join("\n");

/** Wrap an end-anchored, lookbehind-free regex into the object shape
 *  prosemirror-inputrules consumes (`rule.match.exec(textBefore)`).
 *
 *  The loop enumerates candidate match START positions left to right — after
 *  a rejected boundary it retries from m.index + 1, because the lookbehind
 *  original can still match starting INSIDE a rejected attempt (e.g. on
 *  `:~~x~~` it rejects `~~x~~` at index 1 but accepts `~x~~` at index 2).
 *  A plain global-exec loop would skip the whole first span and miss it. */
const mkMatcher = (comment, innerSource) => [
  "(() => {",
  `\t\t\t\t// [${MARKER}] ${comment.split("\n").map((l) => l.replace(/^\s*\/\/\s*/, "")).join("\n\t\t\t\t// ")}`,
  `\t\t\t\tconst re = /${innerSource}/g;`,
  "\t\t\t\treturn {",
  "\t\t\t\t\texec(text) {",
  "\t\t\t\t\t\tlet from = 0;",
  "\t\t\t\t\t\twhile (from <= text.length) {",
  "\t\t\t\t\t\t\tre.lastIndex = from;",
  "\t\t\t\t\t\t\tconst m = re.exec(text);",
  "\t\t\t\t\t\t\tif (!m) return null;",
  BOUNDARY_CHECK,
  "\t\t\t\t\t\t\tfrom = m.index + 1;",
  "\t\t\t\t\t\t}",
  "\t\t\t\t\t\treturn null;",
  "\t\t\t\t\t}",
  "\t\t\t\t};",
  "\t\t\t})()",
].join("\n");

const TARGETS = [
  {
    name: "@milkdown/preset-commonmark — strong input rule",
    file: "node_modules/@milkdown/preset-commonmark/lib/index.js",
    find: "markRule(/(?<![\\w:/])(?:\\*\\*|__)([^*_]+?)(?:\\*\\*|__)(?![\\w/])$/",
    replace:
      "markRule(" +
      mkMatcher(
        "Safari <= 16.3 cannot parse lookbehind regex literals, which killed\n\t\t\t\t// this entire chunk. Emulates the original negative-lookbehind boundary\n\t\t\t\t// (not preceded by a word character, colon or slash) with an explicit\n\t\t\t\t// char-code check between candidate matches — identical semantics.",
        "(?:\\*\\*|__)([^*_]+?)(?:\\*\\*|__)(?![\\w/])$"
      ),
  },
  {
    name: "@milkdown/preset-gfm — strikethrough input rule",
    file: "node_modules/@milkdown/preset-gfm/lib/index.js",
    find: "markRule(/(?<![\\w:/])(~{1,2})(.+?)\\1(?!\\w|\\/)$/",
    replace:
      "markRule(" +
      mkMatcher(
        "Safari <= 16.3 cannot parse lookbehind regex literals, which killed\n\t\t\t\t// this entire chunk. Emulates the original negative-lookbehind boundary\n\t\t\t\t// (not preceded by a word character, colon or slash) with an explicit\n\t\t\t\t// char-code check between candidate matches — identical semantics.",
        "(~{1,2})(.+?)\\1(?!\\w|\\/)$"
      ),
  },
  {
    name: "mdast-util-gfm-autolink-literal — email autolink",
    file: "node_modules/mdast-util-gfm-autolink-literal/lib/index.js",
    find: "[/(?<=^|\\s|\\p{P}|\\p{S})([-.\\w+]+)@([-\\w]+(?:\\.[-\\w]+)+)/gu, findEmail]",
    replace:
      "[/* [" +
      MARKER + "] Safari <= 16.3 cannot parse lookbehind regex literals — the\n" +
      "         // lookbehind here was redundant: findEmail gates on previous(),\n" +
      "         // which enforces the identical left-boundary (start / unicode\n" +
      "         // whitespace / punctuation, not `/`) in plain JS — exactly like\n" +
      "         // findUrl, which relies on previous() alone. */\n" +
      "        /([-.\\w+]+)@([-\\w]+(?:\\.[-\\w]+)+)/gu, findEmail]",
  },
];

let failures = 0;
let alreadyPatched = 0;
let patched = 0;

for (const target of TARGETS) {
  const file = path.join(root, target.file);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    console.error(`✗ ${target.name}: ${target.file} not found — is the dependency installed?`);
    failures++;
    continue;
  }

  if (text.includes(MARKER)) {
    alreadyPatched++;
    console.log(`= ${target.name}: already patched, skipping`);
    continue;
  }

  if (!text.includes(target.find)) {
    // The pattern is gone. Either upstream fixed it (great) or the literal
    // moved and a lookbehind still ships — check the whole file.
    if (!/\(\?<[=!]/.test(text)) {
      console.log(`= ${target.name}: target literal not found and no lookbehind remains — upstream likely fixed it`);
      continue;
    }
    console.error(
      `! ${target.name}: expected literal moved but the file still contains a lookbehind —\n    update scripts/fix-safari-lookbehind.mjs for the new pattern.\n    File: ${target.file}`
    );
    failures++;
    continue;
  }

  if (CHECK_ONLY) {
    console.error(`✗ ${target.name}: NOT patched (check mode) — run: node scripts/fix-safari-lookbehind.mjs`);
    failures++;
    continue;
  }

  const next = text.replace(target.find, target.replace);
  if (next === text) {
    console.error(`✗ ${target.name}: replacement produced no change`);
    failures++;
    continue;
  }
  if (/\(\?<[=!]/.test(next)) {
    console.error(`! ${target.name}: a lookbehind still remains after patching — inspect ${target.file}`);
    failures++;
    continue;
  }
  if (!next.includes(MARKER)) {
    console.error(`✗ ${target.name}: marker missing after patch — internal error`);
    failures++;
    continue;
  }
  writeFileSync(file, next);
  patched++;
  console.log(`✓ ${target.name}: patched (${target.file})`);
}

console.log(`\nsafari-lookbehind-fix: ${patched} patched, ${alreadyPatched} already patched, ${failures} problem(s)`);

if (failures > 0 && STRICT) {
  process.exit(1);
}
