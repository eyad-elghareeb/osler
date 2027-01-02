#!/usr/bin/env node
/**
 * Search: folding parity, ranking, and the failure path. `npm run test:search-index`.
 *
 * Three things live here that nothing else can check.
 *
 * 1. **The two copies of the folder agree.** The app and the Worker are separate
 *    TypeScript projects with no shared build, so `search-normalise.ts` exists
 *    twice — `src/lib/osler/` and `cloudflare/worker/src/`. They are compared
 *    output-for-output over a corpus. Drift here is silent and one-sided: a
 *    change to the Worker copy alone would make the app's own index miss what
 *    the server finds, and nobody would see it until a student searched for an
 *    Arabic word with a hamza.
 * 2. **The folds still fold.** Pinned cases, so a well-meaning refactor cannot
 *    quietly drop taa marbuta or start stripping single letters.
 * 3. **A failed search cannot read as "no results".** That is a source-level
 *    property of the panel and the Worker route (branch order, the 503 code,
 *    the guard in front of the no-results text), and the exact bug this work
 *    replaced. It is checked here rather than trusted to review.
 */
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readWorkerSources } from "./worker-sources.mjs";

const APP_OUT = "out/.search-normalise-app.cjs";
const WORKER_OUT = "out/.search-normalise-worker.cjs";
const SEARCH_OUT = "out/.search-index-cjs.cjs";
const REMOTE_OUT = "out/.search-remote.cjs";

runNpx([
  "esbuild",
  "src/lib/osler/search-normalise.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${APP_OUT}`,
  "--alias:@=./src",
  "--log-level=error",
]);
runNpx([
  "esbuild",
  "cloudflare/worker/src/search-normalise.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${WORKER_OUT}`,
  "--log-level=error",
]);
// search.ts pulls the article loader, the content tree, videos and the notes
// store. esbuild resolves them for node the same way test-search.mjs does; only
// the pure ranking is exercised below.
runNpx([
  "esbuild",
  "src/lib/osler/search.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${SEARCH_OUT}`,
  "--alias:@=./src",
  "--log-level=error",
]);

runNpx([
  "esbuild",
  "src/lib/osler/search-remote.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${REMOTE_OUT}`,
  "--alias:@=./src",
  "--log-level=error",
]);

const require = createRequire(import.meta.url);
const app = require(`../${APP_OUT}`);
const worker = require(`../${WORKER_OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* ── 1. the two copies agree ────────────────────────────────────────── */

const CORPUS = [
  "ألم في الصدر",
  "الم في الصدر",
  "كِتَابٌ",
  "كتاب",
  "كلية",
  "كليه",
  "مستشفى",
  "مستشفي",
  "والسكر",
  "السكر",
  "الدم",
  "الم",
  "باب",
  "سماء",
  "شيء",
  "مـحـمـد",
  "Guillain-Barré",
  "HYPERKALEMIA",
  "a_b",
  "ST-segment",
  "١٢٣",
  "۱۲۳",
  "Ⅳ",
  "ﻻ",
  "STEMI ألم",
  "  leading and trailing  ",
  "",
  "؟،",
  "don’t",
  "٥٨ عامًا",
];

for (const text of CORPUS) {
  eq(app.foldText(text), worker.foldText(text), `the app and the Worker fold ${JSON.stringify(text)} identically`);
  eq(app.indexText(text), worker.indexText(text), `the app and the Worker index ${JSON.stringify(text)} identically`);
  const appAligned = app.foldAligned(text);
  const workerAligned = worker.foldAligned(text);
  eq(
    { folded: appAligned.folded, map: appAligned.map },
    { folded: workerAligned.folded, map: workerAligned.map },
    `the app and the Worker map ${JSON.stringify(text)} identically`,
  );
}

// The query builder is the other half: if one side parsed differently, a
// client-side hint and a server answer would disagree about what was asked.
for (const text of ["ألم صدر", "mi", "hyperkalemia", "الدم والسكر", "infections kidneys", "a\" OR * NEAR(b)"]) {
  eq(app.parseQuery(text), worker.parseQuery(text), `the app and the Worker parse ${JSON.stringify(text)} identically`);
}

// A guard on the guard: the two files must also agree at the source level
// below their headers, so a comment-only edit cannot hide a code difference.
const stripHeader = (source) => source.slice(source.indexOf("/** Arabic harakat"));
eq(
  stripHeader(readFileSync("src/lib/osler/search-normalise.ts", "utf8")),
  stripHeader(readFileSync("cloudflare/worker/src/search-normalise.ts", "utf8")),
  "the two search-normalise.ts files are the same code, not merely the same behaviour today",
);

/* ── 2. the folds still fold ───────────────────────────────────────── */

eq(app.foldText("ألم"), "الم", "alef with hamza folds to a bare alef");
eq(app.foldText("إبرة"), "ابره", "alef with hamza below folds, and taa marbuta folds to haa");
eq(app.foldText("آلة"), "اله", "alef with madda folds");
eq(app.foldText("كلية"), "كليه", "taa marbuta folds to haa");
eq(app.foldText("مستشفى"), "مستشفي", "alef maqsura folds to yaa");
eq(app.foldText("مؤمن"), "مومن", "hamza on waw folds to waw");
eq(app.foldText("شيء"), "شي", "a bare hamza is dropped");
eq(app.foldText("كِتَابٌ"), "كتاب", "harakat are removed without splitting the word");
eq(app.foldText("مـحـمـد"), "محمد", "tatweel is removed without splitting the word");
eq(app.foldText("١٢٣"), "123", "Arabic-Indic digits fold to ASCII");
eq(app.foldText("Guillain-Barré"), "guillain barre", "Latin diacritics are stripped");
eq(app.foldText(app.foldText("كِتَابٌ أَلَمٌ")), app.foldText("كِتَابٌ أَلَمٌ"), "folding is idempotent");

eq(app.tokenVariants("الصدر"), ["الصدر", "صدر"], "the article form keeps both spellings");
eq(app.tokenVariants("والسكر"), ["والسكر", "سكر", "السكر"], "a conjunction before the article yields every form");
eq(app.tokenVariants("الم"), ["الم"], "a one-letter remainder is never emitted");
eq(app.tokenVariants("باب"), ["باب"], "a word with no article is left alone");

eq(app.parseQuery("mi").expressions[0], '(title:"mi" OR body:"mi")', "a two-character term is matched whole, never as a prefix");
eq(app.parseQuery("ألم صدر").tokens, ["الم", "صدر"], "query tokens are folded and ANDed");
ok(app.parseQuery("   ") === null, "an empty query parses to null rather than matching everything");
ok(app.typoBudget("mi") === 0, "two-letter tokens get no typo slack");
ok(app.typoBudget("heparin") === 1, "a medium word gets one edit");
ok(app.typoBudget("hyperkalemia") === 2, "a long word gets two edits");
ok(app.typoBudget("الصدر") === 0, "Arabic gets no typo slack beside exact hits");
ok(app.typoBudget("الصدر", { arabic: true }) === 1, "the empty-page rescue opts Arabic into one edit");
eq(app.queryVariants("infections"), ["infections", "infection"], "a plural query also searches the singular");
eq(app.queryVariants("diabetes"), ["diabetes"], "a non-plural -s ending is left alone");
eq(app.queryVariants("صدر"), ["صدر", "وصدر", "فصدر"], "a bare Arabic token also searches its clitic forms");
eq(app.indexText("وصدر infections"), "وصدر infections", "the indexed forms do not widen, so no refresh rewrites the index");
eq(app.queryVariants("وصدر"), ["وصدر", "صدر"], "a clitic-carrying query also searches the bare form");
eq(app.queryVariants("فصدر"), ["فصدر", "صدر"], "the ف clitic strips on the query side too");
eq(app.queryVariants("وجه"), ["وجه"], "a short و word is not stripped into a two-letter remainder");
eq(app.queryVariants("والسكر"), ["والسكر", "سكر", "السكر"], "an article clitic form gains no double conjunction");
eq(app.closestTerms("potasium", ["potassium", "sodium"], 3), ["potassium"], "a misspelling finds its nearest real term");

/* ── 3. the failure path ───────────────────────────────────────────── */

const panel = readFileSync("src/components/osler/global-search-panel.tsx", "utf8");
const workerIndex = readWorkerSources();
const workerSearch = readFileSync("cloudflare/worker/src/search-index.ts", "utf8");
const migration = readFileSync("cloudflare/worker/migrations/0032_search.sql", "utf8");

// The panel must record a failed index load…
ok(/\.catch\(\(\) => \{[\s\S]{0,200}setIndexFailed\(true\)/.test(panel), "a failed index load sets indexFailed");
// …and must not render the no-results text while it is set…
ok(
  /!indexFailed && remote\.state !== "failed" \?/.test(panel),
  "the no-results text is guarded by both failure states",
);
// …and must offer a retry that actually re-runs the load.
ok(/setIndexNonce\(\(n\) => n \+ 1\)/.test(panel), "the panel can retry a failed index load");
// A failed server search is its own state, and its own line.
ok(/result\.reason === "no-cloud" \? "no-cloud" : "failed"/.test(panel), "a failed question search is distinguished from a missing cloud");
ok(/t\("search\.questionsFailed"\)/.test(panel), "a failed question search is shown as a failure");
// "Not built" is said out loud instead of being folded into "no results".
ok(/!remote\.result\.built &&/.test(panel), "an index that was never built is reported as such");

// Opening search and typing immediately must lose nothing: the panel chunk
// is warmed at idle, the shell buffers keystrokes until the input owns
// focus, and the panel seeds its query from that buffer. Without the
// buffer, a cold Ctrl+K dropped letters on the page behind the popover
// and `?` opened the shortcut sheet instead of searching.
const shell = readFileSync("src/components/osler/app-shell.tsx", "utf8");
const lazyTools = readFileSync("src/components/osler/lazy-tools.tsx", "utf8");
ok(/import\("@\/components\/osler\/global-search-panel"\)/.test(lazyTools), "the search panel chunk is warmed before the first Ctrl+K");
ok(/seedQuery=\{searchSeed\}/.test(shell), "the shell hands buffered keystrokes to the panel");
ok(/addEventListener\("keydown", onKeyDown, true\)/.test(shell), "the buffer captures keys before page shortcuts can claim them");
ok(/useState\(seedQuery\)/.test(panel), "the panel seeds its query from the buffer");
ok(/useLayoutEffect\(\(\) => \{[\s\S]{0,400}inputRef\.current\?\.focus/.test(panel), "autofocus runs in a layout effect, before the next keystroke");

// The Worker route: authorized before it searches, its own rate bucket, and a
// 503 with a code on failure rather than an empty page.
const routeAt = workerIndex.indexOf('url.pathname === "/v1/search"');
const catchAllAt = workerIndex.indexOf('url.pathname.startsWith("/v1/content/")');
ok(routeAt > -1, "the Worker registers GET /v1/search");
ok(catchAllAt > -1 && routeAt < catchAllAt, "search is registered before the /v1/content/* catch-all");
ok(
  /url\.pathname === "\/v1\/search"[\s\S]{0,600}contentAccessGranted/.test(workerIndex),
  "search is authorized with the same gate as content files",
);
ok(/code: "search_unavailable"/.test(workerIndex), "a failed search answers with a code, never an empty page");
ok(/search_unavailable/.test(workerIndex) && /searchContent\(env, \{ query/.test(workerIndex), "the route runs the index query with the instance env, so it can read what is published");

// The three states are produced by the index itself, not inferred by callers.
ok(/built,/.test(workerSearch) && /stale,/.test(workerSearch), "the page carries built and stale");
ok(/return \{ ok: false, error:/.test(workerSearch), "a query failure is returned as a failure, not an empty page");

// Withdrawal must take effect without waiting for the cron: the manifest write
// hands the new tree to the index, and the query path re-checks publication
// before serving anything. Both halves are asserted here because either alone
// is not enough — the first can fail silently, the second is the promise.
ok(/syncPublishedState\(env, category, publishedUids/.test(workerIndex), "the manifest write hands the published pack list to the index");
ok(/syncPublishedState\(env, category, publishedUids,[\s\S]{0,200}?\.catch\(\(\) => \{\}\)/.test(workerIndex), "a search failure cannot fail the publish that triggered it");
ok(/const searchable = relevant\.filter\(\(s\) => engineCategoryEnabled\(s\.category\)\);/.test(workerSearch), "a disabled engine's documents cannot answer a search");
ok(/const published = await publishedSets\(env, searchable\);/.test(workerSearch), "a search reads the current publication state");
ok(/if \(!published\) \{[\s\S]{0,400}return \{ ok: false/.test(workerSearch), "an unreadable publication state fails the search instead of serving it");
ok(/const sets = visibleSets\(published, access\.blockedPacks/.test(workerSearch), "the packs this caller cannot open are taken out of the published set before the query runs");
ok((workerSearch.match(/\$\{filter\.sql\}/g) || []).length >= 1 && /totalCapped/.test(workerSearch), "the published-pack filter is applied to the candidate pool the total is counted from, so a total cannot count withdrawn rows");
ok(/raw\.status === "missing"[\s\S]{0,2600}deletePackDocs\(db, cohort, semester, category, packUid/.test(workerSearch), "a missing manifest clears its rows instead of leaving them behind a zero count");
ok(/WITH RECURSIVE packs\(pack_uid\)/.test(workerSearch) && !/SELECT pack_uid, COUNT\(\*\)/.test(workerSearch), "the refresh lists indexed packs by skip-scan, never a GROUP BY over every document in the slice");
ok(/previous\?\.indexed_at \?\? null, Math\.max\(0, Number\(previous\?\.doc_count \?\? 0\) \+ docDelta\), "partial"/.test(workerSearch), "a partial refresh keeps the last complete index time, tracks the doc delta without recounting the slice, and says it was partial");
ok(/catch \(error\) \{[\s\S]{0,1600}previous\?\.indexed_at \?\? null, Math\.max\(0, Number\(previous\?\.doc_count \?\? 0\) \+ docDelta\), message, true/.test(workerSearch), "a failed refresh keeps the last complete time and the landed delta without recounting the slice, and stays dirty");
ok(/docDelta -= deleted\.deleted/.test(workerSearch), "orphan-pack deletions leave the partial doc count, so a deferred reconcile does not over-count");
ok(/if \(!synced\.complete\) \{[\s\S]{0,600}result\.complete = false/.test(workerSearch), "a pack stopped halfway stays dirty and resumes from the delta, not half-indexed as complete");

// A manifest written as raw bytes never passes through the publish flow, so it
// has its own hook. Without it, an operator withdrawal would be invisible to the
// query-time check until the hourly refresh.
ok(/resyncFromManifest\(env, manifestCategory\)/.test(workerIndex), "a direct manifest write re-syncs the publication record");
ok(/export async function resyncFromManifest/.test(workerSearch), "resyncFromManifest exists and reads the manifest itself");

// The migration must keep the pieces the code depends on.
ok(/CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5/.test(migration), "the migration creates the FTS5 table");
ok(/search_vocab USING fts5vocab/.test(migration), "the migration exposes the index vocabulary for typo candidates");
ok(/CREATE TABLE IF NOT EXISTS search_state/.test(migration), "the migration keeps per-category state");
ok(/dirty INTEGER NOT NULL DEFAULT 0/.test(migration), "the migration carries the dirty flag a publish sets");

/* ── 4. the client's own search keeps its ranking ───────────────────── */

// searchAll is already covered by test-search.mjs; what is added here is that
// the new folded path did not turn every query into a match.
const { searchAll } = require(`../${SEARCH_OUT}`);
if (typeof searchAll === "function") {
  const row = (title, haystack) => ({ kind: "article", id: title, title, payload: {}, _haystack: haystack ?? title.toLowerCase() });
  const index = [row("Cardio Basics"), row("Renal Function Panel"), row("Acute Coronary", "acute coronary stemi")];
  eq(searchAll(index, "zzz").length, 0, "a query that matches nothing still matches nothing");
  eq(searchAll(index, "كليه").length, 0, "an Arabic query does not match unrelated Latin titles");
  eq(searchAll(index, "cardio")[0].title, "Cardio Basics", "a title-prefix hit still ranks first");
  eq(searchAll(index, "coronry").length, 1, "a misspelled word finds its row through the typo pass");
  eq(searchAll(index, "coronry")[0].title, "Acute Coronary", "the typo pass lands on the right row");
} else {
  failures.push(`${SEARCH_OUT} did not export searchAll`);
}

/* ── 5. the client's question search keeps the three states apart ────── */

// Exercised against a stubbed fetch: what matters is the shape a failure
// arrives in, not the HTTP client underneath it.
process.env.NEXT_PUBLIC_CLOUD_API_URL = "https://worker.test";
const remote = require(`../${REMOTE_OUT}`);
const realFetch = globalThis.fetch;

async function withFetch(handler, fn) {
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

const failed = await withFetch(
  async () => new Response("nope", { status: 500 }),
  () => remote.searchQuestions("chest pain"),
);
eq(failed, { ok: false, reason: "failed", status: 500 }, "a server error comes back as a failure, never as an empty list");

const unanswered = await withFetch(
  async () => {
    throw new Error("offline");
  },
  () => remote.searchQuestions("chest pain"),
);
eq(unanswered, { ok: false, reason: "failed" }, "a network error comes back as a failure");

const hits = await withFetch(
  async () =>
    new Response(
      JSON.stringify({
        items: [
          {
            kind: "question",
            category: "qbank",
            packUid: "quiz-x",
            packTitle: "Acute Coronary",
            itemId: "q1",
            itemIndex: 2,
            title: "a stem",
            snippet: "a stem about chest pain",
            score: -1,
          },
        ],
        total: 1,
        built: true,
        stale: false,
        indexedAt: 1,
        corrected: [],
      }),
      { status: 200 },
    ),
  () => remote.searchQuestions("chest pain"),
);
ok(hits.ok === true && hits.items.length === 1, "a good answer becomes result rows");
eq(hits.items[0].kind, "question", "a server hit is a question row");
eq(hits.items[0].payload, { type: "question", packUid: "quiz-x", itemId: "q1", itemIndex: 2 }, "a server hit carries what it opens");
eq(hits.items[0].subtitle, "Acute Coronary", "the pack is the row's subtitle");

// A repeat of the query just answered comes from the client cache:
// no second request, same rows. (Distinct queries below because the
// cache is keyed by query — each mock must ask something new.)
let repeatFetches = 0;
const repeat = await withFetch(
  async () => {
    repeatFetches += 1;
    return new Response("nope", { status: 500 });
  },
  () => remote.searchQuestions("chest pain"),
);
ok(repeat.ok === true && repeat.items.length === 1 && repeatFetches === 0, "a repeat search answers from cache without a request");

const notBuilt = await withFetch(
  async () => new Response(JSON.stringify({ items: [], total: 0, built: false }), { status: 200 }),
  () => remote.searchQuestions("renal failure"),
);
ok(notBuilt.ok === true && notBuilt.built === false, "an index that was never built is reported as not built, not as no results");

const noCloud = await (async () => {
  const previous = process.env.NEXT_PUBLIC_CLOUD_API_URL;
  delete process.env.NEXT_PUBLIC_CLOUD_API_URL;
  try {
    return await remote.searchQuestions("chest pain");
  } finally {
    process.env.NEXT_PUBLIC_CLOUD_API_URL = previous;
  }
})();
eq(noCloud, { ok: false, reason: "no-cloud" }, "a bundled instance with no Worker is told apart from a failure");

/* ── result ─────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\nsearch-index: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("search-index: all assertions passed");
