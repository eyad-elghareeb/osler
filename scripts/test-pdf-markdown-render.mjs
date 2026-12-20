#!/usr/bin/env node
/**
 * Markdown font choice and Arabic line joining: `npm run test:pdf-markdown-render`.
 *
 * `pdf/markdown-render.ts` picks the face for every inline run and joins an
 * Arabic line into one drawable string. Both are silent on the page: a named
 * weight asked for a style it is not registered in prints emphasis in the body
 * face on some lines only, and an Arabic conjunction left flush against a Latin
 * acronym reads as part of it ("CRP وWBC" comes back described as "WBCg CRP").
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

// The module under test reads the shared font map from `pdf/fonts`, so the
// bundle entry re-exports both from one graph: two separate bundles would give
// `resolveFonts` a different copy of the map than the one `fontFor` reads.
mkdirSync("out", { recursive: true });
writeFileSync("out/.pdf-markdown-render-entry.mjs", [
  'export { fontFor, joinArabicLine, tableGeom, tableDividers } from "../src/lib/osler/pdf/markdown-render";',
  'export { F, resolveFonts } from "../src/lib/osler/pdf/fonts";',
  "",
].join("\n"));

runNpx([
  "esbuild", "out/.pdf-markdown-render-entry.mjs", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src", "--outfile=out/.pdf-markdown-render.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { fontFor, joinArabicLine, tableGeom, tableDividers, F, resolveFonts } = requireBundle("../out/.pdf-markdown-render.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const run = (text, style = {}) => ({ text, style: { bold: false, italic: false, code: false, strike: false, ...style } });

// --- the default font map (no webfonts registered) -------------------------
eq(fontFor(run("body"), false), { font: "times", style: "normal" }, "latin body text uses the serif body face");
eq(fontFor(run("body", { italic: true }), false), { font: "times", style: "italic" }, "italics keep their own face");
eq(fontFor(run("body", { bold: true }), false), { font: "helvetica", style: "bold" }, "emphasis uses the sans face and the bold style");
eq(fontFor(run("body", { bold: true, italic: true }), false), { font: "helvetica", style: "bolditalic" }, "and bold italic asks for both");
eq(fontFor(run("code", { code: true }), false), { font: "courier", style: "normal" }, "inline code is monospaced");
eq(fontFor(run("code", { code: true, bold: true }), false), { font: "courier", style: "bold" }, "bold code keeps the bold weight");

// Arabic has one family: emphasis is a weight of it, never the Latin faces.
eq(fontFor(run("حمى"), true), { font: "Cairo", style: "normal" }, "arabic body text uses the arabic face");
eq(fontFor(run("حمى", { bold: true }), true), { font: "Cairo", style: "bold" }, "arabic emphasis is the bold weight of it");
eq(fontFor(run("حمى", { bold: true, italic: true }), true), { font: "Cairo", style: "bold" }, "and arabic has no italic face");
eq(fontFor(run("code", { code: true }), true), { font: "courier", style: "normal" }, "code stays monospaced inside arabic text");

// --- once the webfonts are registered --------------------------------------
// The emphasis face becomes a NAMED weight ("Poppins-Medium"), which jsPDF only
// ever registers in the normal style: asking it for bold logs a lookup failure
// and silently falls back to whichever face was selected before, so emphasis
// printed in the body face on some lines only.
eq(F.Bb, "helvetica", "before registration the emphasis face is the core sans family");
resolveFonts({ getFontList: () => ({ Poppins: {}, "Poppins-Medium": {}, Lora: {}, Cairo: {} }) }, "serif");
eq(F.Bb, "Poppins-Medium", "a registered named weight becomes the emphasis face");
eq(fontFor(run("body", { bold: true }), false), { font: "Poppins-Medium", style: "normal" }, "bold emphasis asks the named weight for its normal style");
eq(fontFor(run("body", { bold: true, italic: true }), false), { font: "Poppins-Medium", style: "normal" }, "and bold italic does the same");
eq(fontFor(run("body"), false), { font: "Lora", style: "normal" }, "the serif body face is the registered serif");
eq(fontFor(run("body", { italic: true }), false), { font: "Lora", style: "italic" }, "and italics stay italic");

// --- joining an Arabic line ------------------------------------------------
eq(joinArabicLine([{ text: "CRP" }, { text: "و" }, { text: "WBC" }]), "CRP و WBC",
  "a Latin acronym and an Arabic conjunction are separated on both sides");
eq(joinArabicLine([{ text: "حمى" }, { text: "وسعال" }]), "حمىوسعال",
  "two Arabic runs are not separated");
eq(joinArabicLine([{ text: "CRP " }, { text: "وWBC" }]), "CRP وWBC",
  "an existing space is not doubled");
eq(joinArabicLine([{ text: "CRP" }, { text: "WBC" }]), "CRPWBC",
  "two Latin runs are left alone");
eq(joinArabicLine([{ text: "حمى" }, { text: " منذ" }]), "حمى منذ",
  "a run that already starts with a space keeps just that space");
eq(joinArabicLine([{ text: "only" }]), "only", "a single run passes through");
eq(joinArabicLine([]), "", "no runs join to nothing");

// --- table columns ---------------------------------------------------------
// A column is never narrower than its widest single word. Scaling each column's
// widest cell to the box instead gave the label column of an Item/Detail model
// answer a few millimetres: "Pathogenesis" is one word, a word cannot wrap, so
// it printed straight through the detail text beside it.
const stubPdf = () => ({
  doc: { setFont: () => {}, setFontSize: () => {}, getTextWidth: (text) => text.length * 0.5 },
});
const tableStyle = { size: 9, color: [], indent: 0, lineFactor: 1.3, gap: 0 };
const geometry = (block, maxW) => tableGeom(stubPdf(), block, maxW, tableStyle);
const sumOf = (values) => values.reduce((a, b) => a + b, 0);
const close = (a, b) => Math.abs(a - b) < 1e-6;

const LABELS = ["Definition", "Incidence", "Etiology", "Pathogenesis", "Pathology/Gross", "C/P", "Investigations", "DD"];
const DETAIL = [
  "Condition characterized by painless heavy bleeding, after a short period of amenorrhea with absence of CL.",
  "Period of amenorrhea: chronic anovulation and hyperestrogenia, so the endometrium grows until it becomes",
  "hyperplastic and then sheds. Painless heavy bleeding: the hyperplastic endometrium keeps growing until it",
  "cannot be controlled by estrogen, and the endometrium sheds. Ovaries: large and multicystic, no CL, and the",
  "ovarian cyst is lined by granulosa cells.",
].join(" ");
// Two of those sentences: the longest cell a real model-answer table holds.
const DETAIL_LONG = `${DETAIL} ${DETAIL}`;
const modelAnswer = { kind: "table", header: ["Item", "Detail"], rows: LABELS.map((label) => [label, DETAIL_LONG]) };
// The stub measures half a millimetre per character, so the widest label is 15 characters.
const widestLabel = Math.max(...LABELS.map((label) => label.length * 0.5));

for (const maxW of [170, 90, 60]) {
  const geom = geometry(modelAnswer, maxW);
  ok(geom.widths[0] >= widestLabel,
    `at ${maxW}mm the label column holds its longest label (${geom.widths[0].toFixed(1)}mm for ${widestLabel}mm of text)`);
  ok(close(sumOf(geom.widths), maxW), `at ${maxW}mm the columns still fill the table`);
  ok(geom.widths[1] > geom.widths[0], `at ${maxW}mm the paragraph column keeps the detail`);
  eq(geom.headerRows, 1, `at ${maxW}mm the two-word header still fits one line`);
}
// A box narrower than the words themselves still gets a table exactly its width.
const cramped = geometry(modelAnswer, 12);
ok(close(sumOf(cramped.widths), 12), "a box narrower than the labels still gets a table exactly its width");
ok(cramped.widths.every((w) => w > 0), "and every column keeps a share of it");
// Two columns of equally long text share the spare room evenly.
const even = geometry({ kind: "table", header: ["A", "B"], rows: [[DETAIL, DETAIL]] }, 120);
ok(Math.abs(even.widths[0] - even.widths[1]) < 1e-6, "two equally long columns come out equal");
ok(close(sumOf(even.widths), 120), "and fill the table");

// --- column dividers -------------------------------------------------------
// A divider is the left edge of the column to its right. Drawn from the left in
// an Arabic table it lands in the middle of the detail column, which is what
// happened as soon as the label column was wide enough to read.
const WIDTHS = [26, 120, 30];
const X = 40;
const MAX_W = 186;
eq(tableDividers(WIDTHS, X, MAX_W, false), [66, 186],
  "a left-to-right table divides where each column ends, measured from the left");
eq(tableDividers(WIDTHS, X, MAX_W, true), [200, 80],
  "a right-to-left table divides where each column ends, measured from the right edge");
ok(tableDividers(WIDTHS, X, MAX_W, true)[0] !== X + WIDTHS[0],
  "a right-to-left table does not put its first divider at x + widths[0]");
eq(tableDividers([MAX_W], X, MAX_W, true), [], "a single column has no divider");
eq(tableDividers(WIDTHS, X, MAX_W, false).length, WIDTHS.length - 1,
  "there is one divider fewer than there are columns");
// The last divider in either direction is the far edge of the last column.
eq(tableDividers([90, 96], X, MAX_W, false).at(-1), X + 90,
  "a left-to-right table's last divider is the edge of its last column");
eq(tableDividers([90, 96], X, MAX_W, true).at(-1), X + MAX_W - 90,
  "a right-to-left table's last divider is the edge of its last column too");

if (failures.length) {
  console.error(`test:pdf-markdown-render - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:pdf-markdown-render - ok");
