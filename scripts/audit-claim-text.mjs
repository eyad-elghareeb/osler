#!/usr/bin/env node
/**
 * The CLAIM rule, applied to every check in the build chain -
 * `npm run audit:claim-text`.
 *
 * WHAT THIS PROVES: that each script's own sentence does not claim behaviour it
 * cannot observe. Twenty-four `test:*` scripts in this chain read source and
 * execute nothing, and they printed green beside real tests; one of them passed
 * identically on a broken dock and a fixed one, which is how a defect was
 * reported as covered for a day.
 *
 * WHAT IT DOES NOT PROVE: that the source assertion underneath the sentence is a
 * good one. test-panel-dock-sides carried a claim-shaped name for a day while
 * still failing for the wrong reason; fixing that assertion was a separate
 * change. This makes the difference between an audit and a
 * test visible in the output; it does not turn an audit into a test.
 *
 * THE RATCHET: the chain's existing scripts have no claim yet, so a baseline file
 * lists them by path AND carries its own length, so growth fails instead of
 * silently eroding the rule. A script in the baseline is reported and not failed; a
 * script NOT in the baseline that has no claim fails. A baselined script that
 * gains a claim is reported so its entry can be deleted - the list can only
 * shrink, which is the point of a ratchet.
 */
const CLAIM = "runs: the claim rule over every script in the build and prebuild chains";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { verdictFor, BEHAVIOUR_VERBS, NOT_VERBS } from "./lib/claim.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = "scripts/e2e/claim-baseline.json";
const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));

/**
 * Every `node scripts/...` path a chain reaches, following `npm run <name>` into
 * the script it names. Without that expansion the chain looks like a dozen
 * scripts when it is thirty-five, and every check behind an npm alias escapes the
 * rule - which is exactly the hole this rule exists to close.
 */
function scriptsIn(chain, seen = new Set(), depth = 0) {
  const found = [];
  if (depth > 5) return found;
  for (const part of String(chain || "").split("&&")) {
    const piece = part.trim();
    const direct = piece.match(/^node\s+((?:scripts|plugins\/[\w-]+\/scripts)\/[^\s]+\.mjs)/);
    if (direct) {
      if (!found.includes(direct[1])) found.push(direct[1]);
      continue;
    }
    const alias = piece.match(/^npm\s+run\s+([\w:-]+)/);
    if (alias && !seen.has(alias[1])) {
      seen.add(alias[1]);
      for (const nested of scriptsIn(pkg.scripts[alias[1]], seen, depth + 1)) {
        if (!found.includes(nested)) found.push(nested);
      }
    }
  }
  return found;
}

const inBuild = scriptsIn(pkg.scripts.build);
// prebuild itself is the chain runner; the gate list it executes lives in
// prebuild:chain, so that is the chain the claim rule expands. Reading
// pkg.scripts.prebuild here would see only the runner and every gate
// behind it would escape the rule.
const inPrebuild = scriptsIn(pkg.scripts["prebuild:chain"] || pkg.scripts.prebuild);
const all = [...new Set([...inPrebuild, ...inBuild])];

const baselinePath = resolve(ROOT, BASELINE);
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : { pending: [] };
const pendingList = baseline.pending || [];
const pending = new Set(pendingList);

/**
 * THE RATCHET IS A NUMBER, not an intention.
 *
 * "This list can only shrink" is a property of the build only if something fails
 * when it grows - otherwise a new unclaimed script is added to the file instead of
 * being given a claim, and the build stays green while the rule erodes. So the
 * baseline carries its own length as `expectedCount`, and any growth fails with
 * the names of the entries that were added.
 */
const failures = [];
const expectedCount = typeof baseline.expectedCount === "number" ? baseline.expectedCount : null;
if (expectedCount === null) {
  failures.push(`${BASELINE}: expectedCount is missing - the ratchet needs a number to hold it`);
} else if (pendingList.length > expectedCount) {
  const added = pendingList.slice(expectedCount);
  failures.push(
    `${BASELINE}: grew from ${expectedCount} to ${pendingList.length}. A new check needs a CLAIM, not a baseline entry: ${added.join(", ")}`,
  );
} else if (pendingList.length < expectedCount) {
  failures.push(
    `${BASELINE}: shrank from ${expectedCount} to ${pendingList.length} - lower expectedCount to ${pendingList.length} so the ratchet keeps its grip`,
  );
}

const stale = [];
const counts = { source: 0, runs: 0, pending: 0 };

for (const rel of all) {
  const full = resolve(ROOT, rel);
  if (!existsSync(full)) {
    failures.push(`${rel}: in the chain but not on disk`);
    continue;
  }
  const source = readFileSync(full, "utf8");
  const verdict = verdictFor(source);
  const isBaselined = pending.has(rel);

  if (verdict.ok) {
    counts[verdict.kind] += 1;
    if (isBaselined) stale.push(`${rel}: has a claim now, so remove it from ${BASELINE}`);
    continue;
  }
  if (isBaselined) {
    counts.pending += 1;
    continue;
  }
  failures.push(`${rel}: ${verdict.message}`);
}

if (failures.length) {
  console.error("audit:claim-text - FAILED");
  for (const failure of failures.slice(0, 40)) console.error(`  ${failure}`);
  if (failures.length > 40) console.error(`  ... and ${failures.length - 40} more`);
  console.error("");
  console.error("  A check may only claim what it can observe. If it reads files, it says what it");
  console.error("  looked at. If it claims behaviour, it has to execute the thing and say runs:.");
  console.error(`  Behaviour verbs: ${BEHAVIOUR_VERBS.join(", ")}`);
  console.error(`  Deliberately not verbs: ${Object.values(NOT_VERBS).flat().join(", ")}`);
  process.exit(1);
}

if (stale.length) {
  // Not a failure: a claim is the good news. It is a nudge, because a ratchet
  // that is never tightened is a list that becomes permanent.
  console.log(`audit:claim-text - ${stale.length} baselined script(s) now declare a claim:`);
  for (const line of stale.slice(0, 10)) console.log(`  ${line}`);
}

// The two lines this rule exists to make possible: a reader can tell how much of
// the chain executes the thing and how much only reads it.
console.log(`audits: ${counts.source} source invariants`);
console.log(`tests: ${counts.runs} executed`);
console.log(
  `audit:claim-text - ok (${counts.pending} of ${expectedCount ?? pendingList.length} baselined checks still awaiting a claim; the baseline can only shrink)`,
);
console.log(`  claimed over ${all.length} scripts in the build and prebuild chains (${relative(ROOT, baselinePath)})`);
