#!/usr/bin/env node
/**
 * Undoing a publish batch: the tree and the index follow the bytes.
 * `npm run test:batch-undo-manifest`.
 *
 * An undo puts earlier bytes back and deletes files a batch created. The bytes
 * are only half the state: the category manifest is what says which files
 * exist, and the search index is synced from that manifest. So an undo that
 * writes R2 and stops leaves
 *   - the manifest listing a file it deleted (a client asks for it, gets
 *     nothing), and
 *   - the index answering with a stem and a snippet for content that is gone.
 * Both are the same failure: a state that renders as a fact when it is not.
 *
 * 1. **The categories come from the keys the undo changed.** Restored and
 *    deleted items only — a conflict is another admin's publish and a skip
 *    changed nothing, so neither drags a category into a rebuild.
 * 2. **The route rebuilds them through the one funnel.** The manifest
 *    regeneration that every publish, unpublish and delete already passes
 *    through, after the bytes are written and before the response.
 * 3. **Withdrawing a pack removes its documents now.** The consequence the
 *    route relies on, run for real against SQLite.
 * 4. **A failed rebuild is reported, not swallowed.** The bytes are already
 *    back, so the response says the tree is stale instead of pretending.
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runNpx } from "./lib/npx.mjs";
import { readWorkerSources } from "./worker-sources.mjs";

const UNDO_OUT = "out/.batch-undo.cjs";
const SEARCH_OUT = "out/.batch-undo-search.cjs";
const TENANT_OUT = "out/.batch-undo-tenant.cjs";

runNpx(["esbuild", "cloudflare/worker/src/content-batch-undo.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${UNDO_OUT}`, "--log-level=error"]);
// --loader:.wasm=empty: the optional Rust folding kernel behind
// SEARCH_INDEX_WASM only loads through wrangler's CompiledWasm rule;
// empty makes the glue fall back to the TypeScript fold in node.
runNpx(["esbuild", "cloudflare/worker/src/search-index.ts", "--bundle", "--platform=node", "--format=cjs", "--loader:.wasm=empty", `--outfile=${SEARCH_OUT}`, "--log-level=error"]);
runNpx(["esbuild", "cloudflare/worker/src/tenant.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${TENANT_OUT}`, "--log-level=error"]);

const undo = await import(`../${UNDO_OUT}`);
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

/* ── 1. Which categories an undo touches ────────────────────────────────── */

equal(
  "a batch's own category is rebuilt",
  undo.undoCategories([{ dstKey: "content-files/qbank/cardio/questions.json" }]),
  ["qbank"],
);
equal(
  "a batch across two categories rebuilds both, in order, once each",
  undo.undoCategories([
    { dstKey: "content-files/qbank/a/questions.json" },
    { dstKey: "content-files/lectures/a/slides.pdf" },
    { dstKey: "content-files/qbank/b/questions.json" },
  ]),
  ["qbank", "lectures"],
);
equal(
  "keys that are not manifest material are ignored",
  undo.undoCategories([{ dstKey: "content-staging/x.json" }, { dstKey: "content-manifests/qbank/manifest.json" }, { dstKey: "content-files/" }]),
  [],
);
equal("nothing changed means nothing to rebuild", undo.undoCategories([]), []);

/* ── 3. The consequence: a withdrawn pack leaves the index now ──────────── */

function makeDb() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0032_search.sql", "0034_search_cohorts.sql"]) db.exec(readFileSync(`cloudflare/worker/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args), success: true, meta: {} }; },
    async run() { const info = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(info.changes) } }; },
  });
  return {
    raw: db,
    prepare(sql) { return { bind: (...args) => statement(sql, args), ...statement(sql) }; },
    async batch(statements) { const out = []; for (const s of statements) out.push(await s.run()); return out; },
  };
}

const settings = tenant.parseCohortSettings({ default: "default", hosts: { "d2027.example.com": "2027" } });
const db = makeDb();
const env = tenant.withCohort({ DB: db }, "2027", settings);

await search.ensureSearchSchema(env.DB);
const insertDoc = (packUid, itemId) =>
  db.raw
    .prepare(
      `INSERT INTO search_docs (doc_key, kind, category, cohort_id, pack_uid, pack_title, item_id, item_index, lang, title, title_fold, snippet, updated_at)
       VALUES (?, 'question', 'qbank', '2027', ?, 'Cardiology', ?, 0, 'en', 'Cardiology', 'cardiology', 'stem', 1)`,
    )
    .run(`${packUid}:${itemId}`, packUid, itemId);
insertDoc("qbank-cardio", "q1");
insertDoc("qbank-cardio", "q2");
insertDoc("qbank-renal", "q1");

const countDocs = (packUid) => db.raw.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE cohort_id = '2027' AND pack_uid = ?").get(packUid).n;
check("both packs are indexed before the undo", countDocs("qbank-cardio") === 2 && countDocs("qbank-renal") === 1);

// The tree after an undo that deleted the cardio pack: renal survives.
const after = await search.syncPublishedState(env, "qbank", ["qbank-renal"], "42", Date.now());
equal("the withdrawn pack's documents are gone now", countDocs("qbank-cardio"), 0);
equal("the surviving pack is untouched", countDocs("qbank-renal"), 1);
equal("the sync reports one withdrawn pack", after.deletedPacks, 1);
const state = db.raw.prepare("SELECT dirty FROM search_state WHERE cohort_id = '2027' AND category = 'qbank'").get();
equal("the category is marked stale for the rebuild", state?.dirty, 1);

/* ── 2 and 4. The route does this, and says when it could not ───────────── */

const worker = readWorkerSources();
const start = worker.indexOf('undoMatch && request.method === "POST"');
check("the undo route exists", start >= 0);
const end = start >= 0 ? worker.indexOf('if (request.method === "GET" && path === "/v1/admin/content/batches")', start) : -1;
check("the undo route ends where the batch list begins", end > start);
const route = start >= 0 && end > start ? worker.slice(start, end) : "";

check("the route derives the categories from the items it changed", route.includes("undoCategories([...plan.restore, ...plan.delete])"));
check("it rebuilds each of them", route.includes("regenerateManifestForCategory(env, category, undoLedger)"));
{
  const writes = route.indexOf("await env.CONTENT.delete(entry.dstKey)");
  const rebuild = route.indexOf("regenerateManifestForCategory(env, category, undoLedger)");
  const audit = route.indexOf('"undo_publish_batch"');
  check("the rebuild happens after the bytes are written", writes >= 0 && rebuild > writes, `writes ${writes}, rebuild ${rebuild}`);
  check("the rebuild happens before the audit line and the response", rebuild >= 0 && audit > rebuild, `rebuild ${rebuild}, audit ${audit}`);
}
check("a failed rebuild is reported rather than thrown", route.includes("manifestStale = true"));
check("the response carries the stale flag", route.includes("manifestStale,"));
check("the response names the categories it rebuilt", route.includes("categories: touchedCategories,"));

/* ── The page that documents this must describe what the code does ──────── */

const pipelineDocs = readFileSync("docs/content-pipeline.md", "utf8");
check("docs/content-pipeline.md says the undo rebuilds the tree", pipelineDocs.includes("the category manifest is rebuilt"));
check("docs/content-pipeline.md mentions the stale flag", pipelineDocs.includes("manifestStale"));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("batch undo manifest: all checks passed");
