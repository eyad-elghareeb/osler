#!/usr/bin/env node
/**
 * Search index: one cohort's text is never another cohort's result.
 * `npm run test:search-cohorts`.
 *
 * The index is a slice of two shared tables, not a second index, so the only
 * thing standing between two batches is a `cohort_id` on every row and on every
 * WHERE clause. This runs the real functions — the same `refreshCategory`,
 * `syncPublishedState` and `searchContent` the Worker calls — against a real
 * SQLite database (node:sqlite, FTS5 included) through a D1-shaped shim, with
 * the real migrations applied. That is as close to the deployed behaviour as a
 * script outside workerd can get.
 *
 * The properties, each one a way this could go wrong:
 *
 * 1. **Two cohorts can publish the same pack path.** They both index, both
 *    search, and neither sees the other's stem — the `doc_key` UNIQUE would
 *    otherwise refuse the second one.
 * 2. **A rebuild for one cohort does not touch the other's state.** The state
 *    row's key is (cohort, category); refreshing 2026 must leave 2027's
 *    `indexed_at` and doc count exactly where they were.
 * 3. **Withdrawal is per cohort.** Unpublishing a pack in 2026 deletes 2026's
 *    rows and leaves 2027's alone.
 * 4. **The default cohort is untouched.** Its rows carry no cohort in the key,
 *    its state row is ('default', category), and a query on it behaves exactly
 *    as it did before cohorts existed.
 */
const CLAIM = "runs: the real search refresh, withdrawal, and query functions against migrated SQLite with three cohorts sharing one pack path";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runNpx } from "./lib/npx.mjs";

const SEARCH_OUT = "out/.search-cohorts.cjs";
const TENANT_OUT = "out/.search-cohorts-tenant.cjs";

// --loader:.wasm=empty: search-index imports the optional Rust folding
// kernel (search-fold-wasm.ts), whose .wasm only wrangler's CompiledWasm
// rule can load. Empty makes the import undefined here, the glue refuses
// to instantiate, and indexing runs the TypeScript fold — the same
// fallback an instance with SEARCH_INDEX_WASM off gets.
runNpx([
  "esbuild",
  "cloudflare/worker/src/search-index.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--loader:.wasm=empty",
  `--outfile=${SEARCH_OUT}`,
  "--log-level=error",
]);
runNpx([
  "esbuild",
  "cloudflare/worker/src/tenant.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${TENANT_OUT}`,
  "--log-level=error",
]);

const search = await import(`../${SEARCH_OUT}`);
const tenant = await import(`../${TENANT_OUT}`);

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) return;
  failures += 1;
  console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
}
function equal(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/* ── A D1-shaped shim over node:sqlite ──────────────────────────────────── */

function makeDb() {
  const db = new DatabaseSync(":memory:");
  // Every migration, in order — not a hand-kept list. A list is a second copy
  // of the schema that goes stale the moment someone adds a column, and the
  // failure lands here rather than in production: this harness is meant to be
  // "the real migrations applied".
  const migrationDir = "cloudflare/worker/migrations";
  for (const file of readdirSync(migrationDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(`${migrationDir}/${file}`, "utf8"));
  }
  const statement = (sql, args = []) => ({
    async first() {
      return db.prepare(sql).get(...args) ?? null;
    },
    async all() {
      return { results: db.prepare(sql).all(...args), success: true, meta: {} };
    },
    async run() {
      const info = db.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
    },
  });
  return {
    raw: db,
    prepare(sql) {
      return { bind: (...args) => statement(sql, args), ...statement(sql) };
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
  };
}

/* ── A bucket with the same object layout the Worker reads ──────────────── */

function makeBucket() {
  const objects = new Map();
  return {
    objects,
    async get(key) {
      if (!objects.has(key)) return null;
      return { key, text: async () => objects.get(key) };
    },
    async put(key, body) {
      objects.set(key, body);
      return { key };
    },
    async head(key) {
      return objects.has(key) ? { key } : null;
    },
    async delete(key) {
      for (const k of [].concat(key)) objects.delete(k);
    },
    async list(options = {}) {
      const prefix = options.prefix ?? "";
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      return { objects: keys.map((k) => ({ key: k })), truncated: false, delimitedPrefixes: [] };
    },
  };
}

const PACK_PATH = "content-files/qbank/questions.json";
const MANIFEST = {
  type: "quiz",
  version: 1,
  items: [{ uid: "qbank-cardio", title: "Cardiology", path: "", files: ["questions.json"] }],
};

function packFile(stem) {
  return JSON.stringify({
    questions: [{ id: "q1", question: stem, options: ["a", "b"], correct: 0, explanation: "because" }],
  });
}

/* ── Three cohorts on one bucket and one database ───────────────────────── */

const settings = tenant.parseCohortSettings({
  default: "default",
  hosts: { "d2026.example.com": "2026", "d2027.example.com": "2027" },
});
const db = makeDb();
const root = makeBucket();
const envDefault = tenant.withCohort({ DB: db, CONTENT: root }, "default", settings);
const env2026 = tenant.withCohort({ DB: db, CONTENT: root }, "2026", settings);
const env2027 = tenant.withCohort({ DB: db, CONTENT: root }, "2027", settings);

// The same logical path in every cohort, with text that names its owner.
for (const [env, marker] of [[envDefault, "defaultmarker"], [env2026, "alphamarker"], [env2027, "betamarker"]]) {
  await env.CONTENT.put("content-manifests/qbank/manifest.json", JSON.stringify(MANIFEST));
  await env.CONTENT.put(PACK_PATH, packFile(`A stem that only ${marker} students should ever see`));
}

/* ── 1. Both index the same pack path, neither sees the other ───────────── */

for (const env of [envDefault, env2026, env2027]) {
  const result = await search.refreshCategory(env, "qbank");
  check(`refresh completes for ${env.COHORT}`, result.complete && result.documents === 1, JSON.stringify(result));
}

const hitFor = async (env, query) => {
  const outcome = await search.searchContent(env, { query, limit: 10 });
  if (!outcome.ok) throw new Error(`search failed for ${env.COHORT}: ${outcome.error}`);
  return outcome.page.items.map((i) => i.title);
};

equal("2026 finds its own stem", await hitFor(env2026, "alphamarker"), ["A stem that only alphamarker students should ever see"]);
equal("2027 finds its own stem", await hitFor(env2027, "betamarker"), ["A stem that only betamarker students should ever see"]);
equal("2026 does not find 2027's stem", await hitFor(env2026, "betamarker"), []);
equal("2027 does not find 2026's stem", await hitFor(env2027, "alphamarker"), []);
equal("the default cohort does not find either", await hitFor(envDefault, "alphamarker"), []);

const keys = db.raw.prepare("SELECT cohort_id, doc_key FROM search_docs ORDER BY cohort_id").all();
equal(
  "the same pack path produced one row per cohort, each with its own key",
  keys.map((r) => r.cohort_id),
  ["2026", "2027", "default"],
);
check(
  "the default cohort's document key is the unprefixed one it always had",
  keys.some((r) => r.cohort_id === "default" && r.doc_key === "question:qbank:qbank-cardio:q1"),
  JSON.stringify(keys),
);
check(
  "a named cohort's document key carries its cohort, so the UNIQUE holds",
  keys.filter((r) => r.cohort_id !== "default").every((r) => r.doc_key.startsWith(`${r.cohort_id}:`)),
  JSON.stringify(keys),
);

/* ── 2. A rebuild for one cohort leaves the other's state alone ─────────── */

const stateRows = () => db.raw.prepare("SELECT cohort_id, category, indexed_at, doc_count, dirty FROM search_state ORDER BY cohort_id").all();
const before = stateRows();
check("every cohort has its own state row", before.length === 3, JSON.stringify(before));

// Change 2026's content and rebuild only it.
await env2026.CONTENT.put(PACK_PATH, packFile("A revised stem only alphamarker students should see"));
await search.refreshCategory(env2026, "qbank");
const after = stateRows();
const rowOf = (rows, cohort) => rows.find((r) => r.cohort_id === cohort);
equal("2026's rebuild changed 2026's doc count", rowOf(after, "2026").doc_count, 1);
equal("2026's rebuild left 2027's state row untouched", rowOf(after, "2027"), rowOf(before, "2027"));
equal("2026's rebuild left the default cohort's row untouched", rowOf(after, "default"), rowOf(before, "default"));
equal("2027 still finds its own stem after 2026 rebuilt", await hitFor(env2027, "betamarker"), ["A stem that only betamarker students should ever see"]);
equal("2026 finds its revised stem", await hitFor(env2026, "revised"), ["A revised stem only alphamarker students should see"]);

/* ── 3. Withdrawal is per cohort ────────────────────────────────────────── */

// 2026 withdraws the pack: the manifest write hands the empty pack list over.
await env2026.CONTENT.put("content-manifests/qbank/manifest.json", JSON.stringify({ ...MANIFEST, items: [] }));
const withdrawn = await search.syncPublishedState(env2026, "qbank", [], "2", Date.now());
equal("the withdrawal deleted 2026's pack", withdrawn.deletedPacks, 1);
equal("2026 now finds nothing", await hitFor(env2026, "revised"), []);
equal("2027 is untouched by 2026's withdrawal", await hitFor(env2027, "betamarker"), ["A stem that only betamarker students should ever see"]);

const remaining = db.raw.prepare("SELECT cohort_id FROM search_docs ORDER BY cohort_id").all().map((r) => r.cohort_id);
equal("only 2026's rows went", remaining, ["2027", "default"]);

/* ── 4. The default cohort behaves exactly as it did before cohorts ─────── */

const defaultState = db.raw.prepare("SELECT category, indexed_at, doc_count FROM search_state WHERE cohort_id = 'default'").get();
check("the default cohort's state row is keyed by category alone", defaultState && defaultState.category === "qbank" && defaultState.doc_count === 1, JSON.stringify(defaultState));
equal("the default cohort still searches its own text", await hitFor(envDefault, "defaultmarker"), ["A stem that only defaultmarker students should ever see"]);

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("search cohorts: all checks passed");
console.log(`  ${CLAIM}`);
