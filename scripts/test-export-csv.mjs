#!/usr/bin/env node
/**
 * Advanced-export CSV cells: `npm run test:export-csv`.
 *
 * The question text in this spreadsheet is author/import-controlled, and the
 * file lands in an admin's Excel/Sheets. The worker's exam CSV escape
 * (exams.ts csvEscape) already treats a leading space/tab before = + - @ as a
 * formula; the client formatter only guarded the bare first character and
 * left `-` alone entirely, so ` =2+2` and `-2+2` exported as live formulas.
 * The two escapes must agree.
 */
const CLAIM = "runs: csvCell from the advanced-export formatter over formula-leading and ordinary cells";
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/components/osler/admin/export/csv.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.export-csv.cjs",
  "--log-level=error",
]);

runNpx([
  "esbuild",
  "plugins/anki/src/text-export.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--alias:@plugins=./plugins",
  "--outfile=out/.anki-text-export.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { csvCell } = requireBundle("../out/.export-csv.cjs");
const { ankiDeckName } = requireBundle("../out/.anki-text-export.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};

for (const formula of ["=2+2", "+2+2", "-2+2", "@SUM(A1:A9)", "|2+2", "%2+2", " =2+2", "  -2+2", "\v=2+2", "\f+2+2", "\u00A0-2+2", "\uFEFF|2+2"]) {
  eq(csvCell(formula), `'${formula}`, `formula cell ${JSON.stringify(formula)} is inert`);
}
// A CR/LF/tab-leading cell is also quoted (line break / tab separator);
// the apostrophe still has to be the first character inside the quotes.
eq(csvCell("\r@SUM(A1:A9)"), "\"'\r@SUM(A1:A9)\"", "CR-leading formula cell is inert");
eq(csvCell("\n@SUM(A1:A9)"), "\"'\n@SUM(A1:A9)\"", "LF-leading formula cell is inert");
eq(csvCell("\t=2+2"), "\"'\t=2+2\"", "tab-leading formula cell is inert and quoted");
// Semicolon is the list separator in other Excel locales: unquoted,
// `a;=2+2` would split into a second, live formula cell there.
eq(csvCell("a;=2+2"), '"a;=2+2"', "semicolon cell is quoted, no separator split");
eq(csvCell("a\t=2+2"), '"a\t=2+2"', "tab cell is quoted, no separator split");
// Ordinary clinical text is untouched, and quoting still works.
eq(csvCell("-5 mmHg"), "'-5 mmHg", "leading minus is text, not a formula (apostrophe is Excel's text marker)");
eq(csvCell("What is 2+2?"), "What is 2+2?", "plain stem untouched");
eq(csvCell('a,"b"'), '"a,""b"""', "comma/quote quoting");
eq(csvCell(""), "", "empty cell");

// The Anki TSV #deck: directive is one line of a line-structured file and
// the deck title is authored content: a newline in it must not end the
// directive and pose as further directives or card rows.
eq(ankiDeckName("Anatomy"), "Anatomy", "ordinary deck title survives");
eq(ankiDeckName("Anatomy\n#notetype:Basic"), "Anatomy #notetype:Basic", "newline cannot inject a directive");
eq(ankiDeckName("A\r\nB\tC"), "A B C", "CR/LF/tab collapse to one line");
eq(ankiDeckName("A::B"), "A-B", "deck separator stays out of the name");
eq(ankiDeckName("\n\n"), "Osler", "blank title falls back");

if (failures.length) {
  console.error(`test:export-csv FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log("test:export-csv ok");
