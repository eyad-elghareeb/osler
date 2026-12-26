#!/usr/bin/env node
/**
 * Every admin read states which cohort it answers for - `npm run audit:admin-cohort`.
 *
 * The panel renders the cohort the worker echoes back (see
 * cloudflare/worker/src/admin-cohort.ts). That only stays honest while every
 * admin GET route is classified there: an unclassified route still answers, and
 * the echo would default to "instance" - a screen quietly claiming it has no
 * cohort dimension when it may well have one. So a new admin read has to say
 * what it answers for, in the file where that answer is defined.
 *
 * Source-level, like the rest of this repo's guards: it reads the dispatcher's
 * own path strings, so it cannot drift from the routes it is checking.
 *
 * A NOTE FOR WHOEVER PROVES THIS NEXT: a mutation has to be a route that does
 * not exist yet. Inserting a path that is already classified - say
 * /v1/admin/billing/plans - passes, correctly, and teaches nothing; the first
 * attempt at widening this scan did exactly that and briefly looked like a
 * guard that could not fail. Use a name no list contains, and check it is
 * reported before you trust the pass.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const WORKER = "cloudflare/worker/src";
const CLASSIFICATION = `${WORKER}/admin-cohort.ts`;

const classification = readFileSync(CLASSIFICATION, "utf8");

/**
 * Every module the dispatcher can route from, not just index.ts.
 *
 * This read index.ts alone until the analytics handlers moved into
 * analytics.ts, at which point the audit went on reporting a number while
 * seeing eleven fewer reads - and a guard that silently sees fewer routes than
 * it did yesterday is worse than no guard, because the number still looks like
 * coverage. The same was already true of exams.ts, question-banks.ts,
 * qbank-analysis.ts and ai.ts, which had never been scanned at all.
 */
function modules(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) modules(full, acc);
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) acc.push(full);
  }
  return acc;
}

/** Admin reads, from the modules' own source: literal routes and prefix branches. */
const paths = new Set();
for (const file of modules(WORKER)) {
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(/request\.method === "GET"[^\n]*?path(?:\.startsWith\()? ===? "(\/v1\/admin[^"]*)"/g)) paths.add(m[1]);
  for (const m of src.matchAll(/path(?:\.startsWith\()? ===? "(\/v1\/admin[^"]*)"[^\n]*request\.method === "GET"/g)) paths.add(m[1]);
  // A prefix branch is one dispatch point for a family of reads: if the family
  // is classified, every read inside it answers for that cohort.
  for (const m of src.matchAll(/path\.startsWith\("(\/v1\/admin[^"]*)"\)/g)) paths.add(m[1]);
  // The same family dispatch spelled through the segment-boundary helper
  // (shared/path.ts): a branch that moved to `pathUnder` is still a dispatch
  // point, and this audit must not go blind to it for having been fixed.
  for (const m of src.matchAll(/pathUnder\(path, "(\/v1\/admin[^"]*)"\)/g)) paths.add(m[1]);
}

/** The prefixes the classification declares, from its own source. */
const prefixes = new Set();
for (const name of ["SCOPED_ADMIN_READS", "CROSS_COHORT_ADMIN_READS", "HOST_COHORT_ADMIN_READS", "INSTANCE_ADMIN_READS"]) {
  const block = new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const;`).exec(classification);
  if (!block) {
    console.error(`audit:admin-cohort - ${name} is missing from ${CLASSIFICATION}`);
    process.exit(1);
  }
  for (const m of block[1].matchAll(/"(\/v1\/admin[^"]*)"/g)) prefixes.add(m[1]);
}

/**
 * Coverage, in the direction each kind of entry needs.
 *
 * A literal route is covered when a classification prefix contains it. A
 * prefix BRANCH (`path.startsWith("/v1/admin/search")`) is a family dispatch
 * point: it is covered when the classification knows a read inside that
 * family - the branch itself is not a route and can never equal a prefix. Both
 * directions matter: without the second, every family branch would read as
 * unclassified; without the first, a new literal route outside every known
 * family would pass.
 */
const covered = (path) => {
  const p = path.endsWith("/") ? path.slice(0, -1) : path;
  return [...prefixes].some((prefix) => p === prefix || p.startsWith(`${prefix}/`) || prefix.startsWith(`${p}/`));
};
const missing = [...paths].filter((path) => !covered(path)).sort();

if (missing.length) {
  console.error("audit:admin-cohort - admin reads with no cohort classification:");
  for (const path of missing) console.error(`  · ${path}`);
  console.error(`Add each to SCOPED_/CROSS_COHORT_/HOST_COHORT_/INSTANCE_ADMIN_READS in ${CLASSIFICATION}.`);
  process.exit(1);
}

console.log(
  `audit:admin-cohort - ${paths.size} admin dispatch points (literal routes and prefix families) classified across ${prefixes.size} prefixes, read from ${modules(WORKER).length} worker modules`,
);
