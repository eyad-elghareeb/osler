#!/usr/bin/env node
/**
 * Cram mode's rules: `npm run test:cram`.
 *
 * The list is read at speed, so the things that make it readable are rules, not
 * pixels: which option counts as the answer, how long a one-line why may be,
 * and how the list is grouped and stepped through.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".cram-build";
let mod = null;
try {
  await esbuild.build({ entryPoints: ["src/lib/osler/cram.ts"], bundle: true, format: "cjs", platform: "node", outdir: DIR, logLevel: "silent" });
  mod = require(path.resolve(DIR, "cram.js"));
} catch (e) {
  console.log("  FAIL cram module missing or unbuildable:", String(e.message).split("\n")[0]);
} finally { fs.rmSync(DIR, { recursive: true, force: true }); }
if (!mod) process.exit(1);
const { CRAM_WHY_MAX_CHARS, cramCounts, cramStem, correctIndices, flattenCramGroups, groupCramItems, normalizeTopic, oneLineWhy, optionLetter, stepCramIndex, toCramItem } = mod;

let failures = 0;
const check = (n, c, d) => { if (c) console.log(`  ok   ${n}`); else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); } };
const q = (over = {}) => ({ id: "q1", stem: "A 62-year-old man presents with exertional syncope.", choices: ["Aortic stenosis", "HOCM", "ASD", "VSD"], correct: 0, explanation: "Exertional syncope with a harsh systolic murmur is aortic stenosis. The other options do not cause it.", ...over });

check("option letters", optionLetter(0) === "A" && optionLetter(25) === "Z" && optionLetter(26) === "AA");
check("a negative index has no letter", optionLetter(-1) === "?");

check("a single answer uses `correct`", JSON.stringify(correctIndices(q())) === "[0]");
check("a multi-select uses correctOptions", JSON.stringify(correctIndices(q({ multiple: true, correctOptions: [2, 0] }))) === "[0,2]");
check("an out-of-range index is dropped", JSON.stringify(correctIndices(q({ correct: 9 }))) === "[]");

check("the why is the first sentence", oneLineWhy("First sentence here. Second one.") === "First sentence here.");
check("an abbreviation does not end the sentence", oneLineWhy("Give e.g. aspirin. Then review.") === "Give e.g. aspirin.");
check("no explanation means no why", oneLineWhy(undefined) === "" && oneLineWhy("   ") === "");
const long = "word ".repeat(80).trim();
const cutWhy = oneLineWhy(long);
check("a long why is capped and says so", cutWhy.length <= CRAM_WHY_MAX_CHARS + 1 && cutWhy.endsWith("…"), cutWhy.slice(-10));
check("the cap does not cut mid-word", !/wor…$/.test(cutWhy), cutWhy.slice(-12));

check("a stem is single-spaced", cramStem("a\n\n  b ") === "a b");
check("a long stem is capped", cramStem("x".repeat(1000)).length <= 401);
check("an empty topic becomes Other", normalizeTopic("  ") === "Other" && normalizeTopic("Cardiology") === "Cardiology");

const item = toCramItem(q({ topic: "Cardiology" }), { missed: true });
check("an item carries the answer as letter and text", item.correctLabels[0] === "A" && item.correctText === "Aortic stenosis");
check("an item keeps the missed flag", item.missed === true);
check("an item groups under its topic", item.topic === "Cardiology");

const items = [
  toCramItem(q({ id: "a", topic: "Cardiology" }), { missed: true }),
  toCramItem(q({ id: "b", topic: "Cardiology" })),
  toCramItem(q({ id: "c", topic: "Anatomy" })),
];
const byTopic = groupCramItems(items, "topic");
check("topic groups are alphabetical", byTopic.map((g) => g.key).join(",") === "Anatomy,Cardiology", byTopic.map((g) => g.key).join(","));
const byMissed = groupCramItems(items, "missed");
check("missed comes first", byMissed[0].key === "missed" && byMissed[0].items.length === 1);
check("the rest follows", byMissed[1].key === "rest" && byMissed[1].items.length === 2);
check("flattening keeps reading order", flattenCramGroups(byTopic).map((i) => i.id).join(",") === "c,a,b");
check("no missed items means no empty group", groupCramItems([items[1]], "missed").length === 1);

check("stepping wraps forward", stepCramIndex(2, 1, 3) === 0);
check("stepping wraps backward", stepCramIndex(0, -1, 3) === 2);
check("stepping by a page stays in range", stepCramIndex(1, 10, 3) === 2);
check("an empty list has no cursor", stepCramIndex(0, 1, 0) === 0);

const counts = cramCounts(items);
check("counts report total, missed and how many have a why", counts.total === 3 && counts.missed === 1 && counts.withWhy === 3);

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log("\nall checks passed");
