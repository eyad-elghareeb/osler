#!/usr/bin/env node
/**
 * Global search: `npm run test:search`.
 *
 * `src/lib/osler/search.ts` owns the ranking every search result is ordered by,
 * the group order the palette renders, the per-view narrowing, and the id
 * prefixes `localiseResultTitle` slices to find the catalog entry that supplies
 * a translated label. All of that is pure and all of it fails silently: a
 * broken prefix shows the raw English title in an Arabic UI, a broken filter
 * hides a whole kind from the palette. The module had no test.
 *
 * `loadSearchIndex` is not covered here - it reads articles, the content tree,
 * videos, config and the notes store, so exercising it needs those sources
 * stubbed; what is pinned below is everything the palette does with the index.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.search.cjs";
runNpx(
  ["esbuild", "src/lib/osler/search.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--alias:@=./src", "--log-level=error"],
);

const S = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

const row = (kind, id, title, haystack) => ({ kind, id, title, payload: {}, _haystack: haystack ?? title.toLowerCase() });
const ids = (rows) => rows.map((r) => r.id);

/* ── ranking ───────────────────────────────────────────────────────── */

const index = [
  row("article", "a1", "Cardio Basics", "cardio basics murmurs"),
  row("qbank", "p1", "Approach to Cardio", "approach to cardio ecg"),
  row("note", "n1", "Renal", "renal cardio"),
  row("video", "v1", "Renal Function Panel", "renal function panel gfr"),
];

eq(S.searchAll(index, ""), [], "an empty query returns nothing");
eq(S.searchAll(index, "   "), [], "a whitespace query returns nothing");
eq(S.searchAll(index, "zzz"), [], "a query that matches nothing returns nothing");
eq(ids(S.searchAll(index, "cardio")), ["a1", "p1", "n1"], "a title-prefix hit beats a title-contains hit beats a haystack-only hit");
eq(ids(S.searchAll(index, "CARDIO")), ["a1", "p1", "n1"], "matching is case-insensitive");
eq(ids(S.searchAll(index, "renal")), ["n1", "v1"], "at equal tier the shorter title ranks higher");
eq(ids(S.searchAll(index, "cardio renal")), ["n1"], "every token must appear somewhere (AND, not OR)");
eq(ids(S.searchAll(index, "cardio ecg")), ["p1"], "the AND runs across title and haystack");
eq(S.searchAll(index, "cardio")[0], index[0], "results are the index rows themselves, not copies");
eq(ids(S.searchAll(index, "  cardio   basics  ")), ["a1"], "extra whitespace does not change the query");

const multi = [
  row("article", "m1", "Cardio Basics", "cardio basics"),
  row("article", "m2", "Basics of Cardio", "basics of cardio"),
];
eq(ids(S.searchAll(multi, "cardio basics")), ["m1", "m2"], "a title that starts with the whole query wins");

/* ── word-prefix matching, not substring ───────────────────────────── */

// `mi` inside `vitamin` and `art` inside `heart` used to match every row
// that mentioned either word. A token now has to start a word.
const precision = [
  row("article", "vit", "Vitamin D", "vitamin heart renal"),
  row("article", "mi1", "MI management", "mi management stemi"),
  row("qbank", "inf", "Urinary tract infection", "urinary tract infection pregnancy"),
  row("article", "ar1", "الم الصدر", "الم الصدر حاد"),
  row("article", "ar2", "حالات طوارئ", "وصدر المريض يؤلمه"),
];
eq(ids(S.searchAll(precision, "mi")), ["mi1"], "mi matches the abbreviation, not vitamin");
eq(S.searchAll(precision, "art"), [], "art does not match inside heart");
eq(ids(S.searchAll(precision, "infections")), ["inf"], "a plural query finds the singular title");
eq(ids(S.searchAll(precision, "صدر")).sort(), ["ar1", "ar2"], "a bare Arabic token finds the article and clitic forms");
eq(ids(S.searchAll(precision, "الم الصدر"))[0], "ar1", "the exact Arabic title ranks first");

/* ── groups ────────────────────────────────────────────────────────── */

eq(S.SEARCH_GROUP_ORDER.length, new Set(S.SEARCH_GROUP_ORDER).size, "the group order lists each kind once");
for (const kind of S.SEARCH_GROUP_ORDER) {
  ok(typeof S.SEARCH_GROUP_LABEL_KEY[kind] === "string" && S.SEARCH_GROUP_LABEL_KEY[kind].length > 0, `${kind} has a group label key`);
}

const grouped = S.groupResults([row("note", "n1", "N"), row("nav", "v1", "V"), row("note", "n2", "N2")]);
eq(grouped.map((g) => g.kind), ["nav", "note"], "groups follow the fixed order, not the result order");
eq(ids(grouped[1].items), ["n1", "n2"], "order inside a group is preserved");
eq(grouped.every((g) => g.items.length > 0), true, "empty groups are dropped");
eq(S.groupResults([]), [], "no results means no groups");

/* ── per-view narrowing ────────────────────────────────────────────── */

const allKinds = S.SEARCH_GROUP_ORDER.map((kind) => row(kind, `${kind}-1`, kind));
eq(S.filterByView(allKinds, undefined).length, S.SEARCH_GROUP_ORDER.length, "no view shows everything");
eq(S.filterByView(allKinds, "not-a-view").length, S.SEARCH_GROUP_ORDER.length, "an unknown view shows everything");
eq(S.filterByView(allKinds, "qbank").map((r) => r.kind), ["question", "ticket", "nav", "qbank", "mycontent"], "the qbank view keeps question hits, navigation, qbank and My Content (input order preserved)");
eq(S.filterByView(allKinds, "library").map((r) => r.kind), ["ticket", "nav", "article", "pdf", "mycontent"], "the library view keeps navigation, articles, pdfs and My Content");
eq(S.filterByView(allKinds, "notes").map((r) => r.kind), ["ticket", "nav", "note"], "the notes view keeps navigation and notes");
eq(S.filterByView(allKinds, "profile").map((r) => r.kind), ["ticket", "nav", "plugin", "setting"], "the profile view keeps navigation and settings");
eq(S.filterByView(allKinds, "settings").map((r) => r.kind), ["ticket", "nav", "plugin", "setting"], "the settings view keeps navigation and settings");
// A ticket hit only exists because the student typed its number, so no view
// may narrow it away: "1042" from the dashboard must show Ticket 1042 beside
// Question 1042, not the question alone.
for (const view of ["dashboard", "plan", "learn", "library", "pdfs", "qbank", "notes", "flashcards", "osce", "videos", "profile", "settings"]) {
  ok(S.filterByView(allKinds, view).some((r) => r.kind === "ticket"), `the ${view} view keeps an exact ticket hit`);
}
for (const item of S.NAV_CATALOG) {
  const kept = S.filterByView(allKinds, item.view);
  ok(kept.some((r) => r.kind === "nav"), `the ${item.view} view can always jump to another view`);
}

/* ── localized titles ──────────────────────────────────────────────── */

const t = (key) => `T:${key}`;
const raw = row("nav", "nav:qbank", "raw title");
eq(S.localiseResultTitle(raw, t, "ar"), "T:nav.qbank", "a nav row is titled from its catalog label key");
eq(S.localiseResultTitle(row("setting", "setting:account", "raw"), t, "ar"), "T:settings.section.account", "a setting row is titled from its catalog label key");
eq(S.localiseResultTitle(row("nav", "nav:nowhere", "raw"), t, "ar"), "raw", "an unknown nav id falls back to the stored title");
eq(S.localiseResultTitle(row("setting", "setting:nowhere", "raw"), t, "ar"), "raw", "an unknown setting id falls back to the stored title");
eq(S.localiseResultTitle(row("article", "a1", "Cardio Basics"), t, "ar"), "Cardio Basics", "content titles are left alone");
eq(S.localiseResultTitle(row("note", "note:1", "My note"), t, "ar"), "My note", "note titles are left alone");

// The id-prefix contract: `localiseResultTitle` slices a fixed prefix length,
// so every catalog entry must resolve through the id shape the index builds.
for (const item of S.NAV_CATALOG) {
  eq(S.localiseResultTitle(row("nav", `nav:${item.view}`, "raw"), t, "en"), `T:${item.labelKey}`, `every navigation entry resolves (${item.view})`);
}
for (const item of S.SETTINGS_CATALOG) {
  eq(S.localiseResultTitle(row("setting", `setting:${item.section}`, "raw"), t, "en"), `T:${item.labelKey}`, `every settings entry resolves (${item.section})`);
}

/* ── catalogs ──────────────────────────────────────────────────────── */

eq(S.NAV_CATALOG.length, new Set(S.NAV_CATALOG.map((n) => n.view)).size, "navigation views are unique");
eq(S.SETTINGS_CATALOG.length, new Set(S.SETTINGS_CATALOG.map((s) => s.section)).size, "settings sections are unique");
for (const item of S.NAV_CATALOG) {
  ok(typeof item.keywords === "string" && item.keywords.trim().length > 0, `the ${item.view} nav entry has keywords`);
  ok(typeof item.labelKey === "string" && item.labelKey.length > 0, `the ${item.view} nav entry has a label key`);
}
for (const item of S.SETTINGS_CATALOG) {
  ok(typeof item.keywords === "string" && item.keywords.trim().length > 0, `the ${item.section} settings entry has keywords`);
  ok(typeof item.labelKey === "string" && item.labelKey.length > 0, `the ${item.section} settings entry has a label key`);
}

// A search for a section's own keyword must reach it: this is the whole point
// of the keyword lists, and a typo'd keyword is invisible in the UI.
for (const item of S.SETTINGS_CATALOG) {
  const word = item.keywords.split(/\s+/)[0];
  const hit = S.searchAll([row("setting", `setting:${item.section}`, item.section, `${item.section} ${item.keywords}`)], word);
  eq(hit.length, 1, `the ${item.section} settings entry is findable by its first keyword`);
}

/* ── result ────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\nsearch: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("search: all assertions passed");
