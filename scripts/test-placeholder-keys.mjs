#!/usr/bin/env node
/**
 * Search placeholder keys: `npm run test:placeholder-keys`.
 *
 * `src/lib/osler/search/placeholder-keys.ts` is the one constant the app shell
 * reads for each view's search input, kept separate so the shell does not pull
 * the whole search index into the first-load graph. A value that names no real
 * dictionary string is silent: the input renders the raw key (`search.
 * placeholder.qbank`) as its placeholder, in both languages, on the dashboard.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import { runNpx } from "./lib/npx.mjs";

fs.writeFileSync("out/.placeholder-entry.ts", `
export { VIEW_PLACEHOLDER_KEY } from "@/lib/osler/search/placeholder-keys";
export { en } from "@/lib/osler/i18n/en";
export { ar } from "@/lib/osler/i18n/ar";
`);
runNpx(
  ["esbuild", "out/.placeholder-entry.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.placeholder-keys.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { VIEW_PLACEHOLDER_KEY, en, ar } = requireBundle("../out/.placeholder-keys.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const views = Object.keys(VIEW_PLACEHOLDER_KEY);
const values = Object.values(VIEW_PLACEHOLDER_KEY);

// --- the map ---------------------------------------------------------------
for (const view of ["dashboard", "learn", "library", "qbank", "flashcards", "osce", "videos", "profile", "settings", "notes"]) {
  ok(views.includes(view), `the "${view}" view has a search placeholder`);
}
eq(new Set(values).size, values.length, "no two views share a placeholder key, so one view's copy cannot silently become another's");

// --- every value is a real string in both languages ------------------------
for (const [view, key] of Object.entries(VIEW_PLACEHOLDER_KEY)) {
  ok(typeof key === "string" && key.startsWith("search."), `the "${view}" placeholder is a search.* key`);
  ok(Object.prototype.hasOwnProperty.call(en, key), `the "${view}" placeholder "${key}" exists in the English dictionary`);
  ok(Object.prototype.hasOwnProperty.call(ar, key), `the "${view}" placeholder "${key}" exists in the Arabic dictionary`);
  ok(typeof en[key] === "string" && en[key].trim().length > 0, `the English text for "${key}" is not empty`);
  ok(typeof ar[key] === "string" && ar[key].trim().length > 0, `the Arabic text for "${key}" is not empty`);
  ok(en[key] !== key && ar[key] !== key, `neither language echoes the key back as its own text`);
}

// --- and no placeholder string is left unreferenced -----------------------
const referenced = new Set(values);
const placeholderKeysInEn = Object.keys(en).filter((key) => key.startsWith("search.placeholder.") || key === "search.globalPlaceholder");
for (const key of placeholderKeysInEn) {
  ok(referenced.has(key), `the dictionary's "${key}" is used by a view, rather than left behind`);
}
eq(placeholderKeysInEn.length, referenced.size, "and the map references no placeholder key the dictionary does not define");

if (failures.length) {
  console.error(`test:placeholder-keys - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:placeholder-keys - ok");
