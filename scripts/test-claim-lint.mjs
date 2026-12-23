#!/usr/bin/env node
/**
 * The CLAIM rule's own cases — `npm run test:claim-lint`.
 *
 * A rule that decides what every other check is allowed to claim has to be
 * tested itself, or the next person to refine the verb set breaks it silently and
 * finds out when a behaviour claim passes. These are the acceptance cases the QC
 * round wrote, plus the near-miss verbs that must stay OUT of the set.
 *
 * Every case below is a real shape from this repo: the baseline case is the dock's
 * Escape claim, the false-positive guard is the shape most of the chain's audits
 * have, and the concatenation case is the obvious way somebody would try to dodge
 * the rule.
 *
 * It fails when the rule is broken - proved by deleting a verb from the set and
 * watching this go red - and it fails when the rule is over-tightened, which is
 * the failure mode that gets a lint switched off: "calls", "declared", "matches"
 * and "passes" are all legitimate in a source claim and must keep passing.
 */
import { verdictFor, BEHAVIOUR_VERBS, NOT_VERBS } from "./lib/claim.mjs";

const CLAIM = "runs: the claim rule over its own corpus, and the ratchet over its own count";

/**
 * The corpus below is source text handed to the rule, so it has to spell the
 * marker the rule looks for. Written literally, this file's own cases read as
 * this file's own CLAIM - audit:claim-text picked the first one up and failed
 * this script for a claim it never made, which is the audit working: a fixture
 * that looks like an assignment is indistinguishable from one. The marker is
 * therefore assembled, so the only `const CLAIM =` in this file is the line
 * above, and each case still reaches the rule as the real thing.
 */
const sample = (expr) => "const CLAIM" + " = " + expr;

const failures = [];
const eq = (actual, expected, label) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

/** [label, source, expected ok, expected matched verb] */
const cases = [
  // ── must go red ──
  ["the baseline behaviour claim", sample('"source: the panel closes on Escape";'), false, "closes"],
  ["a capitalised verb mid-sentence", sample('"source: Escape Closes the dock";'), false, "closes"],
  ["a verb inside a template with a placeholder", sample('`source: the dock closes when ${key} is pressed`;'), false, "closes"],
  ["a claim split by concatenation", sample('"source: the dock cl" + "oses";'), false, "closes"],
  ["no claim at all", "// this check says nothing about itself", false, null],
  ["two claims, one dirty", sample('"source: the handler is declared once";\n' + "const CLAIM" + ' = "source: the panel closes";'), false, "closes"],
  ["a claim that is not a literal", sample("someFunction();"), false, null],
  ["a claim with no prefix", sample('"the panel closes on Escape";'), false, null],
  // An under-claim: the script imports the app's own module and calls it, so it
  // executes rather than reads. test-admin-cohort-control was exactly this -
  // eight cases through cohortAnswerFor, one of them the real defect, labelled
  // source: - and the pass line looked fine either way.
  [
    "a source: claim on a script that runs the app's code",
    sample('"source: the cohort control reads the pathname";') + '\nimport { cohortAnswerFor } from "@/lib/osler/cohort-answer";\ncohortAnswerFor(1);',
    false,
    null,
  ],

  // ── must stay green ──
  ["the false-positive guard: a source fact", sample('"source: the handler is declared exactly once";'), true, null],
  ["calls is not a behaviour verb", sample('"source: the effect registers a keydown listener and calls onClose()";'), true, null],
  ["any runs: claim", sample('"runs: the panel closes on Escape";'), true, null],
  [
    "a runs: claim on a script that runs the app's code",
    sample('"runs: the cohort control answers for this screen";') + '\nimport { cohortAnswerFor } from "@/lib/osler/cohort-answer";\ncohortAnswerFor(1);',
    true,
    null,
  ],
  ["a source claim about a selector", sample('"source: the modal selector is [role=dialog][aria-modal=true]";'), true, null],
];

for (const [label, source, expectedOk, expectedVerb] of cases) {
  const verdict = verdictFor(source);
  eq(verdict.ok, expectedOk, label);
  if (expectedVerb) eq(verdict.verb, expectedVerb, `${label} (verb)`);
}

/**
 * The honest gap, pinned as documentation rather than left implicit: a behaviour
 * verb that is not in the closed set passes the rule, and that is a limit of the
 * approach a reviewer has to cover. If one of these ever starts failing, the set
 * grew and somebody should say why.
 */
for (const verb of ["dismisses", "tears", "lands", "settles"]) {
  const verdict = verdictFor(sample(`"source: the panel ${verb} on Escape";`));
  eq(verdict.ok, true, `"${verb}" is a documented gap and must not be silently enforced`);
}

/**
 * And the opposite: the verbs that must never be added to the set. "calls",
 * "declared", "exists" and "matches" are what half the chain's audits legitimately
 * say, so adding them would fail a hundred scripts for nothing.
 */
for (const verb of ["calls", "declared", "exists", "exported", "imported", "defined", "matches", "passes", "contains", "guards", "supports", "keeps"]) {
  eq(BEHAVIOUR_VERBS.includes(verb), false, `"${verb}" must not be a behaviour verb`);
}
for (const verb of Object.values(NOT_VERBS).flat()) {
  eq(BEHAVIOUR_VERBS.includes(verb), false, `"${verb}" is recorded as deliberately excluded and must stay out`);
}

// A rule that matches nothing is not a rule: if the set empties, every behaviour
// claim passes and this file would still be green without the two loops above.
if (BEHAVIOUR_VERBS.length < 30) failures.push(`the behaviour verb set has shrunk to ${BEHAVIOUR_VERBS.length} - it is a closed set, not an editable one`);

if (failures.length) {
  console.error("test:claim-lint - FAILED");
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(`test:claim-lint - ok (${cases.length} cases, ${BEHAVIOUR_VERBS.length} behaviour verbs, ${Object.values(NOT_VERBS).flat().length} deliberately excluded)`);
