#!/usr/bin/env node
/**
 * Shipped content-pack quality — `npm run audit:content-quality`.
 *
 * The sample packs are the first content a new instance shows, and they
 * shipped with no meta block (the Arabic pack had no `lang`, so it
 * rendered as English content), a misspelled tag, and correct answers
 * nearly all at the same option index. Nothing in the build looked at
 * pack content beyond shape, so none of that could fail.
 *
 * What this checks, over every JSON pack under public/osler-content:
 *   - meta declares uid, title, lang, description and tags (uid and
 *     title are ContentMeta's required fields in src/lib/osler/types.ts;
 *     progress and search key by uid, the manifest leaf title prefers
 *     the authored title, lang drives `dir` on the rendered body, and
 *     description and tags reach the manifest cards), and no two packs
 *     declare the same uid;
 *   - no duplicate question stems within a pack;
 *   - answer-position skew: in a pack with 10+ single-answer items, no
 *     one option index holds more than 60% of the keys — a testwise
 *     student should not be able to score by position;
 *   - every MCQ item carries a non-empty explanation;
 *   - difficulty is valid where present (integer 1-5 on MCQ/written
 *     items, Easy/Medium/Hard on OSCE stations);
 *   - every key indexes a real option.
 *
 * Library articles are out of scope: ArticleMeta has no description
 * field and lang defaults to English there, so the meta rule above is
 * not the article schema's rule.
 *
 * THE RATCHET: 28 legacy packs predate the meta rule and ship with no
 * meta block at all. They are listed in META_BASELINE with the exact
 * fields each one misses. A pack not in the baseline that misses a
 * field fails; a baselined pack whose missing set changes in either
 * direction fails too, so fixing a pack forces its entry to shrink or
 * go, and the list can only get shorter. The other checks have no
 * baseline: every shipped pack passes them today, so they bind now.
 */
const CLAIM = "source: the shipped packs under public/osler-content, checked for meta completeness, duplicate stems, answer-position skew, empty explanations and invalid difficulty";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = "public/osler-content";
// Generated or bookkeeping files that live beside the packs, not packs.
const NOT_A_PACK = new Set(["manifest.json", "qid-index.json", "qid-ledger.json", "content-version.json", "folder.json"]);

/**
 * Legacy packs with no meta block, and the fields each misses. The debt,
 * not an approval: delete an entry when its pack gains a meta block,
 * never add one for a new pack.
 */
const META_BASELINE = {
  "flashcard/clinical-rotation/internal-medicine/cardiology/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/clinical-rotation/internal-medicine/pulmonology/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/clinical-rotation/surgery/orthopedics/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/clinical-rotation/surgery/trauma/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/medical-board-review/cardiology/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/medical-board-review/gastroenterology/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/medical-board-review/neurology/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/medical-board-review/pharmacology/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/medical-board-review/pulmonology/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/medical-board-review-ar/cardiology/cards.json": ["uid", "title", "lang", "description", "tags"],
  "flashcard/sample-deck/cards.json": ["uid", "title", "lang", "description", "tags"],
  "osce/cardiology/stations.json": ["uid", "title", "lang", "description", "tags"],
  "osce/clinical-skills/stations.json": ["uid", "title", "lang", "description", "tags"],
  "osce/data-interpretation/stations.json": ["uid", "title", "lang", "description", "tags"],
  "osce/emergency-medicine/stations.json": ["uid", "title", "lang", "description", "tags"],
  "osce/neurology/stations.json": ["uid", "title", "lang", "description", "tags"],
  "qbank/cardiology/acute-coronary/questions.json": ["uid", "title", "lang", "description", "tags"],
  "qbank/cardiology/arrhythmias/passages.json": ["uid", "title", "lang", "description", "tags"],
  "qbank/clinical-vignettes/passages.json": ["uid", "title", "lang", "description", "tags"],
  "qbank/clinical-written/prompts.json": ["uid", "title", "lang", "description", "tags"],
  "qbank/nephrology/acute-kidney-injury/prompts.json": ["uid", "title", "lang", "description", "tags"],
  "qbank/neurology/seizures/prompts.json": ["uid", "title", "lang", "description", "tags"],
  "qbank/neurology/stroke/questions.json": ["uid", "title", "lang", "description", "tags"],
  "videos/cardiology/clinical-skills/videos.json": ["uid", "title", "lang", "description", "tags"],
  "videos/cardiology/lectures/videos.json": ["uid", "title", "lang", "description", "tags"],
  "videos/nephrology/dialysis/videos.json": ["uid", "title", "lang", "description", "tags"],
  "videos/neurology/stroke/videos.json": ["uid", "title", "lang", "description", "tags"],
  "videos/pharmacology/antibiotics/videos.json": ["uid", "title", "lang", "description", "tags"],
};

function packFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...packFiles(path));
    // Article sidecars (<name>.meta.json) merge over frontmatter; they
    // are not packs and carry no meta block of their own.
    else if (entry.name.endsWith(".json") && !entry.name.endsWith(".meta.json") && !NOT_A_PACK.has(entry.name)) out.push(path);
  }
  return out.sort();
}

const failures = [];
const fail = (rel, message) => failures.push(`${rel}: ${message}`);

/** Every scored MCQ item in a pack, wherever the shape nests it. */
function mcqItems(data) {
  const items = [];
  const push = (item, options) => {
    if (item && typeof item === "object") items.push({ ...item, options: options ?? item.options });
  };
  for (const q of Array.isArray(data.questions) ? data.questions : []) push(q);
  for (const passage of Array.isArray(data.passages) ? data.passages : []) {
    for (const q of Array.isArray(passage?.questions) ? passage.questions : []) push(q);
  }
  for (const set of Array.isArray(data.emqs) ? data.emqs : []) {
    for (const stem of Array.isArray(set?.stems) ? set.stems : []) push(stem, set.options);
  }
  return items;
}

function missingMetaFields(meta) {
  const missing = [];
  // uid and title are the two required ContentMeta fields: progress,
  // search payloads and content caches key by uid, and the manifest
  // leaf title now prefers the authored meta.title over the folder
  // name, so a pack without either is not fully declared.
  if (typeof meta?.uid !== "string" || !meta.uid.trim()) missing.push("uid");
  if (typeof meta?.title !== "string" || !meta.title.trim()) missing.push("title");
  if (meta?.lang !== "en" && meta?.lang !== "ar") missing.push("lang");
  if (typeof meta?.description !== "string" || !meta.description.trim()) missing.push("description");
  if (!Array.isArray(meta?.tags) || meta.tags.length === 0 || meta.tags.some((tag) => typeof tag !== "string" || !tag.trim())) {
    missing.push("tags");
  }
  return missing;
}

const files = packFiles(ROOT);
let itemTotal = 0;
const seenBaseline = new Set();
const seenUids = new Map();

for (const file of files) {
  // Baseline keys are written with forward slashes; on Windows relative()
  // returns backslashes, so normalise before any lookup or message.
  const rel = relative(ROOT, file).split(sep).join("/");
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(rel, `unparseable JSON (${error.message})`);
    continue;
  }

  // Meta completeness, against the ratchet.
  const missing = missingMetaFields(data.meta);
  const baselined = META_BASELINE[rel];
  if (baselined) seenBaseline.add(rel);
  if (missing.length === 0 && baselined) {
    fail(rel, "meta is complete now - delete its META_BASELINE entry so the ratchet keeps its grip");
  } else if (missing.length > 0 && !baselined) {
    fail(rel, `meta is missing ${missing.join(", ")} - new packs declare uid, title, lang, description and tags`);
  } else if (missing.length > 0 && JSON.stringify(missing) !== JSON.stringify(baselined)) {
    fail(rel, `meta is missing ${missing.join(", ")} but META_BASELINE records ${baselined.join(", ")} - shrink the entry to match`);
  }

  const declaredUid = typeof data.meta?.uid === "string" ? data.meta.uid.trim() : "";
  if (declaredUid) {
    if (seenUids.has(declaredUid)) fail(rel, `meta.uid ${declaredUid} is also declared by ${seenUids.get(declaredUid)} - progress and search key by uid, so it must be unique`);
    else seenUids.set(declaredUid, rel);
  }

  const items = mcqItems(data);
  itemTotal += items.length;

  // Duplicate stems: the same question twice in one pack teaches the
  // second occurrence for free and inflates the pack's count.
  const stems = new Map();
  for (const item of items) {
    const stem = String(item.question ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!stem) {
      fail(rel, `item ${item.id ?? "(no id)"} has an empty stem`);
      continue;
    }
    if (stems.has(stem)) fail(rel, `duplicate stem on items ${stems.get(stem)} and ${item.id ?? "(no id)"}`);
    else stems.set(stem, item.id ?? "(no id)");
  }

  // Keys, explanations, difficulty.
  const keyCounts = new Map();
  let singleAnswer = 0;
  for (const item of items) {
    const options = Array.isArray(item.options) ? item.options : [];
    const keys = Array.isArray(item.correct) ? item.correct : [item.correct];
    if (options.length === 0) fail(rel, `item ${item.id ?? "(no id)"} has no options`);
    for (const key of keys) {
      if (!Number.isInteger(key) || key < 0 || key >= options.length) {
        fail(rel, `item ${item.id ?? "(no id)"} keys option ${JSON.stringify(key)} of ${options.length}`);
      }
    }
    if (Number.isInteger(item.correct)) {
      singleAnswer += 1;
      keyCounts.set(item.correct, (keyCounts.get(item.correct) ?? 0) + 1);
    }
    if (typeof item.explanation !== "string" || !item.explanation.trim()) {
      fail(rel, `item ${item.id ?? "(no id)"} has an empty explanation`);
    }
    if (item.difficulty !== undefined && (!Number.isInteger(item.difficulty) || item.difficulty < 1 || item.difficulty > 5)) {
      fail(rel, `item ${item.id ?? "(no id)"} difficulty ${JSON.stringify(item.difficulty)} is not an integer 1-5`);
    }
  }

  // Answer-position skew. Ten items is where a position habit starts
  // paying; below that the counts are too small to call skew.
  if (singleAnswer >= 10) {
    for (const [index, count] of keyCounts) {
      if (count / singleAnswer > 0.6) {
        fail(rel, `${count} of ${singleAnswer} correct answers sit at option index ${index} (>60%) - rebalance the option order`);
      }
    }
  }

  // Written prompts and OSCE stations carry their own difficulty shapes.
  for (const prompt of Array.isArray(data.prompts) ? data.prompts : []) {
    if (prompt?.difficulty !== undefined && (!Number.isInteger(prompt.difficulty) || prompt.difficulty < 1 || prompt.difficulty > 5)) {
      fail(rel, `prompt ${prompt.id ?? "(no id)"} difficulty ${JSON.stringify(prompt.difficulty)} is not an integer 1-5`);
    }
  }
  for (const station of Array.isArray(data.stations) ? data.stations : []) {
    if (station?.difficulty !== undefined && !["Easy", "Medium", "Hard"].includes(station.difficulty)) {
      fail(rel, `station ${station.id ?? "(no id)"} difficulty ${JSON.stringify(station.difficulty)} is not Easy/Medium/Hard`);
    }
  }
}

for (const rel of Object.keys(META_BASELINE)) {
  if (!seenBaseline.has(rel)) fail(rel, "in META_BASELINE but no such pack ships - delete the stale entry");
}

if (failures.length) {
  console.error(`content quality: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
console.log(
  `ok: ${files.length} shipped packs, ${itemTotal} MCQ items - meta complete outside the ${Object.keys(META_BASELINE).length}-pack baseline, no duplicate stems, no answer-position skew, explanations and difficulty valid`,
);
