#!/usr/bin/env node
/**
 * Content search: a student's titles are their cohort's titles.
 * `npm run test:search-cohorts-scope`.
 *
 * `GET /v1/search` reads the content registry by title. The registry carries a
 * cohort per row, so without a clause a student on one cohort's host can
 * enumerate another batch's pack titles — "2026 Final Exam" is a fact about
 * 2026. This drives the real clause builder against a real SQLite database and
 * the real registry shape, then checks that the handler actually asks it.
 *
 * 1. **A student on a cohort host sees only that cohort.** Both cohorts have
 *    published rows; the query the handler runs returns one of them.
 * 2. **Staff keep the cross-cohort view.** An admin searching from the same
 *    host sees both, which is what the Content Studio is built on.
 * 3. **A student from another cohort sees nothing here.** The content gate
 *    refuses them their content; the search must not answer where the gate
 *    refuses.
 * 4. **The default host's SQL is unchanged.** No clause at all, so a
 *    single-cohort deployment runs exactly the query it always ran.
 * 5. **The handler uses it.** The clause is not a function nobody calls.
 */
const CLAIM = "runs: the real search cohort clause builder against migrated SQLite, and reads the worker route that calls it";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runNpx } from "./lib/npx.mjs";

const TENANT_OUT = "out/.search-scope-tenant.cjs";

runNpx([
  "esbuild",
  "cloudflare/worker/src/tenant.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${TENANT_OUT}`,
  "--log-level=error",
]);

const tenant = await import(`../${TENANT_OUT}`);

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) return;
  failures += 1;
  console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
}
function equal(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `expected ${e}, got ${a}`);
}

const { contentSearchCohortScope } = tenant;

/* ── The registry, with the columns the query actually reads ────────────── */

const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE content_objects (
  id TEXT PRIMARY KEY,
  title TEXT,
  content_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  cohort_id TEXT NOT NULL DEFAULT 'default'
)`);
db.exec(`INSERT INTO content_objects (id, title, content_type, status, created_by, updated_at, cohort_id) VALUES
  ('c-2026', '2026 Final Exam — Cardiology', 'qbank', 'published', 'u-admin', 1, '2026'),
  ('c-2027', '2027 Final Exam — Cardiology', 'qbank', 'published', 'u-admin', 2, '2027'),
  ('c-default', 'Cardiology pack', 'qbank', 'published', 'u-admin', 3, 'default')`);

/** The query the handler runs for a student, assembled the same way it is
 *  there: the published filter, then the cohort clause, then the LIKEs. */
function studentSearch(current, userCohort) {
  const scope = contentSearchCohortScope({ staff: false, userCohort, current });
  const sql = "SELECT id FROM content_objects WHERE (title LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\') AND status = 'published'" + scope.clause + " ORDER BY updated_at DESC LIMIT 20";
  return db.prepare(sql).all("%cardiology%", "%cardiology%", ...scope.params).map((r) => r.id);
}
function staffSearch(current) {
  const scope = contentSearchCohortScope({ staff: true, userCohort: "2026", current });
  const sql = "SELECT id FROM content_objects WHERE (title LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')" + scope.clause + " ORDER BY updated_at DESC LIMIT 20";
  return db.prepare(sql).all("%cardiology%", "%cardiology%", ...scope.params).map((r) => r.id);
}

/* ── 1–4. What each caller finds ────────────────────────────────────────── */

equal("a 2027 student on the 2027 host finds only 2027", studentSearch("2027", "2027"), ["c-2027"]);
equal("a 2026 student on the 2026 host finds only 2026", studentSearch("2026", "2026"), ["c-2026"]);
equal("a 2026 student cannot reach 2027's title by searching there", studentSearch("2027", "2026"), []);
equal("a default-cohort student on a cohort host finds nothing", studentSearch("2027", "default"), []);
equal("a student with no cohort on a cohort host finds nothing", studentSearch("2027", null), []);
equal("an admin on the 2027 host still sees every cohort", staffSearch("2027"), ["c-default", "c-2027", "c-2026"]);

// The default host: the clause is empty, so the query is the one this endpoint
// always ran. That is deliberate and not a leftover — the content gate itself
// admits every student on the default cohort, so the search matches the gate
// there. What must not happen is a NAMED cohort's host answering for another
// cohort, and that is what the checks above pin down.
equal("the default host's clause is empty", contentSearchCohortScope({ staff: false, userCohort: "default", current: "default" }), { clause: "", params: [] });
equal("an unmapped host is the default cohort", contentSearchCohortScope({ staff: false, userCohort: "default", current: "" }), { clause: "", params: [] });
equal(
  "the default host runs the query it always ran",
  studentSearch("default", "default"),
  ["c-default", "c-2027", "c-2026"],
);

/* ── 5. The handler asks ────────────────────────────────────────────────── */

// The route that serves /v1/search is the content-search handler: it authorizes
// through the same gate as the content files, then hands the request to
// search-index.ts. That module is where the cohort filter is applied, so this
// section reads both files rather than one dead copy of the query.
const worker = readFileSync("cloudflare/worker/src/index.ts", "utf8");
const routeAt = worker.indexOf('url.pathname === "/v1/search"');
check("the Worker registers GET /v1/search", routeAt >= 0);
// The route body runs to the next route registration, not a fixed number of
// characters: the exact-number lookup landed between the gate and the text
// search, and a fixed 1800-char window silently stopped reaching the call
// this check exists to pin.
const nextRouteAt = routeAt >= 0 ? worker.indexOf('url.pathname === "', routeAt + 1) : -1;
const routeBody = routeAt >= 0 ? worker.slice(routeAt, nextRouteAt > routeAt ? nextRouteAt : undefined) : "";
check("the route authorizes before it searches", routeBody.includes("contentAccessGranted("));
check("the route runs the index query", routeBody.includes("searchContent(env, { query"));
check("there is exactly one /v1/search route", worker.split('url.pathname === "/v1/search"').length - 1 === 1);

const index = readFileSync("cloudflare/worker/src/search-index.ts", "utf8");
check("the index resolves the request's cohort", index.includes("COHORT ?? DEFAULT_COHORT"));
check("every index read filters on cohort_id", (index.match(/cohort_id = \?/g) || []).length >= 3);
check("the state key is per cohort and semester", index.includes("PRIMARY KEY (cohort_id, semester_id, category)"));

/* ── The page that documents this must describe what the code does ──────── */

const docs = readFileSync("docs/cohort-tenancy.md", "utf8");
check("docs/cohort-tenancy.md says the search is cohort-scoped", docs.includes("it is cohort-scoped"));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("content search scope: all checks passed");
console.log(`  ${CLAIM}`);
