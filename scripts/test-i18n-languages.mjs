#!/usr/bin/env node
/**
 * UI language metadata: `npm run test:i18n-languages`.
 *
 * `i18n/languages.ts` is the single source the language selector, the content
 * filter and `UiLang` itself derive from. A wrong entry is silent: a `code`
 * that does not match its key registers a language the selector cannot load, a
 * wrong `dir` lays the whole app out on the wrong side, and a missing or
 * repeated option letter gives two exam choices the same label.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/i18n/languages.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.i18n-languages.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const {
  LANGUAGES, UI_LANGS, DEFAULT_UI_LANG, UI_LANG_STORAGE_KEY,
  CONTENT_LANG_STORAGE_KEY, DEFAULT_CONTENT_LANG_FILTER,
} = requireBundle("../out/.i18n-languages.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const codes = Object.keys(LANGUAGES);

// --- every entry is self-consistent ---------------------------------------
for (const key of codes) {
  const meta = LANGUAGES[key];
  eq(meta.code, key, `${key}: the entry's code matches its key`);
  ok(meta.name && meta.name.trim() === meta.name, `${key}: has a trimmed English name`);
  ok(meta.nativeName && meta.nativeName.trim() === meta.nativeName, `${key}: has a trimmed native name`);
  ok(meta.dir === "ltr" || meta.dir === "rtl", `${key}: dir is ltr or rtl`);
  ok(meta.bcp47.startsWith(key), `${key}: the BCP-47 tag starts with the code`);
  ok(Array.isArray(meta.optionLetters) && meta.optionLetters.length > 0, `${key}: has option letters`);
  eq(new Set(meta.optionLetters).size, meta.optionLetters.length, `${key}: no repeated option letter`);
  for (const letter of meta.optionLetters) {
    ok(typeof letter === "string" && letter.length > 0, `${key}: every option letter is a non-empty string`);
  }
}

// --- the two languages the app ships ---------------------------------------
eq(LANGUAGES.en.dir, "ltr", "English reads left to right");
eq(LANGUAGES.ar.dir, "rtl", "Arabic reads right to left");
eq(LANGUAGES.en.nativeName, "English", "English names itself in English");
ok(/[\u0600-\u06FF]/.test(LANGUAGES.ar.nativeName), "Arabic names itself in Arabic script");
eq(LANGUAGES.ar.bcp47, "ar", "the Arabic tag is plain ar");

// English options are the full Latin alphabet, in order: A must be option 0.
eq(LANGUAGES.en.optionLetters.join(""), "ABCDEFGHIJKLMNOPQRSTUVWXYZ", "English options are A to Z in order");

// Arabic options follow the Abjad order and cover all 28 letters, so an EMQ
// set with many options never runs out inside the Arabic UI.
eq(LANGUAGES.ar.optionLetters.length, 28, "Arabic has all 28 letters");
eq(LANGUAGES.ar.optionLetters[0], "أ", "Arabic starts at alef");
eq(LANGUAGES.ar.optionLetters[27], "غ", "and ends at ghain");

// --- the derived exports ---------------------------------------------------
eq(UI_LANGS, codes, "UI_LANGS lists every language, in declaration order");
ok(UI_LANGS.includes(DEFAULT_UI_LANG), "the default language is a real language");
eq(DEFAULT_UI_LANG, "en", "the app defaults to English");

// The two storage keys sit in the same localStorage namespace and must not
// collide, or saving the UI language would rewrite the content filter.
ok(UI_LANG_STORAGE_KEY.length > 0, "the UI language storage key is set");
ok(CONTENT_LANG_STORAGE_KEY.length > 0, "the content filter storage key is set");
ok(UI_LANG_STORAGE_KEY !== CONTENT_LANG_STORAGE_KEY, "the two storage keys differ");
eq(DEFAULT_CONTENT_LANG_FILTER, "all", "the content filter starts at all");

if (failures.length) {
  console.error(`test:i18n-languages - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:i18n-languages - ok");
