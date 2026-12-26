#!/usr/bin/env node
/**
 * Question references: `npm run test:question-refs`.
 *
 * `src/lib/osler/question-refs.ts` is the single place that decides what a
 * question ID looks like, and `question-ref-index.ts` is the single place that
 * turns one into a pack + item. The QBank "Build from IDs" panel trusts both,
 * so the paste rules and the resolution rules are pinned here:
 *
 *   - the separators people actually paste (newlines, commas, semicolons, tabs)
 *   - list bullets and "1)" numbering copied out of a document
 *   - a trailing full stop or comma on the last id of a line
 *   - duplicate ids, and two spellings that name the same question
 *   - tokens that are not ids at all, which must be reported, not dropped
 *
 * The parser is the swap point for the site-wide ID format, so a failure here
 * after a format change is expected to be a test update, not a bug.
 */
import { createRequire } from "node:module";
import esbuild from "esbuild";

const CLAIM = "runs: the paste rules and the resolver through the real question-refs module, bundled with esbuild the way the card bundles it";

const OUT = "out/.question-refs.cjs";
await esbuild.build({
  stdin: {
    contents: 'export * from "./src/lib/osler/question-refs";\n',
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: OUT,
  logLevel: "error",
});

const { parseQuestionRefList, normalizeQuestionRef, resolveQuestionRefs, buildTargetToRefMap } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* ── normalize ─────────────────────────────────────────────────────── */

eq(normalizeQuestionRef("  q-7k3m9x "), "Q-7K3M9X", "lowercase and padding normalize to one form");
eq(normalizeQuestionRef("12-0042."), "12-0042", "a trailing full stop is paste noise");
eq(normalizeQuestionRef("12-0042,"), "12-0042", "a trailing comma is paste noise");
eq(normalizeQuestionRef('"Q-7K3M9X"'), "Q-7K3M9X", "surrounding quotes are stripped");
eq(normalizeQuestionRef("`Q-7K3M9X`"), "Q-7K3M9X", "backticks are stripped");
eq(normalizeQuestionRef("cardiology/acute-coronary#q-ac-001"), "CARDIOLOGY/ACUTE-CORONARY#Q-AC-001", "a path-qualified ref keeps its shape");
eq(normalizeQuestionRef("١٠٤٢"), "1042", "Arabic-Indic digits fold to the same reference");
eq(normalizeQuestionRef("hello world"), null, "an inner space is not an id");
eq(normalizeQuestionRef("abc$%"), null, "a symbol outside the alphabet is not an id");
eq(normalizeQuestionRef(""), null, "empty is not an id");
eq(normalizeQuestionRef("   "), null, "whitespace only is not an id");
eq(normalizeQuestionRef("-"), null, "a lone separator is not an id");
eq(normalizeQuestionRef("x".repeat(65)), null, "over-long input is rejected");

/* ── parse: separators and paste noise ─────────────────────────────── */

eq(parseQuestionRefList("12-0042\n12-0043\n12-0044").refs, ["12-0042", "12-0043", "12-0044"], "newlines split");
eq(parseQuestionRefList("12-0042, 12-0043,12-0044").refs, ["12-0042", "12-0043", "12-0044"], "commas split");
eq(parseQuestionRefList("12-0042 12-0043\t12-0044").refs, ["12-0042", "12-0043", "12-0044"], "spaces and tabs split");
eq(parseQuestionRefList("12-0042; 12-0043").refs, ["12-0042", "12-0043"], "semicolons split");
eq(
  parseQuestionRefList("١٠٤٢، ١٠٤٣؛ سؤال ١٠٤٤").refs,
  ["1042", "1043", "1044"],
  "an Arabic paste splits on Arabic punctuation and folds its digits",
);
eq(
  parseQuestionRefList("1042\n١٠٤٢").duplicates,
  ["1042"],
  "the Arabic spelling of a pasted id is a duplicate, not a second question",
);
eq(
  parseQuestionRefList("- 12-0042\n- 12-0043\n1) 12-0044\n2. 12-0045").refs,
  ["12-0042", "12-0043", "12-0044", "12-0045"],
  "list bullets and numbering are stripped",
);
eq(parseQuestionRefList("12-0042,\n12-0043.").refs, ["12-0042", "12-0043"], "line-final punctuation is stripped");
eq(parseQuestionRefList("").refs, [], "empty paste parses to nothing");
eq(parseQuestionRefList("\n ,  \n").refs, [], "separators only parse to nothing");

/* ── parse: duplicates and invalid tokens ──────────────────────────── */

const dup = parseQuestionRefList("12-0042\n12-0043\n12-0042");
eq(dup.refs, ["12-0042", "12-0043"], "duplicates collapse to the first position");
eq(dup.duplicates, ["12-0042"], "duplicates are reported");

const dupCase = parseQuestionRefList("q-7k3m9x\nQ-7K3M9X");
eq(dupCase.refs, ["Q-7K3M9X"], "case-different duplicates collapse");
eq(dupCase.duplicates, ["Q-7K3M9X"], "case-different duplicates are reported");

const bad = parseQuestionRefList("12-0042\nbad$id\n12-0043");
ok(bad.refs.includes("12-0042") && bad.refs.includes("12-0043"), "valid ids survive an invalid neighbour");
ok(bad.invalid.length > 0, "an unparseable token is reported, not dropped silently");

// A word is a well-formed token in the current format: it is reported as NOT
// FOUND by the resolver rather than rejected here, so a pasted list of ids and
// stray words still resolves every id.
const words = parseQuestionRefList("12-0042 not an id");
eq(words.refs, ["12-0042", "NOT", "AN", "ID"], "plain words parse and let the index decide");

/* ── resolve ───────────────────────────────────────────────────────── */

const index = {
  version: 1,
  entries: {
    "12-0042": ["cardiology/acute-coronary", "q-ac-001"],
    "12-0043": ["cardiology/acute-coronary", "q-ac-002"],
    "12-0044": ["ent/mock-01", "q-e-001"],
    "CARDIOLOGY/ACUTE-CORONARY#Q-AC-001": ["cardiology/acute-coronary", "q-ac-001"],
  },
};

const resolved = resolveQuestionRefs(["12-0042", "12-0043"], index);
eq(resolved.found.map((f) => f.id), ["q-ac-001", "q-ac-002"], "refs resolve to their items");
eq(resolved.found[0].path, "cardiology/acute-coronary", "the pack path comes back with the item");
eq(resolved.missing, [], "no missing refs when every id exists");

const missing = resolveQuestionRefs(["12-0042", "99-9999"], index);
eq(missing.missing, ["99-9999"], "an unknown id is reported as missing, never invented");
eq(missing.found.length, 1, "the rest of the list still resolves");

const sameTarget = resolveQuestionRefs(["12-0042", "cardiology/acute-coronary#q-ac-001"], index);
eq(sameTarget.found.length, 1, "two spellings of one question resolve once");
eq(sameTarget.duplicates, ["CARDIOLOGY/ACUTE-CORONARY#Q-AC-001"], "the second spelling is reported as a duplicate");

const order = resolveQuestionRefs(["12-0044", "12-0042"], index);
eq(order.found.map((f) => f.ref), ["12-0044", "12-0042"], "paste order is preserved");

const numbered = { version: 1, entries: { "1042": ["cardiology/acute-coronary", "q-ac-001"] } };
eq(resolveQuestionRefs(["Q-1042"], numbered).found.map((f) => f.id), ["q-ac-001"], "a pasted Q-1042 resolves against the bare-number key");
eq(resolveQuestionRefs(["Q1042"], numbered).found.map((f) => f.id), ["q-ac-001"], "a pasted Q1042 resolves the same way");
eq(resolveQuestionRefs(["T-1042"], numbered).missing, ["T-1042"], "a ticket number never resolves to a question");

const emptyIndex = resolveQuestionRefs(["12-0042"], { version: 1, entries: {} });
eq(emptyIndex.found.length, 0, "an empty index resolves nothing");
eq(emptyIndex.missing, ["12-0042"], "and says so instead of failing");

/* ── reverse lookup (the ticket path) ──────────────────────────────── */

const reverse = buildTargetToRefMap(index);
eq(reverse.get("cardiology/acute-coronary#q-ac-001"), "12-0042", "a stored id beats the path alias for the same item");
eq(reverse.get("ent/mock-01#q-e-001"), "12-0044", "every item gets a reverse entry");
const aliasOnly = buildTargetToRefMap({ version: 1, entries: { "ENT/MOCK-01#Q-E-001": ["ent/mock-01", "q-e-001"] } });
eq(aliasOnly.get("ent/mock-01#q-e-001"), "ENT/MOCK-01#Q-E-001", "an item with no id yet still reverse-resolves to its alias");

/* ── report ────────────────────────────────────────────────────────── */

// The index loader's deadline, bundled from the real module: the property that
// matters is that the card ALWAYS leaves loading, including when the fetch never
// settles. A race cannot promise that - on 2026-12-21 the card sat in "Checking
// IDs..." past twenty-five seconds - so this drives the loader with a promise
// that never resolves and asserts the deadline settles it, once.
await esbuild.build({
  stdin: {
    contents: 'export { loadIndexWithin } from "./src/lib/osler/question-ref-index";\n',
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: "out/.question-ref-index.cjs",
  logLevel: "error",
});
const { loadIndexWithin } = createRequire(import.meta.url)("../out/.question-ref-index.cjs");

{
  const calls = [];
  const cancel = loadIndexWithin(() => new Promise(() => {}), 25, (index) => calls.push(index));
  await new Promise((resolve) => setTimeout(resolve, 120));
  cancel();
  eq(calls.length, 1, "a fetch that never settles still reaches the deadline, exactly once");
  eq(calls[0], null, "the deadline reports could-not-check rather than a fabricated index");
}
{
  const calls = [];
  const index = { version: 1, entries: {} };
  const cancel = loadIndexWithin(() => Promise.resolve(index), 5_000, (loaded) => calls.push(loaded));
  await new Promise((resolve) => setTimeout(resolve, 60));
  cancel();
  eq(calls.length, 1, "a fetch that answers settles the loader once");
  eq(calls[0] === index, true, "and hands back the index it answered with");
}
{
  const calls = [];
  const cancel = loadIndexWithin(() => Promise.reject(new Error("boom")), 5_000, (loaded) => calls.push(loaded));
  await new Promise((resolve) => setTimeout(resolve, 60));
  cancel();
  eq(calls.length, 1, "a rejected fetch settles the loader once");
  eq(calls[0], null, "and reports could-not-check");
}

if (failures.length > 0) {
  console.error(`\n✗ question-refs: ${failures.length} failure(s)\n`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("✓ question-refs: parse and resolve rules hold");
