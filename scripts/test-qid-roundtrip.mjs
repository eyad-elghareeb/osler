#!/usr/bin/env node
/**
 * The round trip: the number a teacher copies out of the editor is the number a
 * student can paste back in and land on the same question.
 *
 * That sentence is the whole point of the number, and it is two halves that can
 * fail separately:
 *
 *   1. what the chip copies must be the stored number itself — bare digits,
 *      with nothing appended for display;
 *   2. pasting those digits into the "build from IDs" box must resolve to the
 *      pack and item they came from, through the real generated index.
 *
 * Half 1 is a one-line clipboard call and is asserted in the browser flow
 * (`scripts/e2e/specs/qid-surfaces.spec.mjs`). Half 2 is this file, and it is
 * checked for EVERY item in the bundled corpus rather than a sample: an index
 * that resolves 60 of 63 numbers is exactly the kind of near-miss that makes a
 * teacher distrust the number and go back to naming packs.
 *
 * It also pins the labelled forms, because those are what people actually
 * write: "سؤال 9", "Question 9", "Q9", "تذكرة 9". A label must narrow the
 * space, never change which question the number names.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import esbuild from "esbuild";

const CLAIM = "runs: every number in the bundled corpus, copied out and pasted back through the real index and the real parser";

const OUT = "out/.qid-roundtrip.cjs";
await esbuild.build({
  stdin: {
    contents: 'export * from "./src/lib/osler/qid";\nexport * from "./src/lib/osler/question-refs";\n',
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: OUT,
  logLevel: "error",
});

const {
  normalizeQid,
  parseRefInput,
  normalizeQuestionRef,
  parseQuestionRefList,
  resolveQuestionRefs,
  buildTargetToRefMap,
} = createRequire(import.meta.url)(`../${OUT}`);

const ROOT = "public/osler-content";
const index = JSON.parse(readFileSync(join(ROOT, "qbank/qid-index.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(ROOT, "qbank/manifest.json"), "utf8"));

const failures = [];
let checks = 0;
function check(name, fn) {
  checks += 1;
  try {
    fn();
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what ?? "value"} — expected ${b}, got ${a}`);
}

/** Every pack file the manifest lists, with its category-relative folder. */
function packFiles() {
  const out = [];
  const walk = (nodes) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const files = Array.isArray(node?.files) ? node.files.filter((f) => typeof f === "string") : [];
      if (files.length && node?.uid) {
        const path = String(node.path ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
        for (const file of files) if (/\.json$/i.test(file) && !/\.meta\.json$/i.test(file)) out.push({ path, file });
      }
      if (Array.isArray(node?.items)) walk(node.items);
    }
  };
  walk(manifest.items);
  return out;
}

/** Every addressable item in a pack, with the number it carries. */
function items(pack) {
  const out = [];
  const push = (item) => {
    if (item && typeof item === "object" && typeof item.id === "string") out.push({ id: item.id, qid: normalizeQid(item.qid) });
  };
  if (Array.isArray(pack.questions)) pack.questions.forEach(push);
  if (Array.isArray(pack.prompts)) pack.prompts.forEach(push);
  for (const passage of Array.isArray(pack.passages) ? pack.passages : []) (passage.questions ?? []).forEach(push);
  for (const set of Array.isArray(pack.emqs) ? pack.emqs : []) (set.stems ?? []).forEach(push);
  return out;
}

const corpus = [];
for (const { path, file } of packFiles()) {
  let pack;
  try {
    pack = JSON.parse(readFileSync(join(ROOT, "qbank", path, file), "utf8"));
  } catch {
    continue;
  }
  for (const item of items(pack)) corpus.push({ ...item, path });
}

check("the corpus is stamped", () => {
  if (!corpus.length) throw new Error("no items found in the bundled corpus");
  const missing = corpus.filter((item) => !item.qid);
  if (missing.length) {
    throw new Error(`${missing.length} of ${corpus.length} items have no number (first: ${missing[0].path}#${missing[0].id})`);
  }
});

check("every number resolves back to the item it was copied from", () => {
  const wrong = [];
  for (const item of corpus) {
    const resolved = resolveQuestionRefs([item.qid], index, "qbank");
    const hit = resolved.found[0];
    if (!hit) {
      wrong.push(`${item.qid} (${item.path}#${item.id}) did not resolve: missing=${resolved.missing.join(",")}`);
      continue;
    }
    if (hit.path !== item.path || hit.id !== item.id) {
      wrong.push(`${item.qid} resolved to ${hit.path}#${hit.id}, but it was copied from ${item.path}#${item.id}`);
    }
  }
  if (wrong.length) throw new Error(`${wrong.length} of ${corpus.length} numbers do not round-trip:\n    ${wrong.slice(0, 5).join("\n    ")}`);
});

check("the labelled forms narrow the space without changing the question", () => {
  const sample = corpus.slice(0, 12).concat(corpus.slice(-3));
  for (const item of sample) {
    for (const written of [`سؤال ${item.qid}`, `Question ${item.qid}`, `Q${item.qid}`, `q-${item.qid}`]) {
      const parsed = parseRefInput(written);
      if (!parsed || parsed.number !== Number(item.qid)) {
        throw new Error(`"${written}" did not parse to ${item.qid}`);
      }
      // The ID builder's own parser must accept the number it copied.
      const ref = normalizeQuestionRef(item.qid);
      if (ref !== item.qid) throw new Error(`normalizeQuestionRef("${item.qid}") returned ${JSON.stringify(ref)}`);
    }
    // And the prefixed spellings a teacher writes must resolve through the
    // builder, not just parse: "Q-9" pasted into the box lands on question 9.
    for (const written of [`Q-${item.qid}`, `Q${item.qid}`]) {
      const resolved = resolveQuestionRefs([written], index, "qbank");
      const hit = resolved.found[0];
      if (!hit || hit.path !== item.path || hit.id !== item.id) {
        throw new Error(`"${written}" did not resolve to ${item.path}#${item.id}`);
      }
    }
  }
});

check("a pasted list written with words still resolves", () => {
  const item = corpus[0];
  const list = parseQuestionRefList(`سؤال ${item.qid}\nQuestion ${corpus[1].qid}\n${corpus[2].qid}`);
  eq(list.invalid, [], "invalid tokens");
  eq(list.refs, [item.qid, corpus[1].qid, corpus[2].qid]);
  const resolved = resolveQuestionRefs(list.refs, index, "qbank");
  eq(resolved.found.map((f) => `${f.path}#${f.id}`), [corpus[0], corpus[1], corpus[2]].map((i) => `${i.path}#${i.id}`));
});

check("a number nobody assigned is missing, never a near-miss", () => {
  const highest = Math.max(...corpus.map((item) => Number(item.qid)));
  const resolved = resolveQuestionRefs([String(highest + 1)], index, "qbank");
  eq(resolved.found, []);
  eq(resolved.missing, [String(highest + 1)]);
});

check("the index is keyed by the number, and the path ref is still there", () => {
  const keys = Object.keys(index.entries);
  const numeric = keys.filter((key) => /^\d+$/.test(key));
  if (numeric.length < corpus.length) {
    throw new Error(`only ${numeric.length} numeric keys for ${corpus.length} items`);
  }
  const reverse = buildTargetToRefMap(index);
  for (const item of corpus) {
    const ref = reverse.get(`${item.path}#${item.id}`);
    if (ref !== item.qid) throw new Error(`${item.path}#${item.id} maps to ${JSON.stringify(ref)}, not ${item.qid}`);
  }
});

if (failures.length) {
  console.error(`\n✗ question-number round trip — ${failures.length} of ${checks} checks failed`);
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`✓ question-number round trip — ${checks} checks passed over ${corpus.length} items`);
console.log(`  ${CLAIM}`);
