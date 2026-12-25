#!/usr/bin/env node
/**
 * Pack picker options: `npm run test:pack-picker`.
 *
 * The paid page picks packs instead of typing them, and the Worker judges a
 * pack id exactly (`qbank/a` never matches `qbank/ab`), so the derivation
 * from published keys to pickable ids is the part that must not drift: the
 * first two path segments, `content-files/` stripped, one option per pack
 * however many files it holds, and configured ids that are not in the
 * catalog kept visible so opening the page cannot drop a saved pack.
 */
import { runNpx } from "./lib/npx.mjs";

const CLAIM =
  "runs: packOptionsFromContent and withConfiguredPacks over published-key fixtures, asserting the exact ids the picker offers";
import { createRequire } from "node:module";

const OUT = "out/.pack-picker.cjs";
runNpx([
  "esbuild", "src/lib/osler/pack-options.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT}`, "--log-level=error",
]);
const { packOptionsFromContent, withConfiguredPacks } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const items = [
  { published_r2_key: "content-files/qbank/2026-cardio/questions.json", title: "Cardiology 2026" },
  { published_r2_key: "content-files/qbank/2026-cardio/images/ecg.png", title: null },
  { published_r2_key: "content-files/library/paid-notes/ch1.json", title: "Paid notes" },
  { published_r2_key: "content-files/qbank/2026-cardio-advanced/questions.json", title: null },
  { published_r2_key: null, title: "Draft, not sellable" },
  { published_r2_key: "content-files/qbank", title: "Category only" },
  { published_r2_key: "/library/renal/notes.json", title: null },
];
const options = packOptionsFromContent(items);
eq(options.map((o) => o.id), ["library/paid-notes", "library/renal", "qbank/2026-cardio-advanced", "qbank/2026-cardio"],
  "ids are the first two segments, deduped, sorted by category then label");
eq(options.find((o) => o.id === "qbank/2026-cardio")?.label, "Cardiology 2026", "first title wins");
eq(options.find((o) => o.id === "library/renal")?.label, "renal", "missing title falls back to the pack segment");
eq(options.find((o) => o.id === "qbank/2026-cardio")?.category, "qbank", "category is the first segment");

const merged = withConfiguredPacks(options, ["qbank/2026-cardio", "banks/ent-paid", "", "  ", "banks/ent-paid"]);
eq(merged.map((o) => o.id).filter((id) => id === "banks/ent-paid").length, 1,
  "configured id outside the catalog is kept once");
eq(merged.length, options.length + 1, "known and blank configured ids add nothing");
eq(withConfiguredPacks(options, []), options, "no configured ids returns the catalog untouched");

if (failures.length) {
  console.error(`test:pack-picker FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:pack-picker ok: derivation, dedupe, labels, configured ids kept");
console.log(`  ${CLAIM}`);
