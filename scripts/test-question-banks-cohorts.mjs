#!/usr/bin/env node
/**
 * Question banks: a bank belongs to a cohort.
 * `npm run test:question-banks-cohorts`.
 *
 * The registry is the only thing that says where a bank's questions live, and
 * it was written before cohorts existed: one row per bank, `slug` unique across
 * the whole instance, and every read unscoped. On a multi-cohort deployment
 * that is three failures at once — two batches cannot both have a "cardiology"
 * bank, an admin reading one cohort meets another's rows, and a bank id from
 * another cohort can be patched, backfilled and read.
 *
 * This drives the real routes (`handleQuestionBankRoutes`) against a real
 * SQLite database built from the real migrations, so what it proves is the
 * handler's behaviour, not a helper's.
 *
 * 1. **The migration puts every existing row in the default cohort.** Rows
 *    written before cohorts existed must not become invisible to the instance
 *    that created them.
 * 2. **Two cohorts may use the same slug.** Uniqueness is (cohort, slug).
 * 3. **A read is scoped to the request's cohort.** A 2027 host lists 2027.
 * 4. **Staff can ask for more.** `?cohort=all` is the cross-cohort view, and
 *    `?cohort=<id>` is one cohort by name.
 * 5. **A bank outside the scope is not found** — for patch, questions and
 *    backfill — rather than forbidden, which would confirm the id exists.
 * 6. **A malformed cohort name narrows, never widens.** The fallback is the
 *    request's own cohort.
 * 7. **A bank can belong to one semester.** Semester 9 and 10 of one batch
 *    each hold an `ent` bank; a student lists, reads and answers only
 *    their semester's plus the batch-wide banks (migration 0052).
 * 8. **A fresh instance and a migrated one agree.** `ensureQuestionBankSchema`
 *    builds the same shape the migration does.
 */
const CLAIM = "runs: the real question-bank routes against migrated SQLite, over cohort-scoped slugs, reads, patches, backfill, and staff views";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runNpx } from "./lib/npx.mjs";
import { readWorkerSources } from "./worker-sources.mjs";

const BANKS_OUT = "out/.question-banks.cjs";
const ANALYSIS_OUT = "out/.qbank-analysis.cjs";

runNpx([
  "esbuild",
  "cloudflare/worker/src/question-banks.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${BANKS_OUT}`,
  "--log-level=error",
]);
runNpx([
  "esbuild",
  "cloudflare/worker/src/qbank-analysis.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${ANALYSIS_OUT}`,
  "--log-level=error",
]);

const banks = await import(`../${BANKS_OUT}`);
const analysis = await import(`../${ANALYSIS_OUT}`);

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
  const raw = new DatabaseSync(":memory:");
  const statement = (sql, args = []) => ({
    async first() { return raw.prepare(sql).get(...args) ?? null; },
    async all() { return { results: raw.prepare(sql).all(...args), success: true, meta: {} }; },
    async run() { const info = raw.prepare(sql).run(...args); return { success: true, meta: { changes: Number(info.changes) } }; },
  });
  return {
    raw,
    prepare(sql) { return { bind: (...args) => statement(sql, args), ...statement(sql) }; },
    async batch(statements) { const out = []; for (const s of statements) out.push(await s.run()); return out; },
  };
}

let clock = 1_700_000_000_000;
let counter = 0;

function makeCtx(db, { cohort = "default", cohortDefault = "default", semester = null, isAdmin = true, path = "/v1/admin/question-banks", method = "GET", body } = {}) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const url = new URL(request.url);
  return {
    request,
    env: { DB: db },
    url,
    origin: "https://worker.test",
    log: {},
    isAdmin,
    userId: isAdmin ? "admin-1" : "student-1",
    json: (payload, status = 200) => Response.json(payload, { status }),
    readJson: (req) => req.json(),
    auditLog: async () => {},
    now: () => (clock += 1000),
    newId: () => `qb-${++counter}`,
    cohort,
    cohortDefault,
    semester,
  };
}

const call = async (db, opts) => banks.handleQuestionBankRoutes(makeCtx(db, opts));

/* ── 1. The migration backfills existing rows into the default cohort ───── */

const migrated = makeDb();
migrated.raw.exec(readFileSync("cloudflare/worker/migrations/0031_question_banks.sql", "utf8"));
migrated.raw.exec(`INSERT INTO question_banks (id, slug, name, db_binding, table_name, status, created_at, updated_at)
                   VALUES ('legacy-1', 'cardiology', 'Cardiology', 'DB', 'bank_cardiology', 'open', 1, 1)`);
migrated.raw.exec(readFileSync("cloudflare/worker/migrations/0038_question_banks_cohort.sql", "utf8"));
migrated.raw.exec(readFileSync("cloudflare/worker/migrations/0050_question_banks_paid.sql", "utf8"));
migrated.raw.exec(readFileSync("cloudflare/worker/migrations/0052_question_banks_semester.sql", "utf8"));
const legacy = migrated.raw.prepare("SELECT slug, cohort_id FROM question_banks WHERE id = 'legacy-1'").get();
equal("a row that predates cohorts is in the default cohort", legacy, { slug: "cardiology", cohort_id: "default" });
check("the legacy row still exists after the rebuild", legacy != null);

// The instance that owns it still sees it, unchanged.
const defaultList = await call(migrated, { cohort: "default" });
const defaultBody = await defaultList.json();
check("the default cohort still lists its own bank", defaultBody.banks.some((b) => b.slug === "cardiology"));
equal("the list reports the cohort it answered for", defaultBody.cohort, "default");

/* ── 2–6. Two cohorts on one instance ───────────────────────────────────── */

const db = makeDb();
migrated.raw.exec("SELECT 1"); // keep the legacy database alive for the reader
db.raw.exec(readFileSync("cloudflare/worker/migrations/0031_question_banks.sql", "utf8"));
db.raw.exec(readFileSync("cloudflare/worker/migrations/0038_question_banks_cohort.sql", "utf8"));

// One table per bank: the same slug in another cohort is a different
// bank with its own questions, so the table name carries the cohort too.
const create = (cohort, slug, extra = {}) =>
  call(db, { cohort, method: "POST", body: { slug, name: `Bank ${slug}`, tableName: `bank_${cohort}_${slug.replace(/-/g, "_")}`, ...extra } });

const a = await create("2026", "cardiology");
const aBody = await a.json();
equal("a 2026 admin creates a bank on their host", a.status, 201);
equal("the row carries the request's cohort", aBody.bank.cohortId, "2026");

const b = await create("2027", "cardiology");
const bBody = await b.json();
equal("the same slug is free in another cohort", b.status, 201);
equal("and it belongs to that cohort", bBody.bank.cohortId, "2027");

const dup = await create("2026", "cardiology");
equal("the same slug twice in one cohort is refused", dup.status, 409);
equal("with a code the panel can explain", (await dup.json()).code, "slug_taken");

// Naming another cohort's table would serve its questions under this
// cohort's scope, so the table itself is claimed by one bank.
const sharedTable = await create("2027", "neuro", { tableName: "bank_2026_cardiology" });
equal("another cohort's table cannot be claimed", sharedTable.status, 409);
equal("with a code the panel can explain", (await sharedTable.json()).code, "table_taken");

const list2026 = await call(db, { cohort: "2026" });
const banks2026 = (await list2026.json()).banks;
equal("a 2026 host lists only 2026's banks", banks2026.map((x) => x.cohortId), ["2026"]);
const list2027 = await call(db, { cohort: "2027" });
equal("a 2027 host lists only 2027's banks", (await list2027.json()).banks.map((x) => x.cohortId), ["2027"]);

const listAll = await call(db, { cohort: "2026", path: "/v1/admin/question-banks?cohort=all" });
const allBody = await listAll.json();
equal("?cohort=all is the cross-cohort view", allBody.banks.map((x) => x.cohortId).sort(), ["2026", "2027"]);
equal("and it says so", allBody.cohort, "all");

const listOther = await call(db, { cohort: "2026", path: "/v1/admin/question-banks?cohort=2027" });
equal("?cohort=<id> reads one cohort by name", (await listOther.json()).banks.map((x) => x.cohortId), ["2027"]);

// A bank id from another cohort is not addressable from this one.
const bank2027 = bBody.bank;
const patched = await call(db, { cohort: "2026", method: "PATCH", path: `/v1/admin/question-banks/${bank2027.id}`, body: { name: "Hijacked" } });
equal("patching another cohort's bank is not found", patched.status, 404);
equal("and the name did not change", db.raw.prepare("SELECT name FROM question_banks WHERE id = ?").get(bank2027.id).name, "Bank cardiology");

const questionsOther = await call(db, { cohort: "2026", path: `/v1/admin/question-banks/${bank2027.id}/questions` });
equal("reading another cohort's questions is not found", questionsOther.status, 404);

const backfillOther = await call(db, { cohort: "2026", method: "POST", path: `/v1/admin/question-banks/${bank2027.id}/backfill/preview`, body: { source: { kind: "inline", questions: [] } } });
equal("backfilling another cohort's bank is not found", backfillOther.status, 404);

const patchedByStaff = await call(db, { cohort: "2026", method: "PATCH", path: `/v1/admin/question-banks/${bank2027.id}?cohort=all`, body: { name: "Renamed by staff" } });
equal("staff can change it with the cross-cohort view", patchedByStaff.status, 200);
equal("and the change landed", db.raw.prepare("SELECT name FROM question_banks WHERE id = ?").get(bank2027.id).name, "Renamed by staff");

// 6. A malformed name narrows to the request's own cohort.
const weird = await call(db, { cohort: "2027", path: "/v1/admin/question-banks?cohort=../../all" });
const weirdBody = await weird.json();
equal("a malformed cohort name falls back to the request's cohort", weirdBody.banks.map((x) => x.cohortId), ["2027"]);
equal("and reports which cohort it answered for", weirdBody.cohort, "2027");

/* ── 7. A fresh instance and a migrated one agree ───────────────────────── */

const fresh = makeDb();
let schemaError = null;
try { await banks.ensureQuestionBankSchema(fresh); } catch (e) { schemaError = String(e); }
check("a fresh instance can build its own registry schema", schemaError === null, schemaError ?? "");
const migratedCols = migrated.raw.prepare("PRAGMA table_info(question_banks)").all().map((c) => c.name);
const freshCols = fresh.raw.prepare("PRAGMA table_info(question_banks)").all().map((c) => c.name);
equal("a fresh schema has the same columns as a migrated one", freshCols, migratedCols);
check("both carry the cohort column", freshCols.includes("cohort_id") && migratedCols.includes("cohort_id"));
const freshIndexes = fresh.raw.prepare("PRAGMA index_list(question_banks)").all().map((i) => i.name).sort();
check("a fresh schema enforces one slug per cohort", freshIndexes.includes("question_banks_cohort_slug"), JSON.stringify(freshIndexes));
// The uniqueness really is per cohort, on a fresh database too.
fresh.raw.exec(`INSERT INTO question_banks (id, slug, name, db_binding, table_name, status, created_at, updated_at, cohort_id) VALUES
  ('x1', 'pharm', 'P', 'DB', 'bank_pharm', 'draft', 1, 1, '2026'),
  ('x2', 'pharm', 'P', 'DB', 'bank_pharm', 'draft', 1, 1, '2027')`);
let dupRefused = false;
try {
  fresh.raw.exec(`INSERT INTO question_banks (id, slug, name, db_binding, table_name, status, created_at, updated_at, cohort_id) VALUES ('x3', 'pharm', 'P', 'DB', 'bank_pharm', 'draft', 1, 1, '2026')`);
} catch { dupRefused = true; }
check("the database itself refuses a duplicate slug inside one cohort", dupRefused);

/* ── 8. The analysis routes are scoped by the bank's cohort ─────────────── */

const adb = makeDb();
for (const file of ["0031_question_banks.sql", "0038_question_banks_cohort.sql", "0035_qbank_analysis.sql"]) {
  adb.raw.exec(readFileSync(`cloudflare/worker/migrations/${file}`, "utf8"));
}

const analysisCall = async (opts) => analysis.handleQbankAnalysisRoutes({
  ...makeCtx(adb, opts),
  decryptField: async () => null,
  gatewayBase: "https://example.invalid/v1beta",
});

// One bank per cohort, created through the real registry routes.
await call(adb, { cohort: "2026", method: "POST", body: { slug: "ana-2026", name: "A26", tableName: "bank_ana_2026" } });
const created27 = await call(adb, { cohort: "2027", method: "POST", body: { slug: "ana-2027", name: "A27", tableName: "bank_ana_2027" } });
const bank27 = (await created27.json()).bank;
// One question, so a run has something to count.
adb.raw.exec(`INSERT INTO bank_ana_2027 (id, stem, options, correct, status, created_at, updated_at)
              VALUES ('q1', 'Stem', '["a","b"]', '[0]', 'published', 1, 1)`);

const anaBanks2026 = await analysisCall({ cohort: "2026", path: "/v1/admin/qbank-analysis/banks" });
const anaList2026 = (await anaBanks2026.json());
equal("the analysis bank list is scoped to the request's cohort", anaList2026.banks.map((b) => b.slug), ["ana-2026"]);
equal("and reports which cohort it answered for", anaList2026.cohort, "2026");
const anaBanksAll = await analysisCall({ cohort: "2026", path: "/v1/admin/qbank-analysis/banks?cohort=all" });
equal("staff can list every cohort's banks", (await anaBanksAll.json()).banks.map((b) => b.slug).sort(), ["ana-2026", "ana-2027"]);

const startOther = await analysisCall({ cohort: "2026", method: "POST", path: "/v1/admin/qbank-analysis/runs", body: { bankId: bank27.id, confirm: true } });
equal("starting a run on another cohort's bank is not found", startOther.status, 404);

const started = await analysisCall({ cohort: "2027", method: "POST", path: "/v1/admin/qbank-analysis/runs", body: { bankId: bank27.id, confirm: true } });
equal("a run starts on the bank's own cohort", started.status, 201);
const runId = (await started.json()).run.id;

const readOther = await analysisCall({ cohort: "2026", path: `/v1/admin/qbank-analysis/runs/${runId}` });
equal("reading another cohort's run is not found", readOther.status, 404);
const flagsOther = await analysisCall({ cohort: "2026", path: `/v1/admin/qbank-analysis/runs/${runId}/flags` });
equal("reading another cohort's flags is not found", flagsOther.status, 404);
// These two would reach the model if the scope check were missing, so a throw
// is a failure to report rather than a crash that hides the other checks.
const stepOther = await analysisCall({ cohort: "2026", method: "POST", path: `/v1/admin/qbank-analysis/runs/${runId}/step` }).catch((e) => ({ status: 0, error: String(e) }));
equal("stepping another cohort's run is not found", stepOther.status, 404);
const pauseOther = await analysisCall({ cohort: "2026", method: "POST", path: `/v1/admin/qbank-analysis/runs/${runId}/pause` }).catch((e) => ({ status: 0, error: String(e) }));
equal("pausing another cohort's run is not found", pauseOther.status, 404);

const readOwn = await analysisCall({ cohort: "2027", path: `/v1/admin/qbank-analysis/runs/${runId}` });
equal("its own cohort can read the run", readOwn.status, 200);
const readAll = await analysisCall({ cohort: "2026", path: `/v1/admin/qbank-analysis/runs/${runId}?cohort=all` });
equal("staff can read it with the cross-cohort view", readAll.status, 200);

/* ── 9. The handler that mounts them passes the cohort ──────────────────── */

const workerSrc = readWorkerSources();
const bankMount = workerSrc.slice(workerSrc.indexOf("pathUnder(path, \"/v1/admin/question-banks\")"), workerSrc.indexOf("pathUnder(path, \"/v1/admin/search\")"));
check("the bank routes are given the request's cohort", bankMount.includes("cohort: env.COHORT ?? DEFAULT_COHORT"));
const analysisMount = workerSrc.slice(workerSrc.indexOf("pathUnder(path, \"/v1/admin/qbank-analysis\")"), workerSrc.indexOf("pathUnder(path, \"/v1/admin/exams\")"));
check("the analysis routes are given the request's cohort", analysisMount.includes("cohort: env.COHORT ?? DEFAULT_COHORT"));

/* ── 10. Semester 9 and semester 10 of one batch ────────────────────────── */

const sdb = makeDb();
for (const file of ["0031_question_banks.sql", "0038_question_banks_cohort.sql", "0050_question_banks_paid.sql", "0052_question_banks_semester.sql"]) {
  sdb.raw.exec(readFileSync(`cloudflare/worker/migrations/${file}`, "utf8"));
}
sdb.raw.exec(`CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT NOT NULL, slug TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');
  INSERT INTO semesters (id, cohort_id, slug) VALUES
    ('test61-s9', 'test-batch-61', 's9'), ('test61-s10', 'test-batch-61', 's10'), ('test62-s9', 'test-batch-62', 's9');
  CREATE TABLE question_bank_attempts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, bank_id TEXT NOT NULL, question_id TEXT NOT NULL, chosen TEXT NOT NULL, correct INTEGER NOT NULL, answered_at INTEGER NOT NULL);`);
const scall = (opts) => call(sdb, { cohort: "test-batch-61", ...opts });
const student = (semester, opts) => banks.handleQuestionBankStudentRoutes(makeCtx(sdb, { cohort: "test-batch-61", semester, isAdmin: false, ...opts }));

const ent9 = await scall({ method: "POST", body: { slug: "ent", name: "ENT S9", tableName: "bank_ent_s9", semesterId: "test61-s9" } });
const ent9Body = await ent9.json();
equal("an admin creates a semester-9 bank", ent9.status, 201);
equal("the row carries its semester", ent9Body.bank.semesterId, "test61-s9");
const ent10 = await scall({ method: "POST", body: { slug: "ent", name: "ENT S10", tableName: "bank_ent_s10", semesterId: "test61-s10" } });
const ent10Body = await ent10.json();
equal("the same slug is free in semester 10", ent10.status, 201);
const entDup = await scall({ method: "POST", body: { slug: "ent", name: "ENT again", tableName: "bank_ent_again", semesterId: "test61-s9" } });
equal("the same slug twice in one semester is refused", entDup.status, 409);
const entWrongBatch = await scall({ method: "POST", body: { slug: "wrong", name: "Wrong", tableName: "bank_wrong", semesterId: "test62-s9" } });
equal("a semester from another batch is refused", entWrongBatch.status, 400);
equal("with a code the panel can explain", (await entWrongBatch.json()).code, "invalid_semester");
const wide = await scall({ method: "POST", body: { slug: "shared-bank", name: "Batch wide", tableName: "bank_wide" } });
const wideBody = await wide.json();
equal("a bank with no semester is batch-wide", wideBody.bank.semesterId, null);
for (const bank of [ent9Body.bank, ent10Body.bank, wideBody.bank]) {
  await scall({ method: "PATCH", path: `/v1/admin/question-banks/${bank.id}`, body: { status: "open" } });
  sdb.raw.exec(`INSERT INTO ${bank.tableName} (id, stem, options, correct, status, created_at, updated_at)
                VALUES ('q1', 'Stem ${bank.slug}', '["a","b"]', '[0]', 'published', 1, 1)`);
}
const s9List = await (await student("test61-s9", { path: "/v1/question-banks" })).json();
equal("semester 9 lists its bank plus the batch-wide one", s9List.banks.map((b) => b.name).sort(), ["Batch wide", "ENT S9"]);
const s10List = await (await student("test61-s10", { path: "/v1/question-banks" })).json();
equal("semester 10 lists its bank plus the batch-wide one", s10List.banks.map((b) => b.name).sort(), ["Batch wide", "ENT S10"]);
const noSemList = await (await student(null, { path: "/v1/question-banks" })).json();
equal("no semester yet sees batch-wide only", noSemList.banks.map((b) => b.name), ["Batch wide"]);
equal("semester 9 cannot read semester 10 questions", (await student("test61-s9", { path: `/v1/question-banks/${ent10Body.bank.id}/questions` })).status, 404);
equal("semester 9 cannot answer in semester 10", (await student("test61-s9", { method: "POST", path: `/v1/question-banks/${ent10Body.bank.id}/answer`, body: { questionId: "q1", chosen: [0] } })).status, 404);
equal("semester 9 reads its own questions", (await student("test61-s9", { path: `/v1/question-banks/${ent9Body.bank.id}/questions` })).status, 200);
equal("semester 9 answers in its own bank", (await student("test61-s9", { method: "POST", path: `/v1/question-banks/${ent9Body.bank.id}/answer`, body: { questionId: "q1", chosen: [0] } })).status, 200);
// Narrowing and clearing through PATCH, the way the panel does it.
const narrowed = await scall({ method: "PATCH", path: `/v1/admin/question-banks/${wideBody.bank.id}`, body: { semesterId: "test61-s10" } });
equal("patching a batch-wide bank into semester 10", (await narrowed.json()).bank.semesterId, "test61-s10");
const s9After = await (await student("test61-s9", { path: "/v1/question-banks" })).json();
equal("semester 9 no longer lists it", s9After.banks.map((b) => b.name), ["ENT S9"]);
const cleared = await scall({ method: "PATCH", path: `/v1/admin/question-banks/${wideBody.bank.id}`, body: { semesterId: null } });
equal("clearing reopens it to the batch", (await cleared.json()).bank.semesterId, null);


if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("question banks cohorts: all checks passed");
console.log(`  ${CLAIM}`);
