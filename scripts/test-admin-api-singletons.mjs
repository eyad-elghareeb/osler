#!/usr/bin/env node
/**
 * The admin API's singletons are singletons - `npm run test:admin-api-singletons`.
 *
 * These things in this client must exist exactly once, and none of them
 * fails when a second copy appears:
 *
 *   AdminApiError      every `instanceof` check silently stops matching, and
 *                      each error message degrades to the generic text;
 *   inflightGets       concurrent identical reads stop sharing a fetch - more
 *                      traffic, same answers, nothing reported;
 *   the upload parts   a second part size, attempt count, concurrency or
 *                      bounded-loop helper runs a different upload shape
 *                      against the same endpoint, and nothing says so.
 *
 * So this checks both halves: each is declared once across the set, and the
 * consumers import it rather than holding a copy. The second half is what
 * catches a future "small local copy for this module", which is how all of
 * these go wrong.
 *
 * It also pins the dedupe key. The cohort selection is applied on the way out,
 * so a key built from the path alone would let a request for one cohort join an
 * in-flight request for another and receive the wrong rows with no error.
 *
 * Review r8 wired this into prebuild: unwatched, its withCohortSelection
 * signature check went stale when that function gained a method parameter,
 * and its header still named the cohort echo store deleted in the same round.
 */
const CLAIM =
  "source: declarations of the admin API singletons across src/components/osler/admin, their consumers' imports, and the dedupe-key and selection signatures in transport/cohort as written";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = "src/components/osler/admin";
const TRANSPORT = `${ROOT}/admin-api/transport.ts`;
const COHORT = `${ROOT}/admin-api/cohort.ts`;
const failures = [];

/** Every .ts/.tsx under the admin tree, minus tests. */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry) && !/\.test\./.test(entry)) out.push(full);
  }
  return out;
}
const files = walk(ROOT);
const source = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));

/** Declarations of a name, across the set. */
function declarations(name) {
  const pattern = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:class|const|let|function)\\s+${name}\\b`, "gm");
  const found = [];
  for (const [file, text] of source) {
    const count = (text.match(pattern) ?? []).length;
    for (let i = 0; i < count; i++) found.push(file);
  }
  return found;
}

const SINGLETONS = [
  { name: "AdminApiError", home: TRANSPORT },
  { name: "inflightGets", home: TRANSPORT },
  { name: "getApiBase", home: TRANSPORT },
  // Moved with the upload and loop plumbing: one part size, one attempt count,
  // one concurrency, one bounded-loop helper. A second copy would run a
  // different upload shape against the same endpoint and nothing would say so.
  { name: "MULTIPART_PART_BYTES", home: TRANSPORT },
  { name: "MULTIPART_PART_ATTEMPTS", home: TRANSPORT },
  { name: "MULTIPART_CONCURRENCY", home: TRANSPORT },
  { name: "loopBoundedRun", home: TRANSPORT },
];

for (const { name, home } of SINGLETONS) {
  const where = declarations(name);
  if (where.length !== 1) {
    failures.push(`${name} must be declared exactly once, found ${where.length}: ${where.join(", ") || "nowhere"}`);
  } else if (where[0] !== home) {
    failures.push(`${name} belongs in ${home}, found in ${where[0]}`);
  }
}

/* ── Consumers import it; nobody holds a copy ─────────────────────────────── */
for (const [file, text] of source) {
  if (file === TRANSPORT || file === COHORT) continue;
  // A second class with the same name is the copy that breaks instanceof.
  if (/class\s+AdminApiError\b/.test(text)) failures.push(`${file} declares its own AdminApiError`);
  // A local re-export would let a consumer import a path that looks the same.
  if (/export\s*\{\s*AdminApiError\s*\}/.test(text)) failures.push(`${file} re-exports AdminApiError; import it from ${TRANSPORT}`);
  if (/\bnew Map<[^>]*Promise<unknown>>\(\)/.test(text)) failures.push(`${file} looks like a second in-flight map`);
  // Anyone who constructs the error must have imported it.
  if (/new AdminApiError\(/.test(text) && !/from "@\/components\/osler\/admin\/admin-api\/transport"/.test(text) && !/from "\.\/transport"/.test(text)) {
    failures.push(`${file} constructs AdminApiError without importing it from the transport`);
  }
}

/* ── The dedupe key carries the cohort selection ──────────────────────────── */
const transport = source.get(TRANSPORT) ?? "";
if (!/const key = `\$\{path\}\|\$\{selection \?\? ""\}`/.test(transport)) {
  failures.push("the in-flight key must include the cohort selection, or two cohorts share one fetch");
}
if (!/reqInner<T>\(path, method, body, contentType, selection\)/.test(transport)) {
  failures.push("the selection must be passed into the request, not re-read from the window inside it");
}
if (!/export function withCohortSelection\(path: string, selected: string \| null, method: string = "GET"\)/.test(source.get(COHORT) ?? "")) {
  failures.push("withCohortSelection must take the selection rather than reading the URL itself, so the key and the request agree");
}

if (failures.length) {
  console.error("test:admin-api-singletons — the admin API's singletons drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`test:admin-api-singletons — ${SINGLETONS.length} singletons declared once and imported, dedupe key carries the cohort`);
console.log(CLAIM);
