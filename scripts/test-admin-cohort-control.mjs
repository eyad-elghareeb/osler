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
 *   it shows what the last read answered for, and says so when the Worker
 *   reports nothing.
 *
 * Plus the two things that make those rules real rather than decorative: the
 * selection is only sent to the reads that honour it, and the Worker echoes the
 * header at one dispatch point and exposes it to the browser.
 */
import { readFileSync } from "node:fs";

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

/* ── 3. It shows the answer, not the request ──────────────────────────────── */
check(control.includes("onCohortEcho") && control.includes("data-cohort-answer"),
  "the control must render the cohort the read answered for");
check(control.includes("admin.cohort.answerUnknown"),
  "with no echo the control must say it was not reported, not repeat the selection");
check(/const answeredLabel =/.test(control) && /data-cohort-answer[^>]*>\s*\{answeredLabel\}/.test(control),
  "the rendered answer must be the echo-derived label, not the selection");
check(control.includes("admin.cohort.answerAll") && control.includes("admin.cohort.answerInstance"),
  "the control must distinguish all-cohorts from no-cohort-dimension");
check(control.includes('answered === ALL') && control.includes('answered === "instance"'),
  "the echo values must be interpreted, not shown raw");

/* ── 4. The selection only reaches the reads that honour it ───────────────── */
check(cohortModule.includes("COHORT_SCOPED_READS = /^\\/v1\\/admin\\/(question-banks|qbank-analysis|content|users|invites|exams)"),
  "only the reads that honour the parameter may receive the cohort selection");
check(!/\|stats\||\|audit\||\|health\|/.test(cohortModule),
  "a read that ignores the parameter must not be given the selection");
check(/const requested = withCohortSelection\(path, selection\);/.test(transport),
  "the selection must be applied to the request path, once");
check(/recordCohortEcho\(path, res\.headers\.get\("x-osler-cohort"\)\)/.test(transport),
  "every admin response's echo must be recorded");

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
console.log("test:admin-cohort-control — default is the server's cohort, selection is in the URL, answer is rendered, param reaches only the scoped reads");
