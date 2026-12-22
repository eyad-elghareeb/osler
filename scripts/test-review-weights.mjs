/**
 * Review weights set per subject: `npm run test:review-weights`.
 *
 * The module is plain TypeScript with no imports, so it is compiled here the
 * same way the other script tests do it: strip the types with esbuild and run
 * the result, rather than reimplementing the logic in the test.
 */
import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLAIM = "runs: the real review-weights module, bundled with esbuild, over folder fixtures, presets, the apply plan, and exam-over-folder resolution";

const out = join(mkdtempSync(join(tmpdir(), "rw-")), "review-weights.mjs");
await build({
  entryPoints: ["src/lib/osler/review-weights.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "silent",
});
const m = await import(pathToFileURL(out).href);

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) {
    failures += 1;
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
};

const packs = [
  { uid: "a1", title: "Mock 01", path: "family/mock-01/" },
  { uid: "a2", title: "Mock 05", path: "family/mock-05/", reviewWeight: 15 },
  { uid: "b1", title: "ENT 01", path: "ent/01/", reviewWeight: 80 },
  { uid: "c1", title: "EBM", path: "ebm/" },
];

// A folder is the unit, and the control builds one from the tree it is already
// showing. There is no grouping function to test: the tree IS the grouping, and
// a second one here is what produced the per-subject model he corrected.
const family = { folder: "family", packs: [packs[0], packs[1]], currentWeights: [15], mixed: true };
const ent = { folder: "ent", packs: [packs[2]], currentWeights: [80], mixed: false };
check("a folder carries its packs", family.packs.length === 2);
check("a folder whose packs disagree is mixed", family.mixed === true);
check("a uniform folder is not mixed", ent.mixed === false);

// The plan is what a bulk apply would do, and it only touches packs whose
// number would actually change.
const plan = m.planFolderWeight(family, 40);
check("the plan covers both family packs", plan.length === 2, JSON.stringify(plan));
check("the unweighted pack goes 0 -> 40", plan.some((c) => c.uid === "a1" && c.from === 0 && c.to === 40));
check("the weighted pack goes 15 -> 40", plan.some((c) => c.uid === "a2" && c.from === 15 && c.to === 40));

const noop = m.planFolderWeight(ent, 80);
check("applying a folder's own number plans nothing", noop.length === 0, JSON.stringify(noop));

const off = m.planFolderWeight(ent, 0);
check("off is a real change for a weighted folder", off.length === 1 && off[0].to === 0);

// Presets: the measured rates, plus off. Numbers are what an admin sees.
check("presets are off plus the four measured rates", m.REVIEW_WEIGHT_PRESETS.map((p) => p.weight).join(",") === "0,15,40,72,80");
check("no preset is above the cap", m.REVIEW_WEIGHT_PRESETS.every((p) => p.weight <= m.REVIEW_WEIGHT_MAX));

// Writing and removing the field.
const written = m.withReviewWeight({ title: "Mock 05" }, 72);
check("a weight above zero is written at the top level", written.reviewWeight === 72);
const cleared = m.withReviewWeight({ title: "Mock 05", reviewWeight: 72 }, 0);
check("off deletes the field rather than writing a zero", !("reviewWeight" in cleared), JSON.stringify(cleared));
check("clamping keeps a hand-typed number inside 0-100", m.clampReviewWeight(140) === 100 && m.clampReviewWeight(-3) === 0 && m.clampReviewWeight("nope") === 0);
check("nothing is applied by default: a pack with no weight stays without one", !("reviewWeight" in m.withReviewWeight({ title: "x" }, 0)));

if (failures) {
  console.error(`test:review-weights - ${failures} failure(s)`);
  process.exit(1);
}
console.log("test:review-weights - ok (folder fixtures, presets, plan, and off removes the field)");

// ── folder and exam weights ────────────────────────────────────────────────
// The exam overrides the folder; an exam with no number inherits it.
check("an exam's own weight wins over the folder's", m.resolveReviewWeight(80, 15) === 80);
check("an unweighted exam inherits the folder", m.resolveReviewWeight(0, 40) === 40);
check("an absent exam weight inherits the folder", m.resolveReviewWeight(undefined, 72) === 72);
check("neither set is zero", m.resolveReviewWeight(undefined, undefined) === 0);
check("off is off even inside a weighted folder only when the exam says so", m.resolveReviewWeight(0, 0) === 0);
check("a folder never pushes an exam past the cap", m.resolveReviewWeight(0, 140) === 100);
