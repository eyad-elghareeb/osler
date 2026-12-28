#!/usr/bin/env node
/**
 * The cohort control cannot claim a scope the server did not apply -
 * `npm run test:admin-cohort-control`.
 *
 * Source-level, like the rest of this repo's frontend guards. Each assertion is
 * one of the three rules the control exists to keep:
 *
 *   it starts on the cohort the server reports, never on "all";
 *   the selection lives in the URL, so a link keeps its filter;
 *   it carries what the last read answered for in the trigger's title (no
 *   visible label beside the dropdown - the owner hid it), and says so when
 *   the Worker reports nothing.
 *
 * Plus the two things that make those rules real rather than decorative: the
 * selection is only sent to the reads that honour it, and the Worker echoes the
 * header at one dispatch point and exposes it to the browser.
 */
/**
 * source: the cohort control's default, its URL-carried selection and its
 * answered-label wiring are matched in the control's source, and
 * cohortAnswerFor is executed over the eight cases below.
 */
// `runs:`, not `source:`: this check executes the app's own cohortAnswerFor over
// eight cases, one of them the exact defect. Calling app code is executing, and
// the rule now refuses a source: claim on a script that does it - the pass line
// looked identical either way, which is why the rule is a lint rather than a
// thing to remember.
const CLAIM =
  "runs: cohortAnswerFor over eight cases, and the cohort control's default, selection and answered-label wiring as source facts";
import { readFileSync, mkdtempSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CONTROL = "src/components/osler/admin/cohort-control.tsx";
const API = "src/components/osler/admin/admin-api.ts";
const TRANSPORT = "src/components/osler/admin/admin-api/transport.ts";
const COHORT = "src/components/osler/admin/admin-api/cohort.ts";
const WORKER = "cloudflare/worker/src/index.ts";
const HTTP = "cloudflare/worker/src/http.ts";
const CLASSIFICATION = "cloudflare/worker/src/admin-cohort.ts";

const read = (p) => readFileSync(p, "utf8");
const control = read(CONTROL);
const api = read(API);
const transport = read(TRANSPORT);
const cohortModule = read(COHORT);
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

/* ── 1. Default is the server's cohort, never "all" ───────────────────────── */
check(/cohortSelectionFromSearch\(.*?\)\s*\?\?\s*state\.current/.test(control),
  "the control must default to the cohort the server reports (state.current)");
check(!/\?\?\s*(ALL|"all")/.test(control),
  'the control must never fall back to "all" - that changes what every admin sees on the day it ships');
check(/cohorts\.length < 2\)\s*return null/.test(control),
  "a single-cohort instance must render no control at all");

/* ── 2. The selection lives in the URL ────────────────────────────────────── */
check(control.includes("useSearchParams") && control.includes("usePathname"),
  "the selection must come from the URL");
check(/router\.replace\(query \? `\$\{pathname\}\?\$\{query\}` : pathname/.test(control),
  "choosing a cohort must write it back to the URL without dropping other params");
check(/params\.set\("cohort", next\)/.test(control),
  "choosing a cohort must set the cohort param");
check(/params\.delete\("cohort"\)/.test(control),
  "choosing the server's own cohort must drop the param, so the default stays implicit");

/* ── 3. It carries the answer, not the request ────────────────────────────── */
check(control.includes("onCohortEcho") && !control.includes("data-cohort-answer"),
  "the answered-for label must not render visibly beside the dropdown (owner hid it); the echo still feeds the title");
check(control.includes("admin.cohort.answerUnknown"),
  "with no echo the control must say it was not reported, not repeat the selection");
check(/const answeredLabel =/.test(control) && /title=\{`[^`]*admin\.cohort\.answered[^`]*answeredLabel/.test(control),
  "the title's answer must be the echo-derived label, not the selection");
check(control.includes("admin.cohort.answerAll") && control.includes("admin.cohort.answerInstance"),
  "the control must distinguish all-cohorts from no-cohort-dimension");
check(control.includes('answered === ALL') && control.includes('answered === "instance"'),
  "the echo values must be interpreted, not shown raw");

/* ── 4. The selection only reaches the reads that honour it ───────────────── */
check(cohortModule.includes("COHORT_SCOPED_READS = /^\\/v1\\/admin\\/(question-banks|qbank-analysis|content|users|invites|exams)"),
  "only the reads that honour the parameter may receive the cohort selection");
check(!/\|stats\||\|audit\||\|health\|/.test(cohortModule),
  "a read that ignores the parameter must not be given the selection");
check(/const requested = withCohortSelection\(path, selection, method\);/.test(transport),
  "the selection must be applied to the request path, once");
check(/recordCohortEcho\(path, res\.headers\.get\("x-osler-cohort"\),/.test(transport),
  "every admin response's echo must be recorded, with the page it was made on");
// The page is the fact the label needs; an echo recorded without it reads as
// "another screen's answer" everywhere, which is the defect this file now also
// asserts behaviourally below.
check(/window\.location\.pathname/.test(transport),
  "the echo must record the page the read was made on, not only the API path");
check(/cohortAnswerFor\(echo, pathname\)/.test(control),
  "the control must decide whose answer it is through cohortAnswerFor, not by comparing the API path");

/* ── 6. The label decision, executed ──────────────────────────────────────── */
// Source matching cannot see whether the control says "another screen's
// answer" about its own read, so the decision is bundled and run: the two
// facts are separate, and this is the assertion that keeps them so.
const outfile = join(mkdtempSync(join(tmpdir(), "cohort-echo-")), "cohort.mjs");
await build({
  entryPoints: [join(ROOT, COHORT)],
  bundle: true,
  format: "esm",
  outfile,
  logLevel: "silent",
});
const { cohortAnswerFor, withCohortSelection } = await import(pathToFileURL(outfile).href);
const echo = (page, cohort = "cohort-a") => ({ path: "/v1/admin/users", page, cohort, at: 1 });
const labelCases = [
  ["its own read on the same screen answers with that cohort", echo("/admin/users"), "/admin/users", "cohort-a"],
  ["a nested route counts as the same screen", echo("/admin/users/123"), "/admin/users", "cohort-a"],
  ["a trailing slash on either side is the same screen", echo("/admin/users/"), "/admin/users", "cohort-a"],
  ["a read made on another screen is not this screen's answer", echo("/admin/exams"), "/admin/users", null],
  ["an echo with no page recorded cannot be claimed", echo(null), "/admin/users", null],
  ["no echo at all is not this screen's answer", null, "/admin/users", null],
  ["the server answering all is reachable", echo("/admin/users", "all"), "/admin/users", "all"],
  ["the server answering instance is reachable", echo("/admin/users", "instance"), "/admin/users", "instance"],
];
for (const [label, e, pathname, expected] of labelCases) {
  const actual = cohortAnswerFor(e, pathname);
  check(actual === expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/* ── 6b. Mutations never carry the all-view; a specific selection names the workspace ── */
const selectionCases = [
  ["read carries all", withCohortSelection("/v1/admin/content", "all", "GET"), "/v1/admin/content?cohort=all"],
  ["mutation strips selected all", withCohortSelection("/v1/admin/content", "all", "POST"), "/v1/admin/content"],
  ["mutation strips an all already in the path", withCohortSelection("/v1/admin/content?cohort=all&x=1", null, "POST"), "/v1/admin/content?x=1"],
  ["mutation carries a specific workspace", withCohortSelection("/v1/admin/content", "batch-62", "POST"), "/v1/admin/content?cohort=batch-62"],
  ["authoring mutation carries a specific workspace", withCohortSelection("/v1/admin/curriculum", "batch-62", "PUT"), "/v1/admin/curriculum?cohort=batch-62"],
  ["instance mutation carries no selection", withCohortSelection("/v1/admin/config", "batch-62", "PUT"), "/v1/admin/config"],
  ["read on an unscoped route carries nothing", withCohortSelection("/v1/admin/config", "all", "GET"), "/v1/admin/config"],
];
for (const [label, actual, expected] of selectionCases) {
  check(actual === expected, `${label}: expected ${expected}, got ${actual}`);
}

/* ── 5. The Worker echoes it, once, and the browser can read it ───────────── */
check(read(WORKER).includes("adminResponse.headers.set(COHORT_ECHO_HEADER"),
  "the admin dispatch must stamp the echo header");
check(/x-osler-cohort/.test(read(HTTP)),
  "the echo header must be exposed for cross-origin reads");
check(read(CLASSIFICATION).includes('"/v1/admin/cohorts"'),
  "the cohorts route itself must be classified");

if (failures.length) {
  console.error("test:admin-cohort-control — the control drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log("test:admin-cohort-control — default is the server's cohort, selection is in the URL, answer rides in the title with no visible label, param reaches only the scoped reads");
