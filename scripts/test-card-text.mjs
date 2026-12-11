#!/usr/bin/env node
/**
 * Card copy layout: `npm run test:card-text`.
 *
 * `src/lib/osler/cards/text.ts` decides the direction a shared card is laid out
 * in and how its headline wraps and shrinks. Both are silent when wrong: an
 * Arabic headline laid out left-to-right, or a headline shrunk to the floor,
 * reaches the exported PNG without an error.
 *
 * `looksArabic` used to be a second, hand-copied version of the regex in
 * `text-script.ts` (`hasArabic`), and the copy was missing the Arabic
 * Extended-A block, so the two disagreed on exactly the characters one of them
 * forgot. These assertions keep them identical instead of re-listing blocks.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/cards/text.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.card-text.cjs", "--log-level=error"],
);
runNpx(
  ["esbuild", "src/lib/osler/text-script.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.text-script.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const cards = requireBundle("../out/.card-text.cjs");
const { hasArabic } = requireBundle("../out/.text-script.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- direction detection ---------------------------------------------------
const CORPUS = [
  "",
  "Acute MI in a 62-year-old",
  "احتشاء عضلة القلب",
  "مرحبا abc",
  "\u08B0\u08B1",            // Arabic Extended-A letters
  "\uFDFA",                  // Arabic ligature (presentation form)
  "\uFE8D\uFEE0",            // Arabic presentation forms
  "שלום",                    // Hebrew: not Arabic
  "1234567890",
  "\u0661\u0662\u0663",      // Arabic-Indic digits
];
for (const text of CORPUS) {
  eq(cards.looksArabic(text), hasArabic(text), `looksArabic agrees with hasArabic for ${JSON.stringify(text)}`);
}
eq(cards.looksArabic("احتشاء"), true, "an Arabic headline is Arabic");
eq(cards.looksArabic("Acute MI"), false, "a Latin headline is not Arabic");
eq(cards.looksArabic("\u08B0"), true, "an Arabic Extended-A letter counts as Arabic");

const spec = (directionMode, title, accent = "", support) => ({
  directionMode,
  headline: { title, accent, support },
});
eq(cards.effectiveDirection(spec("auto", "احتشاء عضلة القلب")), "rtl", "auto reads an Arabic headline as rtl");
eq(cards.effectiveDirection(spec("auto", "Acute MI")), "ltr", "auto reads a Latin headline as ltr");
eq(cards.effectiveDirection(spec("auto", "Acute MI", "احتشاء")), "rtl", "auto looks at the accent too");
eq(cards.effectiveDirection(spec("auto", "Acute MI", "", "احتشاء")), "rtl", "auto looks at the support line too");
eq(cards.effectiveDirection(spec("ltr", "احتشاء")), "ltr", "an explicit ltr wins over the copy");
eq(cards.effectiveDirection(spec("rtl", "Acute MI")), "rtl", "an explicit rtl wins over the copy");

// --- wrapping and fitting -------------------------------------------------
// A fake canvas whose width scales with the font size set by setFont(), the way
// a real canvas does: half the point size per character.
const ctx = {
  font: "",
  measureText(text) {
    const m = /(\d+(?:\.\d+)?)px/.exec(this.font);
    const size = m ? Number(m[1]) : 10;
    return { width: text.length * size * 0.5 };
  },
};
cards.setFont(ctx, { weight: 700, size: 40, lineHeight: 1.2 }, "TestFace");
eq(cards.wrapText(ctx, "", 100), [], "no words, no lines");
eq(cards.wrapText(ctx, "  one   two  ", 1000), ["one two"], "runs of whitespace collapse");
eq(cards.wrapText(ctx, "one two three", 60), ["one", "two", "three"], "wraps at the width");
eq(cards.wrapText(ctx, "one two three", 1000), ["one two three"], "keeps a short line whole");

const fit = (text, opts) => cards.fitText(ctx, text, { maxWidth: 100, maxLines: 2, size: 40, minSize: 10, lineHeight: 1.2, weight: 700, ...opts });
const short = fit("short", {});
eq(short.overflow, false, "a short headline fits");
eq(short.lines, ["short"], "a short headline is one line");
eq(short.size, 40, "a short headline keeps the requested size");
const twoLines = fit("one two three four five six", {});
eq(twoLines.overflow, false, "two wrapped lines are within the budget");
eq(twoLines.lines.length <= 2, true, "it never returns more lines than the budget");
const single = fit("one two three four", { preferSingleLine: true });
eq(single.lines.length, 1, "preferSingleLine keeps one line when it can shrink to fit");
eq(single.size < 40, true, "preferSingleLine shrinks the type to get there");
const floor = fit("one two three four five six seven eight nine ten eleven", { maxLines: 1 });
eq(floor.size, 10, "it stops at minSize rather than shrinking forever");
eq(floor.overflow, true, "a headline that still needs more lines reports overflow");

if (failures.length) {
  console.error(`test:card-text - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:card-text - ok");
