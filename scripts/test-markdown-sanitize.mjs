#!/usr/bin/env node
/**
 * Authored-markdown link guard: `npm run test:markdown-sanitize`.
 *
 * `src/lib/osler/markdown-sanitize.ts` neutralises dangerous link schemes on
 * the Milkdown path, which parses raw markdown directly (the rehype article
 * pipeline has its own protocol allowlist). It had no test, and it fails in the
 * one direction nobody sees: an obfuscated `javascript:` target that survives
 * becomes a live link in an article the student reads, with no error anywhere.
 *
 * The contract these assertions pin:
 *   1. no dangerous scheme survives, in any spelling an author or a paste can
 *      produce (case, entities, escaped punctuation, control characters,
 *      angle brackets, leading whitespace, reference definitions, autolinks,
 *      raw anchors);
 *   2. the link itself stays, pointing at `#`, so the surrounding text reads
 *      the same;
 *   3. ordinary targets come back byte-identical, and an image keeps its
 *      `data:image/...` URI while a link wrapping that image does not inherit
 *      the exemption.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/markdown-sanitize.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.markdown-sanitize.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { sanitizeMarkdownLinks, stripMarkdownDestinations } = requireBundle("../out/.markdown-sanitize.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const SCHEME = /(?:javascript|vbscript|file|data):/i;

/** The target is neutralised: no scheme left anywhere and the link points at `#`. */
const neutralised = (input, label) => {
  const out = sanitizeMarkdownLinks(input);
  if (SCHEME.test(out)) failures.push(`${label}: scheme survived -> ${JSON.stringify(out)}`);
  if (!out.includes("#")) failures.push(`${label}: no "#" target -> ${JSON.stringify(out)}`);
  return out;
};

// --- 1. dangerous schemes, however they are spelled -------------------------
for (const scheme of ["javascript", "JaVaScRiPt", "vbscript", "file"]) {
  neutralised(`[a](${scheme}:alert(1))`, `inline ${scheme}`);
  neutralised(`[a](<${scheme}:alert(1)>)`, `inline angle ${scheme}`);
  neutralised(`[a]( ${scheme}:alert(1) )`, `inline padded ${scheme}`);
  neutralised(`[a](${scheme}:alert(1) "title")`, `inline with title ${scheme}`);
  neutralised(`[a]: ${scheme}:alert(1)`, `reference ${scheme}`);
  neutralised(`[a]: <${scheme}:alert(1)>`, `reference angle ${scheme}`);
  neutralised(`<${scheme}:alert(1)>`, `autolink ${scheme}`);
  neutralised(`<a href="${scheme}:alert(1)">x</a>`, `anchor quoted ${scheme}`);
  neutralised(`<a href=${scheme}:alert(1)>x</a>`, `anchor bare ${scheme}`);
  neutralised(`line one\n[a](${scheme}:alert(1))`, `after a newline ${scheme}`);
  // CommonMark lets a reference definition put its destination on the
  // next line; the same-line regex alone left that spelling intact.
  neutralised(`[a]\n\n[a]:\n  ${scheme}:alert(1)`, `reference next line ${scheme}`);
  neutralised(`[a]\n\n[a]:\n  <${scheme}:alert(1)>`, `reference next line angle ${scheme}`);
  neutralised(`[a]\n\n[a]:\n  ${scheme}:alert(1) "title"`, `reference next line title ${scheme}`);
}

// Entity and escape obfuscation: every decoding step in `normaliseTarget` is
// load-bearing, so each one gets its own case.
/** No dangerous scheme survives, without requiring the target to be rewritten. */
const noScheme = (input, label) => {
  const out = sanitizeMarkdownLinks(input);
  if (SCHEME.test(out)) failures.push(`${label}: scheme survived -> ${JSON.stringify(out)}`);
  return out;
};

const OBFUSCATED = [
  ["jav&#x61;script:alert(1)", "hex entity"],
  ["jav&#97;script:alert(1)", "decimal entity"],
  ["javascript&colon;alert(1)", "&colon;"],
  ["java&Tab;script:alert(1)", "&Tab;"],
  ["java&NewLine;script:alert(1)", "&NewLine;"],
  ["javascript\\:alert(1)", "escaped colon"],
  ["java\u0009script:alert(1)", "raw tab", true],
  ["java\u0000script:alert(1)", "raw NUL"],
  ["\u0001javascript:alert(1)", "leading control character"],
];
for (const [target, label, literalWhitespace] of OBFUSCATED) {
  neutralised(`[a](${target})`, `obfuscated link (${label})`);
  // A raw tab is where CommonMark itself ends a destination, so a reference
  // definition or an autolink holding one is not a link at all and is left
  // alone. The guard still has to keep the scheme out of the output.
  if (literalWhitespace) {
    noScheme(`[a]: ${target}`, `obfuscated reference (${label})`);
    noScheme(`<${target}>`, `obfuscated autolink (${label})`);
  } else {
    neutralised(`[a]: ${target}`, `obfuscated reference (${label})`);
    neutralised(`<${target}>`, `obfuscated autolink (${label})`);
  }
}

// --- 2. the label and the text around it survive ---------------------------
const kept = neutralised("[my note](javascript:alert(1))", "label kept");
eq(kept.startsWith("[my note](#"), true, "the label is kept and only the target changes");
neutralised("![figure 1](javascript:alert(1))", "image label kept");

// --- 3. images: the data:image exemption, and who may not use it -----------
eq(sanitizeMarkdownLinks("![i](data:image/png;base64,AAA)"), "![i](data:image/png;base64,AAA)", "an inline image keeps its data:image URI");
eq(sanitizeMarkdownLinks("![i](data:image/svg+xml;base64,AAA)"), "![i](data:image/svg+xml;base64,AAA)", "an SVG data URI is allowed in an image position");
neutralised("![i](data:text/html;base64,AAA)", "a data:text URI in an image position");
neutralised("[a](data:text/html;base64,AAA)", "a data:text URI in a link");
neutralised("[a](data:image/png;base64,AAA)", "a data:image URI in a LINK position is still a link, not an image");

// A link wrapping an image must not inherit the image's exemption.
const wrapped = neutralised("[![i](https://x.example/y.png)](javascript:alert(1))", "link wrapping an external image");
eq(wrapped.includes("https://x.example/y.png"), true, "the wrapped image keeps its own source");
const wrappedData = sanitizeMarkdownLinks("[![i](data:image/png;base64,AAA)](javascript:alert(1))");
if (/javascript:/i.test(wrappedData)) failures.push(`link wrapping a data:image: scheme survived -> ${JSON.stringify(wrappedData)}`);
eq(wrappedData.includes("data:image/png;base64,AAA"), true, "the wrapped data:image image survives");

// --- 4. ordinary targets are untouched -------------------------------------
const SAFE = [
  "[a](https://example.test/x?y=1&z=2)",
  "[a](http://example.test)",
  "[a](../relative/path.md)",
  "[a](./same.md#heading)",
  "[a](#anchor)",
  "[a](mailto:someone@example.test)",
  "[a](//protocol-relative.example/x)",
  "[a](https://example.test/x \"a title\")",
  "[a]: https://example.test/x",
  "[a]\n\n[a]:\n  https://example.test/x",
  "<https://example.test/x>",
  "<a href=\"https://example.test/x\">x</a>",
  "no links at all, just prose with a colon: and (parens)",
  "",
  "![i](https://example.test/y.png)",
  "| a | b |\n| - | - |\n| 1 | 2 |",
];
for (const input of SAFE) {
  eq(sanitizeMarkdownLinks(input), input, `safe input untouched: ${JSON.stringify(input)}`);
}


// --- 5. stripMarkdownDestinations: every destination goes, labels stay ---
const STRIP = [
  ["![alt](/img.png)", ""],
  ["[label](<https://evil.example>)", "label"],
  ["[label](&#104;ttps://evil.example)", "label"],
  ["[label](../rel.md)", "label"],
  ["[label][ref]\n\n[ref]: https://evil.example", "label\n\n"],
  ["see https://bare.example/x end", "see  end"],
  ["see https&#58;//bare.example/x end", "see  end"],
  ["<https://auto.example>", ""],
  ["[![alt](img.png)](https://wrap.example)", ""],
  ["a <b>bold</b> c", "a bold c"],
  ["no destinations, just prose (parens) and [brackets]", "no destinations, just prose (parens) and [brackets]"],
  ["`[click](https://evil.example)`", "`[click](https://evil.example)`"],
  ["[click]\n\n[click]: https://evil.example", "click\n\n"],
  ["see [1] and [the note]", "see [1] and [the note]"],
];
for (const [input, expected] of STRIP) {
  eq(stripMarkdownDestinations(input), expected, `strip: ${JSON.stringify(input)}`);
}
const refStripped = stripMarkdownDestinations("[a][x]\n\n[x]: https://evil.example\nnext");
if (refStripped.includes("evil.example") || !refStripped.includes("next")) {
  failures.push(`reference definition not stripped: ${JSON.stringify(refStripped)}`);
}

// An escaped backtick is literal text, not a code-span opener: the link
// after it is live markdown and must be judged, not preserved as code.
neutralised("\\` [x](javascript:alert(1)) `", "escaped backtick before link");
eq(stripMarkdownDestinations("\\` [x](https://evil.example) `"), "\\` x `",
  "strip: escaped backtick before link");
eq(stripMarkdownDestinations("\\``x` [a](https://evil.example)"), "\\``x` a",
  "strip: escaped first backtick of a run, real span after it");
// A real code span still preserves its contents verbatim.
eq(sanitizeMarkdownLinks("`[x](javascript:alert(1))`"), "`[x](javascript:alert(1))`",
  "code span preserved");
// A tag padded past any length cap is still a tag: its destination must
// not survive either pass (unquoted, so no bare-URL boundary saves us).
const pad = "a".repeat(9000);
const longAnchor = `<a href=javascript:alert(1) data-pad=${pad}>x</a>`;
if (sanitizeMarkdownLinks(longAnchor).includes("javascript:")) {
  failures.push("long anchor: scheme survived sanitize");
}
if (stripMarkdownDestinations(longAnchor).includes("javascript:")) {
  failures.push("long anchor: scheme survived strip");
}
const longImg = `<img src=https://evil.example/x.png data-pad=${pad}>`;
if (stripMarkdownDestinations(longImg).includes("evil.example")) {
  failures.push("long img: destination survived strip");
}

// Container definitions, block-crossing code spans, fence info strings
// and GFM autolink boundaries: each of these rendered as a live
// destination through remark-gfm while the stripper preserved it as
// code/prose (verified against the real pipeline).
for (const [input, label] of [
  ["> [click][x]\n>\n> [x]: https://evil.example/phish", "blockquote reference definition"],
  ["> ![x][r]\n>\n> [r]: https://evil.example/a.png", "blockquote reference image"],
  ["> [x]: https://evil.example/phish\n\n[click][x]", "definition in quote, use outside"],
  ["- [x]: https://evil.example/phish\n\n[click][x]", "list-item reference definition"],
  ["> - [x]: https://evil.example/phish\n\n[click][x]", "nested container definition"],
  ["> [click][x]\n>\n> [x]:\n> https://evil.example/phish", "container next-line destination"],
  ["```a`b\n[click](https://evil.example/phish)\n```", "backtick in fence info string"],
  ["`code\n\n[click](https://evil.example/phish)\n\nmore`", "code span across paragraphs"],
  ["`code\n# [click](https://evil.example/phish)\nmore`", "code span across heading"],
  ["`code\n- [click](https://evil.example/phish)\nmore`", "code span across list item"],
  ["a=https://evil.example/x", "bare URL after ="],
  ["*https://evil.example/x*", "bare URL after *"],
  ["x;www.evil.example", "bare www after ;"],
  ["\\https://evil.example/x", "bare URL after backslash-letter"],
  ["mail a@evil.example please", "bare email autolink"],
]) {
  const out = stripMarkdownDestinations(input);
  if (out.includes("evil.example")) failures.push(`strip ${label}: destination survived -> ${JSON.stringify(out)}`);
}
neutralised("> [x]: javascript:alert(1)\n\n[click][x]", "blockquote javascript definition");
neutralised("> [click][x]\n>\n> [x]:\n> javascript:alert(1)", "container next-line javascript definition");
neutralised("note[^1]\n\n[^1]: see [click](javascript:alert(1))", "link inside footnote definition");
neutralised("`code\n\n[click](javascript:alert(1))\n\nmore`", "javascript across paragraphs");
eq(stripMarkdownDestinations("see [1] and a@b"), "see [1] and a@b",
  "non-autolink brackets/email stay literal");
eq(stripMarkdownDestinations("`[click](https://example.test)`"),
  "`[click](https://example.test)`", "same-block code span still preserved");

// --- 6. linear time on adversarial shapes (was quadratic) -----------------
for (const [label, input] of [
  ["unclosed brackets", "[".repeat(200000)],
  ["unclosed images", "![".repeat(100000)],
  ["nested brackets", "[".repeat(100000) + "]".repeat(100000)],
  ["angle brackets", "<".repeat(200000)],
  ["many links", "[a](https://x.example) ".repeat(20000)],
]) {
  for (const [name, fn] of [["sanitize", sanitizeMarkdownLinks], ["strip", stripMarkdownDestinations]]) {
    const started = Date.now();
    fn(input);
    const elapsed = Date.now() - started;
    if (elapsed > 2000) failures.push(`${name} on ${label} took ${elapsed}ms (quadratic?)`);
  }
}

if (failures.length) {
  console.error(`test:markdown-sanitize - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:markdown-sanitize - ok");
