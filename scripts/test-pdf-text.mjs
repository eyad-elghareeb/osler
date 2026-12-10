#!/usr/bin/env node
/**
 * PDF text + layout primitives: `npm run test:pdf-text`.
 *
 * Every string and every measurement in a printed exam passes through these two
 * modules, and none of it was covered: `normalizeText` is what keeps smart
 * punctuation, emoji and Arabic punctuation from printing as boxes, `trunc` /
 * `truncWords` hold the single-line width contract for badges and headers, and
 * `computeLayout` decides the page grid every generator draws on. A regression
 * here is a wrong-looking PDF, not a crash, so the rules are pinned here.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT_DIR = "out/.pdf-text";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/pdf/text.ts", "src/lib/osler/pdf/layout.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outdir=${OUT_DIR}`, "--log-level=error"],
  { stdio: "inherit" },
);

const require_ = createRequire(import.meta.url);
const T = require_(`../${OUT_DIR}/text.js`);
const L = require_(`../${OUT_DIR}/layout.js`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* -- trunc: the single-line width contract -------------------------- */
eq(T.trunc("abcdefghij", 10), "abcdefghij", "a string exactly at the budget is untouched");
eq(T.trunc("abcdefghijk", 10), "abcdefghi…", "a longer string is cut and given an ellipsis");
eq(T.trunc("abcdefghijk", 10).length, 10, "the result never exceeds the budget");
eq(T.trunc("abc", 1), "…", "a one-character budget is the ellipsis alone");
eq(T.trunc("abc", 0), "", "a zero budget prints nothing");
eq(T.trunc("abc", -3), "", "a negative budget prints nothing");

/* -- truncWords: never split a word -------------------------------- */
eq(T.truncWords("abc", 3), "abc", "a string at the budget is untouched");
eq(T.truncWords("the quick brown fox", 12), "the quick…", "a cut lands on the last space inside the budget");
ok(T.truncWords("the quick brown fox", 12).length <= 12, "a word-boundary cut stays inside the budget");
eq(T.truncWords("supercalifragilistic", 8), "superca…", "an over-long single token falls back to a hard cut");
eq(T.truncWords("supercalifragilistic", 8).length, 8, "the hard cut also stays inside the budget");
eq(T.truncWords("a bc", 0), "", "a zero budget prints nothing");

/* -- ordinalSuffix: 11-13 are the classic off-by-one ---------------- */
eq([1, 2, 3, 4].map(T.ordinalSuffix), ["st", "nd", "rd", "th"], "the first four ordinals");
eq([11, 12, 13].map(T.ordinalSuffix), ["th", "th", "th"], "the teens are all -th");
eq([21, 22, 23].map(T.ordinalSuffix), ["st", "nd", "rd"], "ordinals repeat after twenty");
eq([101, 111, 112, 113].map(T.ordinalSuffix), ["st", "th", "th", "th"], "hundreds follow the same rule");

/* -- clamp --------------------------------------------------------- */
eq([T.clamp(5, 1, 10), T.clamp(-5, 1, 10), T.clamp(50, 1, 10)], [5, 1, 10], "clamp keeps, raises and lowers");

/* -- stripMd / stripHtml ------------------------------------------- */
eq(T.stripMd("**bold** and *it* and [link](u)"), "bold and it and link", "markdown emphasis and links are stripped");
eq(T.stripMd("![alt](img.png)"), "alt", "an image keeps its alt text");
eq(T.stripMd("`code` and ~~gone~~"), "code and gone", "inline code and strikethrough are stripped");
eq(T.stripMd("a\n\nb"), "a b", "a paragraph break becomes one space");
eq(T.stripHtml("<p>a</p><p>b</p>"), "a\n\nb", "paragraph tags keep their break");
eq(T.stripHtml("a<br>b"), "a\nb", "a line break survives");
eq(T.stripHtml("<b>x</b> &amp; &lt;y&gt;"), "x & <y>", "entities are decoded and tags dropped");
eq(T.stripHtml(""), "", "empty input stays empty");

/* -- normalizeText: what the core fonts cannot render --------------- */
eq(T.normalizeText("‘a’ “b”"), "'a' \"b\"", "smart quotes become straight quotes");
eq(T.normalizeText("a – b — c"), "a - b - c", "en and em dashes become hyphens");
eq(T.normalizeText("wait…"), "wait...", "an ellipsis character becomes three dots");
eq(T.normalizeText("• item"), "* item", "a bullet becomes an asterisk");
eq(T.normalizeText("→ ←"), "-> <-", "arrows become ASCII");
eq(T.normalizeText("ok ✅ done 🎉"), "ok done", "emoji are dropped");
ok(!/ {2,}/.test(T.normalizeText("ok ✅ done")), "dropping an emoji does not leave a double space");
eq(T.normalizeText("a\u00A0b"), "a b", "a non-breaking space becomes a space");
eq(T.normalizeText("  padded  "), "padded", "surrounding whitespace is trimmed");
eq(T.normalizeText(""), "", "empty input stays empty");

// Arabic punctuation gets a ZWNJ so jsPDF's shaping does not join it to the
// letter before it.
const arPunct = T.normalizeText("سؤال؟");
ok(arPunct.includes("\u200C"), "Arabic punctuation is separated from the preceding letter");
ok(arPunct.startsWith("سؤال"), "the Arabic letters themselves are untouched");

/* -- tlabel: letter-spacing must never touch Arabic ---------------- */
eq(T.tracked("ABC"), "A B C", "tracking inserts a space between letters");
eq(T.tlabel("AB"), "A B", "a Latin label is tracked");
eq(T.tlabel("سلام"), "سلام", "an Arabic label is NOT tracked (tracking breaks joining)");

/* -- layout: the spacing grid -------------------------------------- */
eq(L.sp(1), 1.4, "one grid step at density 1");
eq(L.sp(1, 0.5), 0.7, "density halves a step");
eq(L.sp(2, 1), 2.8, "two steps double");
ok(Math.abs(L.lh(12) - 12 * 1.45 * 0.3528) < 1e-9, "line height scales the font size by the factor");
ok(Math.abs(L.lh(12, 2) - 12 * 2 * 0.3528) < 1e-9, "line height honours an explicit factor");

/* -- layout: the page grid ----------------------------------------- */
{
  const a4 = L.computeLayout({ pageSize: "a4", orientation: "portrait" }, "standard");
  eq([a4.pw, a4.ph], [210, 297], "A4 portrait dimensions");
  eq(a4.density, 0.95, "the standard style keeps 95% spacing");
  eq(a4.fontSizeMultiplier, 1, "no font-size option means a 1.0 multiplier");
  eq(a4.fontType, "serif", "the default typeface is serif");
  ok(a4.fw < a4.pw && a4.fw > 0, "the content width fits inside the page");
  ok(a4.cw < a4.fw, "a two-column column is narrower than the full width");
  ok(Math.abs(a4.fw - (a4.pw - 2 * a4.ms)) < 1e-9, "the content width is the page minus both margins");
}
{
  const land = L.computeLayout({ pageSize: "a4", orientation: "landscape" }, "compact", "large", "sans");
  eq([land.pw, land.ph], [297, 210], "landscape swaps the dimensions");
  eq(land.density, 0.72, "the compact style tightens spacing");
  eq(land.fontSizeMultiplier, 1.15, "the large option scales the type");
  eq(land.fontType, "sans", "the typeface option is honoured");
  ok(land.typeScale <= 1.18, "the type scale stays inside its clamp");
}
{
  const a4ms = L.computeLayout({ pageSize: "a4", orientation: "portrait" }, "standard").ms;
  const a5 = L.computeLayout({ pageSize: "a5", orientation: "portrait" }, "standard");
  eq([a5.pw, a5.ph], [148, 210], "A5 dimensions");
  ok(a5.typeScale >= 0.82, "a small page stays inside the lower type-scale clamp");
  ok(a5.ms < a4ms, "a smaller page gets smaller margins");
}
{
  const unknown = L.computeLayout({ pageSize: "bogus", orientation: "portrait" }, "nope");
  eq([unknown.pw, unknown.ph], [210, 297], "an unknown page size falls back to A4");
  eq(unknown.density, 1, "an unknown style mode falls back to full spacing");
}

if (failures.length) {
  console.error(`test:pdf-text FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:pdf-text ok: truncation, markdown/HTML stripping, normalization, labels, spacing grid, page grid");
