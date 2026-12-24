#!/usr/bin/env node
/**
 * The translation runtime: `npm run test:i18n-translate`.
 *
 * Every string in the app goes through `translate()`, and three of its rules are
 * user-visible in a way a type check cannot catch:
 *
 *  - the English fallback: a key missing from a dictionary prints English rather
 *    than nothing, and an unknown key prints the key itself (so a missing string
 *    is visible, not silent);
 *  - bidi isolation: in Arabic, a substituted Latin value or number is wrapped in
 *    FSI/PDI so it cannot reorder the sentence around it - and the PDF path turns
 *    that off, because the embedded font has no glyph for those characters;
 *  - replacement safety: user data containing `$&`, "$`" or backticks must be
 *    inserted literally, not treated as a replacement pattern.
 *
 * The Arabic dictionary is loaded on demand (`ensureUiLang`), so the first
 * assertions also pin the fallback to English before the load, which is what a
 * cold Arabic session reads for one tick.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.i18n-translate.cjs";
runNpx(
  ["esbuild", "src/lib/osler/i18n/index.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
);

const I = createRequire(import.meta.url)(`../${OUT}`);
const { translate, translateList, ensureUiLang, isRtl, dirFor, dateLocale } = I;

const FSI = "\u2068";
const PDI = "\u2069";

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* -- English, and the fallback before a dictionary loads ------------- */
const enLabel = translate("en", "library.display");
ok(enLabel.length > 0 && !/[\u0600-\u06FF]/.test(enLabel), "English returns English text");

// Before `ensureUiLang("ar")` the Arabic table is empty, so a cold session
// reads English for one tick instead of a blank label or a raw key.
eq(translate("ar", "library.display"), enLabel, "Arabic falls back to English before its dictionary loads");

/* -- Placeholders --------------------------------------------------- */
eq(translate("en", "learn.count.flashcards", { n: 3 }), "3 cards", "a number is substituted");
eq(translate("en", "learn.count.flashcards", { n: "many" }), "many cards", "a string is substituted");
eq(translate("en", "learn.count.flashcards", { n: 3, unused: "x" }), "3 cards", "an extra parameter is ignored");
eq(translate("en", "learn.count.flashcards", {}), "{n} cards", "a missing parameter leaves the placeholder visible");
eq(translate("en", "nope.not.a.key"), "nope.not.a.key", "an unknown key returns the key itself");
// The placeholder pattern is cached and shared across calls: repeated
// substitution of the same parameter must never skip a match.
for (let i = 0; i < 5; i++) {
  eq(translate("en", "learn.count.flashcards", { n: i }), `${i} cards`, `repeated substitution ${i} still matches`);
}

/* -- Replacement-pattern safety ------------------------------------- */
eq(translate("en", "learn.count.flashcards", { n: "$&" }), "$& cards", "a $& in user data is inserted literally");
eq(translate("en", "learn.count.flashcards", { n: "$`" }), "$` cards", "a $` in user data is inserted literally");
eq(translate("en", "learn.count.flashcards", { n: "`x`" }), "`x` cards", "backticks in user data are inserted literally");

/* -- Bidi isolation ------------------------------------------------- */
eq(translate("en", "learn.count.flashcards", { n: 3 }, { isolate: true }), "3 cards", "English never isolates");

/* -- The Arabic dictionary, once loaded ----------------------------- */
await ensureUiLang("ar");
const arLabel = translate("ar", "library.display");
ok(/[\u0600-\u06FF]/.test(arLabel), "Arabic returns Arabic text after the dictionary loads");
ok(arLabel !== enLabel, "the Arabic label is not the English one");
eq(translate("en", "library.display"), enLabel, "loading Arabic does not change the English table");

const arIsolated = translate("ar", "learn.count.flashcards", { n: 3 }, { isolate: true });
ok(arIsolated.includes(`${FSI}3${PDI}`), "Arabic wraps a substituted number in bidi isolates");
ok(/[\u0600-\u06FF]/.test(arIsolated), "the Arabic string itself is Arabic");
eq(
  translate("ar", "learn.count.flashcards", { n: 3 }),
  arIsolated.split(FSI).join("").split(PDI).join(""),
  "the PDF path (no isolate) differs only by the isolate characters",
);
eq(translate("ar", "learn.count.flashcards", { n: "  " }, { isolate: true }), "   بطاقة", "a blank value is not isolated");

/* -- Arabic percent sign -------------------------------------------- */
// The sign goes before its number (٪50) and travels inside the isolate
// with the digits; outside it, the bidi algorithm would park it on the
// far side of the number.
const arPercent = translate("ar", "qbank.session.accuracy", { pct: 50 }, { isolate: true });
ok(arPercent.includes(`${FSI}٪50${PDI}`), "Arabic percent sign is isolated together with its number");
eq(
  translate("ar", "qbank.session.accuracy", { pct: 50 }),
  arPercent.split(FSI).join("").split(PDI).join(""),
  "the PDF path prints the same ٪50 without isolates",
);
eq(translate("en", "qbank.session.accuracy", { pct: 50 }), "Accuracy: 50%", "English keeps 50%");

/* -- Lists ---------------------------------------------------------- */
const tips = translateList("en", "settings.shortcuts.tips");
ok(Array.isArray(tips) && tips.length > 0, "a list key returns its entries");
eq(translateList("en", "library.display"), [], "a scalar key returns an empty list");
eq(translateList("en", "nope.not.a.key"), [], "an unknown key returns an empty list");
eq(translateList("ar", "settings.shortcuts.tips").length, tips.length, "the Arabic list has the same number of entries");

/* -- Direction and date locale -------------------------------------- */
eq([isRtl("ar"), isRtl("en")], [true, false], "only Arabic is right-to-left");
eq([dirFor("ar"), dirFor("en")], ["rtl", "ltr"], "direction matches the language");
eq([dateLocale("ar"), dateLocale("en")], ["ar-EG-u-nu-latn", "en"], "dates use the Arabic locale with Latin digits");

if (failures.length) {
  console.error(`test:i18n-translate FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:i18n-translate ok: fallback, placeholders, replacement safety, bidi isolation, lists, direction");
