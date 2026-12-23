#!/usr/bin/env node
/**
 * Bundled demo content packs: `npm run test:demo-content`.
 *
 * The packs under `public/osler-content/` are the first thing a new
 * instance, a reviewer, or a fork sees, and until now nothing checked
 * them as content: a correct index past the end of its options, a
 * multi-select whose min/max contradict its key, a rubric whose points
 * do not sum to its declared maximum, a subdeckId naming no declared
 * subdeck, an image that is not in the pack, or a question number
 * issued twice would all ship silently and only surface as a broken
 * study session. This reads every bundled pack and the library
 * articles and checks those invariants, plus the qid ledger's
 * high-water mark and that every leaf pack is listed in its category
 * manifest (run `npm run generate-manifests` after adding a pack).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const CLAIM = "source: every bundled pack and library article under public/osler-content, checked for answer-key, rubric, subdeck, asset, manifest and qid-ledger invariants";

const ROOT = "public/osler-content";
const NOT_A_PACK = new Set(["manifest.json", "content-version.json", "qid-index.json", "qid-ledger.json", "folder.json"]);
const ARABIC = /[\u0600-\u06FF]/;
const failures = [];
const counts = { packs: 0, questions: 0, prompts: 0, emqStems: 0, cards: 0, stations: 0, articles: 0 };
const qids = new Map();

const fail = (file, message) => failures.push(`${relative(ROOT, file).split(sep).join("/")}: ${message}`);
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v) => typeof v === "string" && v.trim().length > 0;

function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** A bare image filename resolves inside the pack's images/ folder. */
function checkImage(file, image, where) {
  const src = typeof image === "string" ? image : image?.src;
  if (!nonEmpty(src)) return fail(file, `${where} image has no src`);
  if (/^(https?:)?\/\//.test(src) || src.startsWith("data:")) return;
  const packDir = dirname(file);
  if (!existsSync(join(packDir, "images", src)) && !existsSync(join(packDir, src))) {
    fail(file, `${where} image "${src}" is not in the pack`);
  }
}

function checkImages(file, images, where) {
  if (images == null) return;
  for (const image of Array.isArray(images) ? images : [images]) checkImage(file, image, where);
}

function checkQid(file, item, where) {
  if (item.qid == null) return;
  if (!/^\d+$/.test(String(item.qid))) return fail(file, `${where} qid "${item.qid}" is not bare digits`);
  const qid = String(item.qid);
  if (qids.has(qid)) fail(file, `${where} qid ${qid} is also issued in ${qids.get(qid)}`);
  else qids.set(qid, relative(ROOT, file).split(sep).join("/"));
}

function checkMcq(file, q, where, sharedOptions) {
  counts.questions += 1;
  const options = sharedOptions ?? q.options;
  if (!Array.isArray(options) || options.length < 2) return fail(file, `${where} has fewer than 2 options`);
  if (new Set(options).size !== options.length) fail(file, `${where} has duplicate options`);
  if (!nonEmpty(q.question)) fail(file, `${where} has no question text`);
  if (!nonEmpty(q.explanation)) fail(file, `${where} has no explanation`);
  if (q.difficulty != null && !(Number.isInteger(q.difficulty) && q.difficulty >= 1 && q.difficulty <= 5)) {
    fail(file, `${where} difficulty ${q.difficulty} is outside 1-5`);
  }
  const correct = Array.isArray(q.correct) ? q.correct : [q.correct];
  if (!correct.length || correct.some((c) => !Number.isInteger(c) || c < 0 || c >= options.length)) {
    fail(file, `${where} correct ${JSON.stringify(q.correct)} is outside its ${options.length} options`);
  }
  if (new Set(correct).size !== correct.length) fail(file, `${where} correct repeats an index`);
  if (Array.isArray(q.correct) || q.multiple) {
    if (!q.multiple) fail(file, `${where} has an array key but no multiple flag`);
    if (correct.length < 2) fail(file, `${where} is multi-select with fewer than 2 correct options`);
    if (q.minSelect != null && (q.minSelect < 1 || q.minSelect > correct.length)) {
      fail(file, `${where} minSelect ${q.minSelect} contradicts its ${correct.length}-option key`);
    }
    if (q.maxSelect != null && (q.maxSelect < correct.length || q.maxSelect > options.length)) {
      fail(file, `${where} maxSelect ${q.maxSelect} contradicts its ${correct.length}-option key`);
    }
    if (q.scoring != null && !["all-or-nothing", "partial"].includes(q.scoring)) {
      fail(file, `${where} scoring "${q.scoring}" is not a known rule`);
    }
  }
  checkImages(file, q.images, where);
  checkImages(file, q.explanationImages, where);
  if (q.exhibits != null) {
    if (!Array.isArray(q.exhibits) || !q.exhibits.length) fail(file, `${where} exhibits is not a non-empty array`);
    for (const exhibit of q.exhibits ?? []) {
      if (!nonEmpty(exhibit.id) || !nonEmpty(exhibit.title)) fail(file, `${where} exhibit lacks id/title`);
      if (!["image", "html", "table", "document", "audio", "video", "iframe"].includes(exhibit.type)) {
        fail(file, `${where} exhibit "${exhibit.id}" type "${exhibit.type}" is unknown`);
      }
      if (!nonEmpty(exhibit.content) && !nonEmpty(exhibit.src)) {
        fail(file, `${where} exhibit "${exhibit.id}" has neither content nor src`);
      }
    }
  }
  checkQid(file, q, where);
}

function checkPrompt(file, prompt, where) {
  counts.prompts += 1;
  if (!nonEmpty(prompt.prompt)) fail(file, `${where} has no prompt text`);
  if (!Array.isArray(prompt.rubric) || !prompt.rubric.length) fail(file, `${where} rubric is empty`);
  let points = 0;
  for (const row of prompt.rubric ?? []) {
    if (typeof row === "string") {
      if (!nonEmpty(row)) fail(file, `${where} rubric has an empty row`);
      points += 1;
    } else if (isObj(row)) {
      const value = row.points ?? row.maxPoints;
      if (!nonEmpty(row.criterion ?? row.label)) fail(file, `${where} rubric row has no criterion`);
      if (!(typeof value === "number" && value > 0)) fail(file, `${where} rubric row points ${value} is not positive`);
      else points += value;
    } else fail(file, `${where} rubric row is neither a string nor an object`);
  }
  if (prompt.maxScore != null && prompt.maxScore !== points) {
    fail(file, `${where} rubric points sum to ${points}, not its declared maxScore ${prompt.maxScore}`);
  }
  const childIds = new Set();
  for (const child of prompt.children ?? []) {
    if (!nonEmpty(child.id) || childIds.has(child.id)) fail(file, `${where} child id "${child.id}" is missing or repeated`);
    childIds.add(child.id);
    if (!nonEmpty(child.question)) fail(file, `${where} child "${child.id}" has no question`);
  }
  checkQid(file, prompt, where);
}

const files = walk(ROOT);
const manifestPaths = new Map(); // category -> Set of node paths
for (const file of files.filter((f) => f.endsWith(`${sep}manifest.json`))) {
  const category = relative(ROOT, dirname(file)).split(sep).join("/");
  const paths = new Set();
  const collect = (nodes) => {
    for (const node of nodes ?? []) {
      if (node.path) paths.add(node.path.replace(/\/$/, ""));
      collect(node.items);
    }
  };
  try {
    collect(JSON.parse(readFileSync(file, "utf8")).items);
  } catch {
    fail(file, "manifest does not parse");
  }
  manifestPaths.set(category, paths);
}

for (const file of files) {
  const rel = relative(ROOT, file).split(sep).join("/");
  const category = rel.split("/")[0];
  const packDir = rel.split("/").slice(1, -1).join("/");

  if (file.endsWith(".md")) {
    counts.articles += 1;
    const text = readFileSync(file, "utf8");
    if (!/^---\n(?:[\s\S]*?\n)?title:/m.test(text)) fail(file, "library article frontmatter has no title");
    if (/^lang:\s*ar\s*$/m.test(text) && !ARABIC.test(text)) fail(file, "article declares lang ar but contains no Arabic");
    if (manifestPaths.get(category) && packDir && !manifestPaths.get(category).has(packDir)) {
      fail(file, `pack folder "${packDir}" is not in the ${category} manifest; run npm run generate-manifests`);
    }
    continue;
  }
  if (!file.endsWith(".json") || NOT_A_PACK.has(rel.split("/").pop())) continue;

  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(file, `does not parse: ${error.message}`);
    continue;
  }
  counts.packs += 1;
  if (manifestPaths.get(category) && packDir && !manifestPaths.get(category).has(packDir)) {
    fail(file, `pack folder "${packDir}" is not in the ${category} manifest; run npm run generate-manifests`);
  }
  if (data.meta?.lang === "ar" && !ARABIC.test(readFileSync(file, "utf8"))) {
    fail(file, "pack declares meta.lang ar but contains no Arabic");
  }
  if (data.reviewWeight != null && !(typeof data.reviewWeight === "number" && data.reviewWeight >= 0 && data.reviewWeight <= 100)) {
    fail(file, `reviewWeight ${data.reviewWeight} is outside 0-100`);
  }

  const ids = new Set();
  const claimId = (id, where) => {
    if (!nonEmpty(id)) fail(file, `${where} has no id`);
    else if (ids.has(id)) fail(file, `${where} id "${id}" is repeated in this pack`);
    else ids.add(id);
  };

  for (const q of data.questions ?? []) { claimId(q.id, "question"); checkMcq(file, q, `question ${q.id}`); }
  for (const passage of data.passages ?? []) {
    claimId(passage.id, "passage");
    if (!nonEmpty(passage.content)) fail(file, `passage ${passage.id} has no content`);
    checkImages(file, passage.images, `passage ${passage.id}`);
    for (const q of passage.questions ?? []) { claimId(q.id, "passage question"); checkMcq(file, q, `question ${q.id}`); }
  }
  for (const set of data.emqs ?? []) {
    claimId(set.id, "emq set");
    if (!nonEmpty(set.theme)) fail(file, `emq ${set.id} has no theme`);
    if (!Array.isArray(set.options) || set.options.length < 4) fail(file, `emq ${set.id} shared list has fewer than 4 options`);
    if (!Array.isArray(set.stems) || set.stems.length < 2) fail(file, `emq ${set.id} has fewer than 2 stems`);
    for (const stem of set.stems ?? []) {
      claimId(stem.id, "emq stem");
      counts.emqStems += 1;
      checkMcq(file, stem, `emq stem ${stem.id}`, set.options);
      counts.questions -= 1; // counted as a stem, not a flat question
    }
  }
  for (const prompt of data.prompts ?? []) { claimId(prompt.id, "prompt"); checkPrompt(file, prompt, `prompt ${prompt.id}`); }

  const chapterIds = new Set();
  for (const chapter of data.chapters ?? []) {
    if (!nonEmpty(chapter.id) || chapterIds.has(chapter.id)) fail(file, `chapter id "${chapter.id}" is missing or repeated`);
    chapterIds.add(chapter.id);
    if (!nonEmpty(chapter.title)) fail(file, `chapter ${chapter.id} has no title`);
    for (const id of chapter.questionIds ?? []) {
      if (!ids.has(id)) fail(file, `chapter ${chapter.id} names question "${id}", which is not in this pack`);
    }
  }

  const subdeckIds = new Set((data.subdecks ?? []).map((s) => s.id));
  for (const subdeck of data.subdecks ?? []) {
    if (!nonEmpty(subdeck.id) || !nonEmpty(subdeck.title)) fail(file, "subdeck lacks id/title");
  }
  for (const card of data.cards ?? []) {
    counts.cards += 1;
    claimId(card.id, "card");
    if (card.subdeckId != null && !subdeckIds.has(card.subdeckId)) {
      fail(file, `card ${card.id} subdeckId "${card.subdeckId}" names no declared subdeck`);
    }
    if (card.type === "cloze") {
      if (!nonEmpty(card.text) || !/\{\{c\d+::/.test(card.text)) fail(file, `cloze card ${card.id} has no {{cN::...}} deletion`);
    } else if (!nonEmpty(card.front) || !nonEmpty(card.back)) {
      fail(file, `card ${card.id} lacks a front or back face`);
    }
    checkImages(file, card.image, `card ${card.id}`);
    checkImages(file, card.backImage, `card ${card.id}`);
  }

  for (const station of data.stations ?? []) {
    counts.stations += 1;
    claimId(station.id, "station");
    for (const field of ["title", "specialty", "difficulty", "task"]) {
      if (!nonEmpty(station[field])) fail(file, `station ${station.id} has no ${field}`);
    }
    if (!["history", "data-interp"].includes(station.type)) fail(file, `station ${station.id} type "${station.type}" is unknown`);
    if (!(typeof station.time === "number" && station.time > 0)) fail(file, `station ${station.id} time is not positive`);
    if (!nonEmpty(station.examiner?.name) || !nonEmpty(station.patient?.name)) {
      fail(file, `station ${station.id} lacks an examiner or patient name`);
    }
    if (!nonEmpty(station.hiddenProfile?.diagnosis)) fail(file, `station ${station.id} hiddenProfile has no diagnosis`);
    if (!Array.isArray(station.rubric?.mustAsk) || !station.rubric.mustAsk.length) {
      fail(file, `station ${station.id} rubric mustAsk is empty`);
    }
    if (!Array.isArray(station.questions) || !station.questions.length) {
      fail(file, `station ${station.id} has no examiner questions`);
    }
    for (const table of station.dataPresented?.tables ?? []) {
      for (const row of table.rows ?? []) {
        if (Array.isArray(table.headers) && row.length !== table.headers.length) {
          fail(file, `station ${station.id} table "${table.title}" row has ${row.length} cells for ${table.headers.length} headers`);
        }
      }
    }
    for (const image of station.dataPresented?.images ?? []) checkImage(file, image, `station ${station.id}`);
  }

  for (const video of data.videos ?? []) {
    claimId(video.id, "video");
    if (!nonEmpty(video.title) || !nonEmpty(video.source?.type)) fail(file, `video ${video.id} lacks a title or source type`);
  }
}

// The ledger's high-water mark must stay ahead of every issued number, and
// a retired number must never be back in circulation.
try {
  const ledger = JSON.parse(readFileSync(join(ROOT, "qid-ledger.json"), "utf8"));
  const maxQid = Math.max(0, ...[...qids.keys()].map(Number));
  if (!(Number.isInteger(ledger.next) && ledger.next > maxQid)) {
    failures.push(`qid-ledger.json: next ${ledger.next} is not ahead of the highest issued qid ${maxQid}`);
  }
  for (const retired of ledger.retired ?? []) {
    const qid = String(retired?.qid ?? retired);
    if (qids.has(qid)) failures.push(`qid-ledger.json: retired qid ${qid} is issued again in ${qids.get(qid)}`);
  }
} catch (error) {
  failures.push(`qid-ledger.json: ${error.message}`);
}

if (failures.length) {
  console.error(`test:demo-content - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(
  `test:demo-content - ok (${counts.packs} packs, ${counts.questions} questions, ${counts.emqStems} EMQ stems, ` +
  `${counts.prompts} written prompts, ${counts.cards} cards, ${counts.stations} stations, ${counts.articles} articles, ${qids.size} qids)`,
);
