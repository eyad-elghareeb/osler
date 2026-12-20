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
 */
import { readFileSync } from "node:fs";

const INDEX = "cloudflare/worker/src/index.ts";
const CLASSIFICATION = "cloudflare/worker/src/admin-cohort.ts";

const index = readFileSync(INDEX, "utf8");
const classification = readFileSync(CLASSIFICATION, "utf8");

/** Admin GET paths the dispatcher knows, from its own source. */
const paths = new Set();
for (const m of index.matchAll(/request\.method === "GET"[^\n]*?path(?:\.startsWith\()? ===? "(\/v1\/admin[^"]*)"/g)) paths.add(m[1]);
for (const m of index.matchAll(/path(?:\.startsWith\()? ===? "(\/v1\/admin[^"]*)"[^\n]*request\.method === "GET"/g)) paths.add(m[1]);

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

const covered = (path) => [...prefixes].some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
const missing = [...paths].filter((path) => !covered(path)).sort();

if (missing.length) {
  console.error("audit:admin-cohort - admin reads with no cohort classification:");
  for (const path of missing) console.error(`  · ${path}`);
  console.error(`Add each to SCOPED_/CROSS_COHORT_/HOST_COHORT_/INSTANCE_ADMIN_READS in ${CLASSIFICATION}.`);
  process.exit(1);
}

console.log(`audit:admin-cohort - ${paths.size} admin reads classified across ${prefixes.size} prefixes`);
