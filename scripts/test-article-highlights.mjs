#!/usr/bin/env node
/**
 * Article highlight primitives: `npm run test:article-highlights`.
 *
 * `src/lib/osler/article-highlights.ts` paints a saved highlight back onto an
 * article. The DOM half needs a browser, but the two decisions underneath it
 * are pure and both fail quietly:
 *
 *  - `findNearestOccurrence` chooses WHICH copy of the quoted text to paint.
 *    A stored range is only used when it still slices to the quoted text, so
 *    after an article edit the highlight is re-found by its text — and a word
 *    like "The" appears at the start of every sentence. Falling back to the
 *    first occurrence puts the highlight on a sentence the user never marked,
 *    with nothing to see in the console.
 *  - `escapeHtml` is what turns plain article text into the HTML the painter
 *    walks. A missed character breaks the markup around the highlight.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/article-highlights.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.article-highlights.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { findNearestOccurrence, escapeHtml, ARTICLE_HIGHLIGHT_COLORS, HL_CLASS } = requireBundle("../out/.article-highlights.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- which occurrence ------------------------------------------------------
const prose = "The cat sat. The dog ran. The end.";
eq(findNearestOccurrence(prose, "The", null), 0, "without a hint the first occurrence wins");
eq(findNearestOccurrence(prose, "The", 0), 0, "a hint on the first occurrence keeps it");
eq(findNearestOccurrence(prose, "The", 13), 13, "an exact hit at the hint is used as given");
eq(findNearestOccurrence(prose, "The", 14), 13, "a hint one character past the word still lands on it");
eq(findNearestOccurrence(prose, "The", 30), 26, "the nearest occurrence wins, not the first");
eq(findNearestOccurrence(prose, "The", -1), 0, "a negative hint falls back to the first occurrence");
eq(findNearestOccurrence(prose, "The", Number.NaN), 0, "a NaN hint falls back to the first occurrence");

// A tie goes to the earlier copy, deterministically.
eq(findNearestOccurrence("abcdabcd", "abcd", 2), 0, "an equidistant hint picks the earlier occurrence");
eq(findNearestOccurrence("abcdabcd", "abcd", 6), 4, "a hint past the midpoint picks the later occurrence");

// Overlapping matches are still candidates.
eq(findNearestOccurrence("aaa", "aa", 1), 1, "overlapping occurrences are considered");
eq(findNearestOccurrence("aaa", "aa", 2), 1, "an overlapping occurrence can be the nearest");

// Hints outside the text, and needles that are not there at all.
eq(findNearestOccurrence(prose, "The", 999), 26, "a hint past the end lands on the last occurrence");
eq(findNearestOccurrence(prose, "missing", 5), -1, "text that is not there has no occurrence");
eq(findNearestOccurrence(prose, "", 5), -1, "an empty needle has no occurrence");
eq(findNearestOccurrence("", "The", 0), -1, "an empty haystack has no occurrence");
eq(findNearestOccurrence("short", "much longer needle", 0), -1, "a needle longer than the text has no occurrence");

// Case is the caller's problem: the reader retries with a lowercased pair.
eq(findNearestOccurrence(prose, "the", 13), -1, "the search is case sensitive");
eq(findNearestOccurrence(prose.toLowerCase(), "the", 13), 13, "the lowercased retry finds it");

// The lowercased retry keeps the offsets usable on the original text.
const mixed = "Acute MI. The ECG shows ST elevation. THE patient.";
const lower = mixed.toLowerCase();
const idx = findNearestOccurrence(lower, "the", 30);
eq(lower.slice(idx, idx + 3), "the", "the lowercased retry returns an offset into the same text");
eq(mixed.slice(idx, idx + 3).toLowerCase(), "the", "that offset addresses the original text");

// --- escaping --------------------------------------------------------------
eq(escapeHtml("plain"), "plain", "plain text is unchanged");
eq(escapeHtml("a & b"), "a &amp; b", "ampersands are escaped");
eq(escapeHtml("<b>bold</b>"), "&lt;b&gt;bold&lt;/b&gt;", "angle brackets are escaped");
eq(escapeHtml('say "hi"'), "say &quot;hi&quot;", "double quotes are escaped");
eq(escapeHtml("it's"), "it&#039;s", "single quotes are escaped");
eq(escapeHtml("&<>\"'"), "&amp;&lt;&gt;&quot;&#039;", "every escaped character in one pass, ampersand first");
eq(escapeHtml("5 < 10 and 10 > 5"), "5 &lt; 10 and 10 &gt; 5", "clinical comparisons survive as text");
eq(escapeHtml(""), "", "empty text stays empty");
eq(escapeHtml("&#039;"), "&amp;#039;", "already-escaped input is escaped again, so callers pass raw text");

// --- constants -------------------------------------------------------------
eq(new Set(ARTICLE_HIGHLIGHT_COLORS).size, ARTICLE_HIGHLIGHT_COLORS.length, "the fallback colour list has no duplicates");
eq(ARTICLE_HIGHLIGHT_COLORS.every((c) => /^#[0-9a-f]{6}$/i.test(c)), true, "every fallback colour is a full hex value");
eq(HL_CLASS, "osler-hl", "the highlight class is the one the stylesheet targets");

if (failures.length) {
  console.error(`test:article-highlights - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:article-highlights - ok");
