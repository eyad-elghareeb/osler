#!/usr/bin/env node
/**
 * Callout registry and marker parsing: `npm run test:callouts`.
 *
 * `src/lib/osler/callouts.ts` is shared by the article markdown pipeline and
 * the Milkdown editor decorations, so both surfaces paint the same callout
 * classes. A missing alias, a duplicate one, an alias written in the wrong
 * case or a marker the parser rejects is silent: the author writes
 * `> [!warning]` and gets an ordinary blockquote with no styling and no error.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/callouts.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.callouts.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { CALLOUTS, CALLOUT_DEFAULT_TITLES, canonicalCalloutType, parseCalloutMarker } = requireBundle("../out/.callouts.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- registry consistency --------------------------------------------------
const ids = CALLOUTS.map((def) => def.id);
eq(new Set(ids).size, ids.length, "no callout id appears twice");
eq([...ids].sort(), Object.keys(CALLOUT_DEFAULT_TITLES).sort(), "every callout has a default title, and no title belongs to a callout that is gone");
for (const def of CALLOUTS) {
  eq(def.aliases[0], def.id, `the "${def.id}" callout's first alias is its own id`);
  eq(def.aliases.includes(def.id), true, `and "${def.id}" is among its aliases`);
  for (const alias of def.aliases) {
    eq(alias, alias.trim().toLowerCase(), `the alias "${alias}" is lowercase and trimmed, so a lookup can match it`);
  }
}
const allAliases = CALLOUTS.flatMap((def) => def.aliases);
eq(new Set(allAliases).size, allAliases.length, "no alias is claimed by two callouts, which would silently shadow one of them");
eq(CALLOUTS.length >= 15, true, "the registry still carries the Obsidian set plus the medical extensions");
eq(ids.includes("clinical-pearl") && ids.includes("exam-alert") && ids.includes("mnemonic"), true, "including the three Osler-specific ones");

// --- alias lookup ----------------------------------------------------------
for (const def of CALLOUTS) {
  for (const alias of def.aliases) {
    eq(canonicalCalloutType(alias), def.id, `"${alias}" resolves to "${def.id}"`);
  }
}
eq(canonicalCalloutType("WARNING"), "warning", "an alias resolves regardless of case");
eq(canonicalCalloutType("  Hint  "), "tip", "and with surrounding whitespace");
eq(canonicalCalloutType("summary"), "abstract", "an Obsidian alias resolves to its canonical callout");
eq(canonicalCalloutType("pearl"), "clinical-pearl", "and so does a medical one");
for (const value of ["", "   ", "nope", "warnings", "note-", "callout", "toString"]) {
  eq(canonicalCalloutType(value), null, `"${value}" is not a callout`);
}

// --- marker parsing --------------------------------------------------------
eq(parseCalloutMarker(null), null, "no text is not a callout");
eq(parseCalloutMarker(undefined), null, "and neither is a missing one");
eq(parseCalloutMarker(""), null, "an empty line is not a callout");
eq(parseCalloutMarker("   "), null, "and neither is a blank one");
eq(parseCalloutMarker("just a quote"), null, "plain text is not a callout");
eq(parseCalloutMarker("[!nope]"), null, "an unknown type is not a callout");

eq(parseCalloutMarker("[!warning]"), { type: "warning", title: null }, "a bare marker parses with no title");
eq(parseCalloutMarker("  [!warning]  "), { type: "warning", title: null }, "surrounding whitespace is ignored");
eq(parseCalloutMarker("[!Warning]"), { type: "warning", title: null }, "the type is matched case-insensitively");
eq(parseCalloutMarker("[!warning] Custom title"), { type: "warning", title: "Custom title" }, "a title after the marker is kept");
eq(parseCalloutMarker("[!warning]   Spaced title   "), { type: "warning", title: "Spaced title" }, "and trimmed");
eq(parseCalloutMarker("[!warning]Custom"), { type: "warning", title: "Custom" }, "a title with no space still reads as a title");
eq(parseCalloutMarker("[!hint]"), { type: "tip", title: null }, "an alias parses to its canonical type");
eq(parseCalloutMarker("[!clinical-pearl] Pearl"), { type: "clinical-pearl", title: "Pearl" }, "a hyphenated id parses");

// Foldable markers are accepted and their flag ignored, so an Obsidian-style
// folded callout still renders (always expanded).
eq(parseCalloutMarker("[!warning]+"), { type: "warning", title: null }, "a foldable marker parses");
eq(parseCalloutMarker("[!warning]-"), { type: "warning", title: null }, "a folded one parses too");
eq(parseCalloutMarker("[!warning]+ Open by default"), { type: "warning", title: "Open by default" }, "and the flag is not left in the title");
eq(parseCalloutMarker("[!warning]- Folded"), { type: "warning", title: "Folded" }, "for either flag");

// Only the first line is examined: the editor hands over a paragraph whose
// body shares the line, and the body must not stop the marker parsing.
eq(parseCalloutMarker("[!warning]\nthe body follows"), { type: "warning", title: null }, "a marker followed by its body on later lines parses");
eq(parseCalloutMarker("[!warning] Title\nthe body"), { type: "warning", title: "Title" }, "and keeps the title it carries");
eq(parseCalloutMarker("\n[!warning]"), null, "a marker on the second line is not a callout, because only the first line is read");

if (failures.length) {
  console.error(`test:callouts - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:callouts - ok");
