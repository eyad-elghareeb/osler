#!/usr/bin/env node
/**
 * The cohort parameter narrows five admin lists and nothing else -
 * `npm run test:admin-cohort-scope`.
 *
 * The rule that makes the control safe to ship: with no `?cohort=`, a global
 * actor's reads return exactly what they returned before the parameter
 * existed, and a scoped actor's reads are confined to their batches by
 * `actor.filterFor` / `actor.pairFilterFor` (staff-scope.ts) — the parameter can only narrow. The
 * people list spells the same selection through `actor.usersFilterFor`,
 * which scopes by live membership (`user_cohorts`, `left_at IS NULL`) as
 * well as the home column, so a second membership lists there too.
 * The scope helper is unit-tested for that; what this checks is that each
 * handler actually puts the clause in its query and binds it, and that no
 * student-facing query was given one by accident - a predicate on a student's
 * list would be a worse bug than the one this work fixes.
 */
import { readFileSync } from "node:fs";
import { readWorkerSources } from "./worker-sources.mjs";

const INDEX = "cloudflare/worker/src/index.ts"; // kept for messages; the text comes from the whole tree
const EXAMS = "cloudflare/worker/src/exams.ts";
const index = readWorkerSources();
const exams = readFileSync(EXAMS, "utf8");
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

/** The route handler's own text: from its marker to the next route
 *  handler (capped), so validation added above the scope cannot push
 *  the scope out of a fixed window — and a neighbouring handler's
 *  scope cannot answer for this one. */
function handler(source, marker) {
  // The last occurrence: an "exams are not configured" early return repeats the
  // same route line above the real handler.
  const at = source.lastIndexOf(marker);
  if (at === -1) return null;
  const rest = source.slice(at + marker.length, at + 8000);
  const next = rest.search(/\n\s*if \((?:request\.method|path ===|pathUnder\()/);
  return source.slice(at, next === -1 ? at + 8000 : at + marker.length + next);
}

const READS = [
  { name: "content list", source: index, marker: 'if (request.method === "GET" && path === "/v1/admin/content") {', column: "co.cohort_id", binds: "...cohort.params" },
  { name: "content pending", source: index, marker: 'if (request.method === "GET" && path === "/v1/admin/content/pending") {', column: "co.cohort_id", binds: "...cohort.params" },
  { name: "invites", source: index, marker: 'if (path === "/v1/admin/invites" && request.method === "GET") {', column: "cohort_id", binds: "...cohort.params" },
  { name: "users", source: index, marker: 'if (request.method === "GET" && path === "/v1/admin/users") {', column: "users.cohort_id", binds: "actor.usersFilterFor", people: true },
  { name: "exams", source: exams, marker: 'if (request.method === "GET" && path === "/v1/admin/exams") {', column: "e.cohort_id", binds: "...cohort.params" },
];

for (const read of READS) {
  const block = handler(read.source, read.marker);
  if (!block) {
    failures.push(`${read.name}: handler not found - update this guard`);
    continue;
  }
  if (read.people) {
    // People scope by membership, not a cohort column: the handler must ask
    // usersFilterFor, and staff-scope must spell the live-membership EXISTS.
    check(/actor\.usersFilterFor\(/.test(block),
      `${read.name}: must scope through actor.usersFilterFor (live membership, not only ${read.column})`);
    const staffScope = readFileSync("cloudflare/worker/src/staff-scope.ts", "utf8");
    check(/EXISTS \(SELECT 1 FROM user_cohorts uc WHERE uc\.user_id = users\.id/.test(staffScope)
      && /uc\.left_at IS NULL/.test(staffScope),
      `${read.name}: usersFilterFor must check a live user_cohorts membership (left_at IS NULL)`);
  } else {
    check(new RegExp(`(?:adminCohortScope|actor\\.(?:pairF|f)ilterFor)\\([\\s\\S]{0,200}?"${read.column.replace(".", "\\.")}"`).test(block),
      `${read.name}: must scope on ${read.column} through adminCohortScope/actor.filterFor/actor.pairFilterFor`);
  }
  check(block.includes(read.binds),
    `${read.name}: must bind the scope's params (${read.binds})`);
  // users hands the whole scope to the pure builder, which is where the clause
  // is applied (and where its own test pins it).
  const appliesClause = read.name === "users"
    ? /cohort\.clause/.test(readFileSync("cloudflare/worker/src/admin-users.ts", "utf8"))
    : /cohort\.clause/.test(block);
  check(appliesClause, `${read.name}: must put the scope's clause in its query`);
}

/* ── No student-facing query grew a cohort parameter ──────────────────────── */
// The student exam list scopes to the SESSION user's cohort and must keep doing
// exactly that: a request parameter must never widen or narrow a student's view.
const studentList = exams.slice(
  exams.indexOf("WHERE e.status IN ('active','closed')"),
  exams.indexOf("WHERE e.status IN ('active','closed')") + 400,
);
check(studentList.length > 0, "the student exam list query moved; update this guard");
check(!/adminCohortScope|searchParams\.get\("cohort"\)/.test(studentList),
  "the student exam list must not read the admin cohort parameter");
check(/session\.user\.cohort_id/.test(studentList),
  "the student exam list must keep scoping to the session user's cohort");

// The public search and the content read paths are not admin lists; a cohort
// parameter reaching them would change what a student sees.
for (const path of ['path === "/v1/search"', 'path.startsWith("/v1/content") {']) {
  const at = index.indexOf(path.split(" {")[0]);
  if (at === -1) continue;
  const block = index.slice(at, at + 1200);
  check(!block.includes('searchParams.get("cohort")'),
    `${path} must not read the admin cohort parameter`);
}

if (failures.length) {
  console.error("test:admin-cohort-scope - the narrowing reads drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`test:admin-cohort-scope - ${READS.length} admin lists narrow on the parameter, no student path reads it`);
