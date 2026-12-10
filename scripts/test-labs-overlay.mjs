#!/usr/bin/env node
/**
 * Lab reference overlay: `npm run test:labs-overlay`.
 *
 * `src/lib/osler/labs.ts` ships the built-in reference ranges and merges an
 * instance's `public/osler-content/labs/labs.json` over them. That file is
 * operator-edited content the app never validates, so `mergeLabsFile` is the
 * only thing standing between a bad overlay and the panel: a rename, a removal,
 * a unit swap, a disabled tab. It had no test.
 *
 * The multi-tab cases pin the bug fixed alongside this test: the merge removed
 * a disabled category from the very array it was iterating, so every category
 * after a disabled one was skipped - its edits silently dropped, and its own
 * `enabled: false` ignored.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.labs.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/labs.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const L = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};
const names = (items) => items.map((i) => i.name);
const find = (items, name) => items.find((i) => i.name === name);

/* ── built-in set ──────────────────────────────────────────────────── */

const CATS = ["chem", "hem", "abg", "coag", "other"];
eq(Object.keys(L.DEFAULT_LABS), CATS, "the built-in set covers the five categories");
for (const cat of CATS) {
  ok(L.DEFAULT_LABS[cat].length > 0, `${cat} ships built-in rows`);
  for (const item of L.DEFAULT_LABS[cat]) {
    ok(typeof item.name === "string" && item.name.trim().length > 0, `${cat}: every row has a name`);
    ok(typeof item.range === "string" && item.range.trim().length > 0, `${cat}: ${item.name} has a range`);
    ok(typeof item.note === "string", `${cat}: ${item.name} has a note field`);
    if (item.units) {
      ok(item.units.length > 1, `${cat}: ${item.name} only carries a switcher when there is something to switch to`);
      for (const u of item.units) {
        ok(typeof u.label === "string" && u.label.trim().length > 0, `${cat}: ${item.name} unit labels are filled`);
        ok(typeof u.range === "string" && u.range.trim().length > 0, `${cat}: ${item.name} unit ranges are filled`);
      }
    }
  }
}

/* ── a file that does nothing ──────────────────────────────────────── */

const plain = L.mergeLabsFile(null);
eq(plain.categories, CATS, "no overlay keeps every tab");
eq(names(plain.labs.chem), names(L.DEFAULT_LABS.chem), "no overlay keeps the built-in rows");
eq(plain.labels, {}, "no overlay sets no labels");

const empty = L.mergeLabsFile({});
eq(empty.categories, CATS, "an empty overlay keeps every tab");
eq(names(empty.labs.coag), names(L.DEFAULT_LABS.coag), "an empty overlay keeps the built-in rows");

ok(plain.labs.chem[0] !== L.DEFAULT_LABS.chem[0], "the result never aliases a built-in row");
plain.labs.chem[0].range = "mutated";
eq(L.DEFAULT_LABS.chem[0].range.startsWith("135"), true, "mutating a merged row cannot reach the built-in defaults");
eq(L.mergeLabsFile({}).labs.chem[0].range, L.DEFAULT_LABS.chem[0].range, "a second merge still sees clean defaults");

const withUnits = L.mergeLabsFile({}).labs.chem[0];
ok(!withUnits.units || withUnits.units[0] !== L.DEFAULT_LABS.chem[0].units[0], "unit rows are copied too, not shared");

/* ── labels ────────────────────────────────────────────────────────── */

eq(L.mergeLabsFile({ labels: { chem: "  Chemistry  " } }).labels, { chem: "Chemistry" }, "labels are trimmed");
eq(L.mergeLabsFile({ labels: { chem: "   " } }).labels, {}, "a blank label is ignored");
eq(L.mergeLabsFile({ labels: { nope: "X" } }).labels, {}, "a label for an unknown category is ignored");
eq(L.mergeLabsFile({ labels: { chem: 7 } }).labels, {}, "a non-string label is ignored");

/* ── editing rows ──────────────────────────────────────────────────── */

const renamed = L.mergeLabsFile({ categories: { chem: { items: [{ name: "Sodium (Na)", range: "136–146 mEq/L" }] } } });
eq(find(renamed.labs.chem, "Sodium (Na)").range, "136–146 mEq/L", "an existing row takes the file's range");
eq(names(renamed.labs.chem)[0], "Sodium (Na)", "editing a row keeps its position");
eq(find(renamed.labs.chem, "Sodium (Na)").note, L.DEFAULT_LABS.chem[0].note, "a field the file omits keeps the built-in value");

const added = L.mergeLabsFile({ categories: { chem: { items: [{ name: "Ceruloplasmin", range: "20–60 mg/dL", note: "Wilson disease." }] } } });
eq(names(added.labs.chem).at(-1), "Ceruloplasmin", "a new row is appended");
eq(added.labs.chem.length, L.DEFAULT_LABS.chem.length + 1, "a new row does not replace anything");
eq(find(added.labs.chem, "Ceruloplasmin").note, "Wilson disease.", "a new row keeps its note");

const blank = L.mergeLabsFile({ categories: { chem: { items: [{ name: "  Ceruloplasmin  ", range: "1–2" }] } } });
eq(blank.labs.chem.at(-1).name, "Ceruloplasmin", "a new row's name is trimmed");
eq(blank.labs.chem.at(-1).note, "", "a new row without a note starts empty");

const removed = L.mergeLabsFile({ categories: { chem: { items: [{ name: "Sodium (Na)", remove: true }] } } });
eq(names(removed.labs.chem).includes("Sodium (Na)"), false, "remove drops the row");
eq(removed.labs.chem.length, L.DEFAULT_LABS.chem.length - 1, "remove drops exactly one row");
eq(L.mergeLabsFile({ categories: { chem: { items: [{ name: "Not a row", remove: true }] } } }).labs.chem.length, L.DEFAULT_LABS.chem.length, "removing a row that does not exist is a no-op");

const bad = L.mergeLabsFile({
  categories: {
    chem: {
      items: [
        { name: "" },
        { name: "   " },
        { range: "1–2" },
        "nope",
        null,
        { name: "Kept", range: "1–2" },
      ],
    },
  },
});
eq(names(bad.labs.chem).at(-1), "Kept", "only entries with a usable name are merged");
eq(bad.labs.chem.length, L.DEFAULT_LABS.chem.length + 1, "malformed entries are dropped, not merged as blanks");

eq(L.mergeLabsFile({ categories: { chem: { items: "nope" } } }).labs.chem.length, L.DEFAULT_LABS.chem.length, "a non-array items field is ignored");
eq(L.mergeLabsFile({ categories: { nope: { items: [{ name: "X" }] } } }).categories, CATS, "an unknown category in the file is ignored");

/* ── units ─────────────────────────────────────────────────────────── */

const units = L.mergeLabsFile({
  categories: { chem: { items: [{ name: "Creatinine (Cr)", units: [{ label: "mg/dL", range: "0.7–1.3 mg/dL" }, { label: "µmol/L", range: "62–115 µmol/L" }] }] } },
});
eq(units.labs.chem.find((i) => i.name === "Creatinine (Cr)").units.length, 2, "a full unit pair replaces the built-in one");
eq(units.labs.chem.find((i) => i.name === "Creatinine (Cr)").units[0].range, "0.7–1.3 mg/dL", "the file's units are kept in order");

const keptUnits = L.mergeLabsFile({ categories: { chem: { items: [{ name: "Creatinine (Cr)", range: "0.7–1.3 mg/dL" }] } } });
eq(keptUnits.labs.chem.find((i) => i.name === "Creatinine (Cr)").units.length, L.DEFAULT_LABS.chem.find((i) => i.name === "Creatinine (Cr)").units.length, "omitting units keeps the built-in switcher");

const singleUnit = L.mergeLabsFile({ categories: { chem: { items: [{ name: "Creatinine (Cr)", units: [{ label: "mg/dL", range: "0.7–1.3 mg/dL" }] }] } } });
ok(!singleUnit.labs.chem.find((i) => i.name === "Creatinine (Cr)").units || singleUnit.labs.chem.find((i) => i.name === "Creatinine (Cr)").units.length > 1, "a one-unit list is not a switcher (never a single-option switcher)");

const junkUnits = L.mergeLabsFile({ categories: { chem: { items: [{ name: "Creatinine (Cr)", units: [{ label: "x" }, { range: "y" }, null] }] } } });
eq(junkUnits.labs.chem.find((i) => i.name === "Creatinine (Cr)").units.length, L.DEFAULT_LABS.chem.find((i) => i.name === "Creatinine (Cr)").units.length, "malformed unit rows fall back to the built-in units");

/* ── tabs ──────────────────────────────────────────────────────────── */

eq(L.mergeLabsFile({ categories: { other: { enabled: false } } }).categories, ["chem", "hem", "abg", "coag"], "a disabled category loses its tab");
eq(L.mergeLabsFile({ categories: { other: { enabled: true } } }).categories, CATS, "an explicitly enabled category keeps its tab");
eq(L.mergeLabsFile({ categories: { chem: { enabled: false } } }).labs.chem.length, L.DEFAULT_LABS.chem.length, "disabling a tab keeps its rows in the data");

// Two disabled tabs in a row, with edits behind them: the second one must be
// honoured and the edits after it must still land.
const twoOff = L.mergeLabsFile({
  categories: {
    chem: { enabled: false },
    hem: { enabled: false },
    abg: { items: [{ name: "Lactate (new)", range: "0.5–1.0 mmol/L" }] },
  },
});
eq(twoOff.categories, ["abg", "coag", "other"], "consecutive disabled tabs are both dropped");
eq(names(twoOff.labs.abg).at(-1), "Lactate (new)", "edits to a category after a disabled one still land");

const offThenEdit = L.mergeLabsFile({
  categories: {
    chem: { enabled: false },
    hem: { items: [{ name: "Retic (overlay)", range: "0.5–2.5%" }] },
  },
});
eq(offThenEdit.categories, ["hem", "abg", "coag", "other"], "the tab after a disabled one keeps its tab");
eq(names(offThenEdit.labs.hem).at(-1), "Retic (overlay)", "the tab after a disabled one still takes its edits");

const everyTabOff = L.mergeLabsFile({ categories: Object.fromEntries(CATS.map((c) => [c, { enabled: false }])) });
eq(everyTabOff.categories, CATS, "a file that disables every tab is treated as malformed");
eq(names(everyTabOff.labs.chem), names(L.DEFAULT_LABS.chem), "and the built-in rows stand");

/* ── result ────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\nlabs-overlay: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("labs-overlay: all assertions passed");
