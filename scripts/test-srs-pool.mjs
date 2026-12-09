#!/usr/bin/env node
/**
 * Session composition: `npm run test:srs-pool`.
 *
 * `src/lib/osler/srs/pool.ts` decides which cards a flashcard session draws and
 * in what order, and it had no test. Its own comments name the bugs it exists to
 * prevent: a cap applied before cloze collapsing promises ten cards and opens
 * eight, and shuffling study units instead of source cards biases the sample
 * toward whichever card has the most blanks. Both are silent: the session opens,
 * it just is not the session that was advertised.
 *
 * Pure functions, so this pins them directly with a stubbed Math.random.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.srs-pool.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/srs/index.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const pool = createRequire(import.meta.url)(`../${OUT}`);
const {
  classifyCards, filterByScope, scopeCardCounts, buildSession, buildCramSession,
  collapseToCards, shuffleCardGroups, pickOneUnitPerCard, siblingReviewIds, isLeech,
  LEECH_LAPSE_THRESHOLD,
} = pool;

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

const NOW = Date.parse("2026-12-10T00:00:00Z");
const DAY = 86_400_000;
const records = {
  "basic-1": { ease: 2.5, interval: 3, reviewCount: 3, lapses: 0, dueDate: NOW - DAY, lastReviewed: NOW - 5 * DAY },
  "basic-2": { ease: 2.5, interval: 3, reviewCount: 2, lapses: 5, dueDate: NOW + 2 * DAY, lastReviewed: NOW - DAY },
  "cloze-1::c1": { ease: 2.5, interval: 1, reviewCount: 1, lapses: 1, dueDate: NOW - DAY, lastReviewed: NOW - 2 * DAY },
  "cloze-1::c2": null,
  "cloze-1::c3": { ease: 2.5, interval: 1, reviewCount: 1, lapses: 0, dueDate: NOW - 3 * DAY, lastReviewed: NOW - 3 * DAY },
};
const lookup = (id) => records[id] ?? null;
const IDS = ["basic-1", "basic-2", "cloze-1::c1", "cloze-1::c2", "cloze-1::c3"];

/* ── classification ───────────────────────────────────────────────────── */
const cards = classifyCards(IDS, lookup, NOW);
eq(cards.map((c) => c.isNew), [false, false, false, true, false], "a card with no record is new");
eq(cards.map((c) => c.isDue), [true, false, true, true, true], "a future dueDate is not due, a missing one is");
eq(cards.map((c) => c.lapses), [0, 5, 1, 0, 0], "lapses come from the record");
ok(isLeech(records["basic-2"]), "a card at the lapse threshold is a leech");
ok(!isLeech(records["cloze-1::c1"]), "a card under the threshold is not");
eq(LEECH_LAPSE_THRESHOLD, 4, "the leech threshold is the documented 4");

/* ── scopes and their counts ──────────────────────────────────────────── */
eq(filterByScope(cards, "due").map((c) => c.reviewId), ["basic-1", "cloze-1::c1", "cloze-1::c2", "cloze-1::c3"], "due keeps only past-due and new");
eq(filterByScope(cards, "new").map((c) => c.reviewId), ["cloze-1::c2"], "new keeps only never-reviewed units");
eq(filterByScope(cards, "leech").map((c) => c.reviewId), ["basic-2"], "leech keeps cards over the lapse threshold");
eq(filterByScope(cards, "all").length, 5, "all keeps everything");
eq(scopeCardCounts(cards), { due: 2, new: 1, leech: 1, all: 3 }, "counts are in source cards, not study units");

/* ── the cap counts cards, and order is applied before it ─────────────── */
eq(buildSession(cards, { scope: "all", cap: 2, order: "deck" }), ["basic-1", "basic-2"], "deck order takes the prefix");
eq(buildSession(cards, { scope: "all", cap: 0, order: "deck" }).length, 5, "cap 0 means no cap");
eq(buildSession(cards, { scope: "all", cap: 99, order: "deck" }).length, 5, "a cap larger than the pool is not an error");

/* Collapsing before capping is what makes `cap` mean cards. */
eq(collapseToCards(IDS, 2), ["basic-1", "basic-2"], "collapsing first fills two slots with two cards");
eq(collapseToCards(IDS, 0).length, 3, "collapse keeps one unit per source card");
eq(collapseToCards(["cloze-1::c1", "cloze-1::c2"], 5), ["cloze-1::c1"], "only the first unit of a card survives");

/* ── shuffling keeps a card's units together ──────────────────────────── */
Math.random = () => 0.5; // deterministic Fisher-Yates
const shuffled = shuffleCardGroups(IDS);
eq(shuffled.length, 5, "shuffling loses nothing");
eq(new Set(shuffled).size, 5, "shuffling duplicates nothing");
const positions = shuffled.map((id) => (id.startsWith("cloze-1") ? "c" : "b"));
eq(positions.filter((p) => p === "c").length, 3, "all three cloze units survive the shuffle");
const firstCloze = positions.indexOf("c");
ok(positions.slice(firstCloze, firstCloze + 3).every((p) => p === "c"), "a cloze card's units stay adjacent after the shuffle");

/* ── the representative unit is the one that most needs review ────────── */
eq(
  pickOneUnitPerCard(IDS, lookup, 0),
  ["basic-1", "basic-2", "cloze-1::c2"],
  "each card contributes its earliest-due unit, and a never-reviewed blank outranks a reviewed sibling",
);
eq(pickOneUnitPerCard(IDS, lookup, 2).length, 2, "the cap counts cards");
eq(
  pickOneUnitPerCard(["cloze-1::c1", "cloze-1::c2"], lookup, 0),
  ["cloze-1::c2"],
  "a never-reviewed blank is picked ahead of a reviewed sibling",
);

/* ── cram ranks the hardest cards first ───────────────────────────────── */
Math.random = () => 0.5;
eq(
  buildCramSession(cards, 3, lookup),
  ["basic-2", "cloze-1::c1", "basic-1"],
  "cram takes the most-lapsed first, then seen before unseen, then least recently seen",
);

/* ── siblings are buried after a review ───────────────────────────────── */
eq(siblingReviewIds("cloze-1::c1", IDS), ["cloze-1::c2", "cloze-1::c3"], "the other blanks of the card are buried");
eq(siblingReviewIds("basic-1", IDS), [], "a basic card has no siblings");

if (failures.length) {
  console.error(`test:srs-pool FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:srs-pool ok: scopes, card counts, cap semantics, group shuffle, representative unit, cram order");
