#!/usr/bin/env node
/**
 * Score-claim audit — `npm run audit:score-claims`.
 *
 * The results hero, session history, tracker and PDF score card once showed
 * "You scored higher than {n}% of users" where n was computed from the
 * learner's own score (`pct * 0.9 + 5`, clamped). No peer data stood behind
 * the comparison, so a student judging readiness from it was reading a
 * transform of their own number dressed as a cohort standing. The honest
 * peer surface is the per-question choice percentage, which renders nothing
 * without real peer data above a minimum sample; this gate exists so the
 * fabricated variant cannot quietly return beside it.
 *
 * Scope: `src/` and `plugins/` TypeScript sources (official plugins are
 * student-facing surfaces too, so the claim must not return through one). A real peer percentile (computed
 * server-side from a cohort distribution, reported with its sample size) is
 * not what this bans — it bans deriving a peer claim from the learner's own
 * score and the copy keys that carried it.
 */
const CLAIM = "source: src and plugins ts/tsx scanned for score-derived peer-comparison claims (the pct*0.9+5 formula, scoredHigher/higherThan copy keys, and a percentile field on the PDF score summary)";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (/\.tsx?$/.test(entry)) files.push(full);
  }
}
walk(join(ROOT, "src"));
walk(join(ROOT, "plugins"));

const BANNED = [
  ["score-derived percentile formula", /\*\s*0\.9\s*\+\s*5\b/],
  ["scoredHigher copy key", /scoredHigher/],
  ["pdf higherThan copy key", /pdf\.tpl\.higherThan/],
  ["percentileRank copy key", /percentileRank/],
  ["percentileSuffix copy key", /percentileSuffix/],
  ["pdf percentile copy key", /pdf\.tpl\.percentile/],
  ["peer-comparison claim copy", /scored higher than|higher than \{n\}% of users/i],
  ["peer-comparison claim copy (Arabic)", /نتيجتك أعلى من|أعلى من[^"]*من المستخدمين/],
];

const hits = [];
for (const file of files) {
  const rel = relative(ROOT, file);
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    for (const [name, re] of BANNED) {
      if (re.test(line)) hits.push(`${rel}:${i + 1} ${name}: ${line.trim()}`);
    }
  });
}

// The PDF score summary must not grow a percentile field back: the card's
// middle column is pace now, and a field is how the claim returns.
const types = readFileSync(join(ROOT, "src/lib/osler/pdf/types.ts"), "utf8");
const scoreBlock = types.match(/interface ScoreSummaryData \{([\s\S]*?)\}/);
if (scoreBlock && /\bpercentile\b/.test(scoreBlock[1])) {
  hits.push("src/lib/osler/pdf/types.ts ScoreSummaryData carries a percentile field");
}

if (hits.length > 0) {
  console.error("audit:score-claims FAILED — a peer comparison derived from the learner's own score is back:");
  for (const hit of hits) console.error(`  ${hit}`);
  console.error("Show a personal signal (previous/best score, pace, weakest topic) or real peer data with its sample size instead.");
  process.exit(1);
}
console.log(`audit:score-claims OK — no score-derived peer claim in ${files.length} src+plugins files`);
