#!/usr/bin/env node
/**
 * Question-bank audit with Gemini Decision 2 (Decisions API).
 *
 * Read-only: it fetches published packs over the public content API (or reads
 * a local directory) and never writes to an instance.
 *
 * Per question it asks the model four closed questions in ONE request, because
 * the Decisions API bills shared input once per request and returns zero output
 * tokens:
 *   answer_key    choice over the item's own options  - which option is correct?
 *   lecture_fit   noul                                - does it belong to this lecture?
 *   stem_defect   noul                                - is the item unfair/unanswerable?
 *   duplicate_of  choice over sibling stems + "none"  - is it a near-duplicate?
 *
 * A second stage asks only the items flagged by lecture_fit which lecture in
 * the course is the likely home (choice over the course's lecture list, plus a
 * "no lecture in this course covers it" option).
 *
 * Providers:
 *   gemini  POST /v1beta/decisions with GEMINI_API_KEY (free tier covers it)
 *   replay  canned answers from a JSON file - plumbing test, not model output
 *   skip    no model calls; deterministic pre-checks only
 *
 * Usage:
 *   GEMINI_API_KEY=... node scripts/audit/qbank-decisions-audit.mjs \
 *     --api https://osler-cloud.example.workers.dev --course Family \
 *     --group "Per Lecture" --out /tmp/family-audit
 *
 *   node scripts/audit/qbank-decisions-audit.mjs --dir /tmp/family --provider skip
 */

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { basename, join } from "node:path";

export const MODEL = "gemini-decision-2";
export const ENDPOINT = "/v1beta/decisions";
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

const STOPWORDS = new Set([
  "and", "the", "for", "with", "from", "into", "care", "family", "medicine",
  "part", "lecture", "chapter", "introduction", "aspects", "common",
]);

/** Flag thresholds. Calibrated guesses, not measured - see docs/gemini-decision-audit.md. */
export const THRESHOLDS = {
  answerKeyWrong: 0.6, // P(marked option) below this = key likely wrong
  answerKeyAlt: 0.7, // a different option above this = model prefers another answer
  lectureMisfit: 0.35, // P(belongs to this lecture) below this = flag
  lectureUnsure: 0.6, // between misfit and this = review, not flag
  duplicate: 0.65, // P(same question as a sibling) at or above this = flag
  defect: 0.75, // P(unfair item) at or above this = flag
  siblingPool: 8, // lexical prefilter: how many siblings go into the request
  stemChars: 220, // per sibling stem, keeps the shared input small
};

/* ── Loading ─────────────────────────────────────────────────────────── */

async function fetchJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.json();
}

/** Walk the qbank manifest tree and return leaf pack nodes under a path prefix. */
function leavesUnder(node, prefix) {
  const out = [];
  const walk = (n) => {
    if (!n) return;
    if (Array.isArray(n.files) && n.files.length) {
      if (!prefix || (n.path || "").startsWith(prefix)) out.push(n);
      return;
    }
    for (const c of n.items || []) walk(c);
  };
  walk(node);
  return out;
}

/** Load packs from the public content API. GET only. */
export async function loadFromApi({ api, course, group, limit }) {
  const manifest = await fetchJson(`${api.replace(/\/+$/, "")}/v1/content-manifests/qbank/manifest.json`);
  const prefix = group ? `${course}/${group}/` : `${course}/`;
  let nodes = leavesUnder({ items: manifest.items || [] }, prefix);
  if (limit) nodes = nodes.slice(0, limit);
  const packs = [];
  for (const n of nodes) {
    const file = n.files.find((f) => f.endsWith(".json")) || n.files[0];
    const url = `${api.replace(/\/+$/, "")}/v1/content/qbank/${encodeURI(n.path)}${file}`;
    packs.push({ path: n.path, title: n.title, url, body: await fetchJson(url) });
  }
  return packs;
}

/** Load packs from a directory of exported pack JSON files. */
export async function loadFromDir({ dir, limit }) {
  let files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  if (limit) files = files.slice(0, limit);
  const packs = [];
  for (const f of files) {
    const body = JSON.parse(await readFile(join(dir, f), "utf8"));
    packs.push({ path: f, title: body.title || basename(f, ".json"), url: join(dir, f), body });
  }
  return packs;
}

/* ── Itemisation ─────────────────────────────────────────────────────── */

const lectureNameOf = (pack) => {
  const leaf = (pack.path.split("/").filter(Boolean).pop() || pack.title || "").trim();
  return leaf.replace(/\.json$/i, "");
};

const lectureNumberOf = (pack) => {
  const m = lectureNameOf(pack).match(/^(\d{1,3})\b/);
  return m ? m[1] : null;
};

/** Chapter covering a 1-based position, from the pack's chapter ranges. */
function chapterAt(chapters, position) {
  for (const c of chapters || []) {
    if (typeof c.start === "number" && typeof c.end === "number" && position >= c.start && position <= c.end) {
      return c.title || c.id || "";
    }
  }
  return "";
}

const correctSet = (q) => (Array.isArray(q.correct) ? q.correct : typeof q.correct === "number" ? [q.correct] : []);

/** Flatten a pack into answerable items (flat questions, EMQ stems, passages). */
export function itemize(pack) {
  const items = [];
  const chapters = pack.body.chapters || [];
  (pack.body.questions || []).forEach((q, i) => {
    items.push({
      kind: "question",
      packPath: pack.path,
      packTitle: pack.body.title || pack.title,
      lecture: lectureNameOf(pack),
      lectureNumber: lectureNumberOf(pack),
      position: i + 1,
      chapter: q.chapter || chapterAt(chapters, i + 1),
      id: q.id || `q${i + 1}`,
      stem: q.question || "",
      options: q.options || [],
      correct: correctSet(q),
      explanation: q.explanation || "",
      tags: q.tags || [],
    });
  });
  (pack.body.emqs || []).forEach((set) => {
    (set.stems || []).forEach((s, j) => {
      items.push({
        kind: "emq",
        packPath: pack.path,
        packTitle: pack.body.title || pack.title,
        lecture: lectureNameOf(pack),
        lectureNumber: lectureNumberOf(pack),
        position: `${set.id || "emq"}.${j + 1}`,
        chapter: set.chapter || "",
        id: s.id || `${set.id}-s${j + 1}`,
        stem: s.question || "",
        options: set.options || [],
        correct: correctSet(s),
        explanation: s.explanation || "",
        tags: set.tags || [],
      });
    });
  });
  return items;
}

/* ── Deterministic pre-checks (no model, no cost) ─────────────────────── */

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function trigrams(s) {
  const t = `  ${s} `;
  const set = new Set();
  for (let i = 0; i + 3 <= t.length; i++) set.add(t.slice(i, i + 3));
  return set;
}

/** Dice coefficient over trigrams - the same shape as editors/duplicates.ts. */
export function similarity(a, b) {
  const A = trigrams(norm(a));
  const B = trigrams(norm(b));
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const g of A) if (B.has(g)) shared++;
  return (2 * shared) / (A.size + B.size);
}

/** Structural checks that need no model. */
export function preChecks(item, siblings) {
  const out = [];
  const n = item.options.length;
  if (!n) out.push({ code: "no-options", detail: "item has no options" });
  if (!item.correct.length) out.push({ code: "no-key", detail: "no answer key" });
  for (const c of item.correct) {
    if (c < 0 || c >= n) out.push({ code: "key-out-of-range", detail: `key ${c} outside 0..${n - 1}` });
  }
  const seen = new Map();
  item.options.forEach((o, i) => {
    const k = norm(o);
    if (!k) return;
    if (seen.has(k)) out.push({ code: "duplicate-option", detail: `options ${LETTERS[seen.get(k)]} and ${LETTERS[i]} are the same text` });
    else seen.set(k, i);
  });
  if (!item.explanation.trim()) out.push({ code: "no-explanation", detail: "empty explanation" });
  if (!item.stem.trim()) out.push({ code: "no-stem", detail: "empty stem" });
  const best = siblings
    .filter((s) => s.id !== item.id)
    .map((s) => ({ id: s.id, score: similarity(item.stem, s.stem) }))
    .sort((a, b) => b.score - a.score)[0];
  if (best && best.score >= 0.85) out.push({ code: "lexical-duplicate", detail: `${best.score.toFixed(2)} trigram overlap with ${best.id}` });
  // Tags should name the lecture the pack is filed under. Compared on
  // significant words so "Family Medicine" vs "Family Practice Approach"
  // does not count as a match.
  const words = (t) =>
    String(t || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 3 && !STOPWORDS.has(w));
  const lecWords = new Set(words(item.lecture.replace(/^\d+\s*/, "")));
  const tagWords = new Set(words(item.tags.join(" ") + " " + item.packTitle));
  if (lecWords.size && tagWords.size) {
    const shared = [...lecWords].filter((w) => tagWords.has(w)).length;
    if (shared === 0) {
      out.push({ code: "tag-mismatch", detail: `neither the tags nor the pack title name this lecture (tags: ${item.tags.join(", ") || "none"})` });
    }
  }
  return out;
}

export function chapterGaps(pack) {
  const n = (pack.body.questions || []).length;
  const chs = pack.body.chapters || [];
  const gaps = [];
  if (!chs.length) return gaps;
  const last = chs[chs.length - 1];
  if (typeof last.end === "number" && last.end !== n) {
    gaps.push(`chapters end at ${last.end} but the pack has ${n} questions`);
  }
  for (let i = 1; i < chs.length; i++) {
    if (typeof chs[i - 1].end === "number" && typeof chs[i].start === "number" && chs[i].start !== chs[i - 1].end + 1) {
      gaps.push(`chapter ${chs[i].id} starts at ${chs[i].start} after chapter ${chs[i - 1].id} ends at ${chs[i - 1].end}`);
    }
  }
  return gaps;
}

/* ── Request building ────────────────────────────────────────────────── */

const clip = (s, n) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Top-k siblings by trigram similarity, excluding the item itself. */
export function siblingPool(item, siblings) {
  return siblings
    .filter((s) => s.id !== item.id)
    .map((s) => ({ ...s, score: similarity(item.stem, s.stem) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, THRESHOLDS.siblingPool);
}

/**
 * One Decisions request per item. Shared input carries everything the four
 * questions need; each question adds only its own instructions and criteria.
 */
export function buildRequest(item, pool, catalog) {
  const optionLines = item.options.map((o, i) => `${LETTERS[i]}. ${o}`).join("\n");
  const keyLine = item.correct.length
    ? item.correct.map((c) => `${LETTERS[c]}. ${item.options[c] ?? ""}`).join(" ; ")
    : "(no answer key)";
  const siblingLines = pool.map((s) => `- ${s.id}: ${clip(s.stem, THRESHOLDS.stemChars)}`).join("\n");
  const chapters = (catalog.packChapters || []).join("; ");

  const input = [
    "COURSE: ",
    catalog.course,
    "\nLECTURE (the pack this item is filed under): ",
    item.lecture,
    "\nPACK: ",
    item.packTitle,
    chapters ? `\nPACK SECTIONS: ${chapters}` : "",
    "\n\nQUESTION ",
    String(item.position),
    ": ",
    item.stem,
    "\n\nOPTIONS:\n",
    optionLines,
    "\n\nMARKED ANSWER: ",
    keyLine,
    item.explanation ? `\n\nEXPLANATION ON FILE: ${clip(item.explanation, 600)}` : "\n\nEXPLANATION ON FILE: (none)",
    siblingLines ? `\n\nOTHER QUESTIONS FILED IN THIS LECTURE:\n${siblingLines}` : "",
  ].join("");

  const questions = {
    answer_key: {
      type: "choice",
      instructions:
        "Which option is the single best correct answer to QUESTION? Judge it on the medicine, not on which option is marked. If two options are equally defensible, pick the one that is more precisely correct.",
      criteria: Object.fromEntries(
        item.options.map((o, i) => [LETTERS[i], clip(o, 200)]),
      ),
    },
    lecture_fit: {
      type: "noul",
      instructions: `Is QUESTION testing content that is taught in the lecture "${item.lecture}" (course: ${catalog.course})? Judge by the subject matter the question examines, not by its tags.`,
      criteria: {
        true_description: `The fact or reasoning being tested is taught in "${item.lecture}".`,
        false_description: "The question tests a topic taught in a different lecture or course, or in no lecture at all.",
      },
    },
    stem_defect: {
      type: "noul",
      instructions:
        "Does QUESTION have a defect that makes it unfair or unanswerable as written? Judge the item itself, not the key.",
      criteria: {
        true_description:
          "Two or more options are defensibly correct, the stem is ambiguous or contradictory, or the stem omits information needed to answer it.",
        false_description: "One option is clearly the best answer and the stem supplies what is needed to choose it.",
      },
    },
  };

  if (pool.length) {
    questions.duplicate_of = {
      type: "choice",
      instructions:
        "Is QUESTION a near-duplicate of any question listed under OTHER QUESTIONS FILED IN THIS LECTURE - the same fact, tested to the same answer, even if the wording or the angle differs?",
      criteria: {
        ...Object.fromEntries(pool.map((s) => [s.id, clip(s.stem, 180)])),
        none: "It tests a different fact from every listed question.",
      },
    };
  }

  return { model: MODEL, input, questions };
}

/** Stage 2: name the likely home for an item the model says is misfiled. */
export function buildHomeRequest(item, catalog) {
  const lectures = catalog.lectures;
  const input = [
    "COURSE: ",
    catalog.course,
    "\nLECTURES IN THIS COURSE:\n",
    lectures.map((l) => `- ${l.key}: ${l.title}`).join("\n"),
    "\n\nQUESTION: ",
    item.stem,
    "\n\nOPTIONS:\n",
    item.options.map((o, i) => `${LETTERS[i]}. ${o}`).join("\n"),
    "\n\nMARKED ANSWER: ",
    item.correct.map((c) => `${LETTERS[c]}. ${item.options[c] ?? ""}`).join(" ; ") || "(none)",
  ].join("");

  const criteria = Object.fromEntries(lectures.map((l) => [l.key, l.title]));
  criteria.L00 = "No lecture in this course covers this question; it belongs to another course or to none.";
  return {
    model: MODEL,
    input,
    questions: {
      lecture_home: {
        type: "choice",
        instructions: "Which lecture in this course is the correct home for QUESTION? Choose L00 when no lecture in the course teaches it.",
        criteria,
      },
    },
  };
}

/* ── Providers ───────────────────────────────────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Real provider: POST {base}/v1beta/decisions. Retries 429/5xx with backoff. */
export function geminiProvider({ apiKey, base = "https://generativelanguage.googleapis.com", log = () => {} }) {
  return async function decide(body) {
    const url = `${base}${ENDPOINT}`;
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await sleep(500 * 2 ** attempt);
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
      });
      if (res.ok) return res.json();
      const text = await res.text();
      lastErr = new Error(`decisions ${res.status}: ${clip(text, 400)}`);
      if (res.status !== 429 && res.status < 500) break;
      log(`retry ${attempt + 1} after ${res.status}`);
    }
    throw lastErr;
  };
}

/** Replay provider: canned answers keyed by item id, for plumbing tests. */
export function replayProvider(answers) {
  return async function decide(body, itemId) {
    const canned = answers[itemId];
    if (!canned) return { answers: {}, usage: { total_input_tokens: 0 } };
    return canned;
  };
}

/* ── Running ─────────────────────────────────────────────────────────── */

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function audit({ packs, provider, providerName, catalogFor, concurrency = 4, log = () => {} }) {
  const results = [];
  let tokens = 0;
  let calls = 0;
  let stage2Tokens = 0;

  for (const pack of packs) {
    const items = itemize(pack);
    const catalog = { ...catalogFor(pack), packChapters: (pack.body.chapters || []).map((c) => `${c.title} (${c.start}-${c.end})`) };
    const gaps = chapterGaps(pack);

    const rows = await mapLimit(items, concurrency, async (item) => {
      const pool = siblingPool(item, items);
      const pre = preChecks(item, items);
      const row = { ...pickItem(item), pre, flags: [], model: null };
      if (providerName === "skip") return row;
      const body = buildRequest(item, pool, catalog);
      try {
        const res = await provider(body, item.id);
        calls++;
        tokens += res?.usage?.total_input_tokens || 0;
        row.model = summarise(res, item, pool);
      } catch (err) {
        row.error = String(err.message || err);
      }
      return row;
    });

    // Stage 2 only for items the model says are misfiled.
    const misfits = rows.filter((r) => r.model && r.model.lectureFit != null && r.model.lectureFit < THRESHOLDS.lectureMisfit);
    if (providerName !== "skip" && misfits.length) {
      await mapLimit(misfits, concurrency, async (row) => {
        const item = items.find((i) => i.id === row.id);
        try {
          const res = await provider(buildHomeRequest(item, catalog), `${item.id}#home`);
          calls++;
          stage2Tokens += res?.usage?.total_input_tokens || 0;
          row.model.home = res?.answers?.lecture_home || null;
        } catch (err) {
          row.error = String(err.message || err);
        }
      });
    }

    for (const r of rows) r.flags = judge(r);
    results.push({ pack: { path: pack.path, title: pack.body.title || pack.title, items: items.length }, chapterGaps: gaps, rows });
    log(`${pack.path}: ${items.length} items`);
  }
  return { results, usage: { calls, inputTokens: tokens, stage2InputTokens: stage2Tokens } };
}

const pickItem = (i) => ({
  id: i.id,
  position: i.position,
  lecture: i.lecture,
  chapter: i.chapter,
  stem: i.stem,
  options: i.options,
  correct: i.correct,
  kind: i.kind,
});

function summarise(res, item, pool) {
  const a = res?.answers || {};
  const keyed = item.correct[0];
  const keyLetter = keyed != null ? LETTERS[keyed] : null;
  const out = {
    lectureFit: a.lecture_fit?.noul ?? null,
    defect: a.stem_defect?.noul ?? null,
    answerKey: a.answer_key
      ? {
          top: a.answer_key.choice,
          pTop: a.answer_key.probabilities?.[a.answer_key.choice] ?? a.answer_key.confidence ?? null,
          pKeyed: keyLetter ? a.answer_key.probabilities?.[keyLetter] ?? null : null,
          probs: a.answer_key.probabilities || {},
        }
      : null,
    duplicate: a.duplicate_of
      ? {
          top: a.duplicate_of.choice,
          pTop: a.duplicate_of.probabilities?.[a.duplicate_of.choice] ?? a.duplicate_of.confidence ?? null,
          probs: a.duplicate_of.probabilities || {},
        }
      : null,
    poolIds: pool.map((p) => p.id),
  };
  return out;
}

/** Turn model answers + pre-checks into flat, readable flags. */
export function judge(row) {
  const flags = row.pre.map((p) => ({ source: "check", code: p.code, probability: null, reason: p.detail }));
  const m = row.model;
  if (!m) return flags;
  const keyed = row.correct[0];
  const keyLetter = keyed != null ? LETTERS[keyed] : null;

  if (m.answerKey && keyLetter) {
    const p = m.answerKey.pKeyed ?? 0;
    const top = m.answerKey.top;
    if (p < THRESHOLDS.answerKeyWrong || (top !== keyLetter && (m.answerKey.pTop ?? 0) >= THRESHOLDS.answerKeyAlt)) {
      const runnerUp = Object.entries(m.answerKey.probs || {})
        .filter(([k]) => k !== top)
        .sort((a, b) => b[1] - a[1])[0];
      const reason =
        top === keyLetter
          ? `model keeps the key (${keyLetter}) but only at ${fmt(p)}${runnerUp ? `, ${runnerUp[0]} gets ${fmt(runnerUp[1])}` : ""}`
          : `model's best answer is ${top} (${fmt(m.answerKey.pTop)}); key says ${keyLetter} (${fmt(p)})`;
      flags.push({ source: "model", code: "answer-key", probability: 1 - p, reason });
    }
  }
  if (m.lectureFit != null && m.lectureFit < THRESHOLDS.lectureUnsure) {
    const home = m.home
      ? `; likely home ${m.home.choice} (${fmt(m.home.probabilities?.[m.home.choice] ?? m.home.confidence)})`
      : "";
    flags.push({
      source: "model",
      code: m.lectureFit < THRESHOLDS.lectureMisfit ? "lecture-misfit" : "lecture-unsure",
      probability: 1 - m.lectureFit,
      reason: `P(belongs to ${row.lecture}) = ${fmt(m.lectureFit)}${home}`,
    });
  }
  if (m.duplicate && m.duplicate.top && m.duplicate.top !== "none" && (m.duplicate.pTop ?? 0) >= THRESHOLDS.duplicate) {
    flags.push({
      source: "model",
      code: "near-duplicate",
      probability: m.duplicate.pTop,
      reason: `same question as ${m.duplicate.top} (${fmt(m.duplicate.pTop)})`,
    });
  }
  if (m.defect != null && m.defect >= THRESHOLDS.defect) {
    flags.push({ source: "model", code: "item-defect", probability: m.defect, reason: `P(unfair or unanswerable as written) = ${fmt(m.defect)}` });
  }
  return flags;
}

const fmt = (p) => (p == null ? "n/a" : Number(p).toFixed(2));

/* ── Cost model ──────────────────────────────────────────────────────── */

/** Rough token count. The Decisions API reports exact usage per response;
 *  this is for the pre-run estimate only (chars/4, English medical prose). */
export const estimateTokens = (body) => Math.ceil(JSON.stringify(body).length / 4);

export function estimateRun(packs, catalogFor) {
  let tokens = 0;
  let items = 0;
  for (const pack of packs) {
    const list = itemize(pack);
    const catalog = { ...catalogFor(pack), packChapters: (pack.body.chapters || []).map((c) => `${c.title} (${c.start}-${c.end})`) };
    for (const item of list) {
      items++;
      tokens += estimateTokens(buildRequest(item, siblingPool(item, list), catalog));
    }
  }
  return { items, tokens, usd: (tokens / 1_000_000) * 0.1 };
}

/* ── Report ──────────────────────────────────────────────────────────── */

const CODE_LABEL = {
  "answer-key": "answer key",
  "lecture-misfit": "wrong lecture",
  "lecture-unsure": "lecture?",
  "near-duplicate": "near-duplicate",
  "item-defect": "unfair item",
  "no-key": "no key",
  "no-options": "no options",
  "key-out-of-range": "key out of range",
  "duplicate-option": "duplicate option",
  "no-explanation": "no explanation",
  "no-stem": "no stem",
  "lexical-duplicate": "same wording",
  "tag-mismatch": "tag mismatch",
};

export function renderMarkdown({ results, usage, providerName, estimate, startedAt }) {
  const rows = results.flatMap((p) => p.rows);
  const flagged = rows.filter((r) => r.flags.length);
  const byCode = {};
  for (const r of rows) for (const f of r.flags) byCode[f.code] = (byCode[f.code] || 0) + 1;

  const L = [];
  L.push("# Question bank audit — Family Medicine, Per Lecture");
  L.push("");
  L.push(`Run ${startedAt} · model \`${MODEL}\` · provider \`${providerName}\` · read-only`);
  if (providerName === "skip") {
    L.push("");
    L.push("> **No model pass.** Only the deterministic checks ran. The columns the model would fill are absent, not empty.");
  }
  if (providerName === "replay") {
    L.push("");
    L.push("> **Replayed fixture answers, not model output.** This run exercises the pipeline; do not read it as findings.");
  }
  L.push("");
  L.push("## Totals");
  L.push("");
  L.push(`- packs: ${results.length}`);
  L.push(`- items: ${rows.length}`);
  L.push(`- items with at least one flag: ${flagged.length} (${((flagged.length / Math.max(rows.length, 1)) * 100).toFixed(1)}%)`);
  L.push(`- model calls: ${usage.calls} · input tokens billed: ${usage.inputTokens + usage.stage2InputTokens}`);
  if (estimate) L.push(`- estimated whole-run cost at $0.10/1M input tokens: $${estimate.usd.toFixed(2)} (${estimate.tokens} tokens over ${estimate.items} items)`);
  L.push("");
  L.push("| flag | count |");
  L.push("| --- | --- |");
  for (const [code, n] of Object.entries(byCode).sort((a, b) => b[1] - a[1])) L.push(`| ${CODE_LABEL[code] || code} | ${n} |`);
  L.push("");

  const chapterIssues = results.filter((p) => p.chapterGaps.length);
  if (chapterIssues.length) {
    L.push("## Chapter ranges");
    L.push("");
    for (const p of chapterIssues) for (const g of p.chapterGaps) L.push(`- ${p.pack.path} — ${g}`);
    L.push("");
  }

  L.push("## Per pack");
  for (const p of results) {
    const hits = p.rows.filter((r) => r.flags.length);
    if (!hits.length) continue;
    L.push("");
    L.push(`### ${p.pack.title}`);
    L.push("");
    L.push(`\`${p.pack.path}\` · ${p.pack.items} items · ${hits.length} flagged`);
    L.push("");
    L.push("| # | id | flag | p | why |");
    L.push("| --- | --- | --- | --- | --- |");
    for (const r of hits) {
      for (const f of r.flags) {
        const stem = clip(r.stem, 70).replace(/\|/g, "\\|");
        L.push(`| ${r.position} | ${r.id} | ${CODE_LABEL[f.code] || f.code} | ${f.probability == null ? "-" : fmt(f.probability)} | ${f.reason.replace(/\|/g, "\\|")} — "${stem}" |`);
      }
    }
  }

  const errors = rows.filter((r) => r.error);
  if (errors.length) {
    L.push("");
    L.push("## Errors");
    for (const e of errors.slice(0, 40)) L.push(`- ${e.id}: ${e.error}`);
  }
  L.push("");
  return L.join("\n");
}

/* ── CLI ─────────────────────────────────────────────────────────────── */

function parseArgs(argv) {
  const out = { provider: "skip", concurrency: 4, out: "/tmp/qbank-audit" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    out[key] = val;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const api = args.api;
  const dir = args.dir;
  const course = args.course || "Family";
  const group = args.group || "Per Lecture";
  const limit = args.limit ? Number(args.limit) : 0;
  const providerName = args.provider;

  const packs = dir ? await loadFromDir({ dir, limit }) : await loadFromApi({ api, course, group, limit });
  if (!packs.length) throw new Error("no packs loaded");

  const catalogFor = (pack) => ({
    course,
    lectures: packs.map((p, i) => ({
      key: `L${String(i + 1).padStart(2, "0")}`,
      title: lectureNameOf(p),
    })),
  });

  const estimate = estimateRun(packs, catalogFor);
  console.log(`packs ${packs.length} · items ${estimate.items} · est. ${estimate.tokens} tokens · est. $${estimate.usd.toFixed(2)}`);

  let provider = async () => ({ answers: {} });
  if (providerName === "gemini") {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY is not set; use --provider skip or --provider replay");
    provider = geminiProvider({ apiKey, base: process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com", log: console.log });
  } else if (providerName === "replay") {
    const file = args.replay || new URL("./fixtures/decisions-replay.json", import.meta.url);
    const answers = JSON.parse(await readFile(file, "utf8"));
    provider = replayProvider(answers);
  }

  const startedAt = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const run = await audit({ packs, provider, providerName, catalogFor, concurrency: Number(args.concurrency), log: (m) => console.log(m) });

  await mkdir(args.out, { recursive: true });
  const md = renderMarkdown({ ...run, providerName, estimate, startedAt });
  await writeFile(join(args.out, "report.md"), md);
  await writeFile(join(args.out, "results.json"), JSON.stringify({ providerName, estimate, usage: run.usage, results: run.results }, null, 1));
  console.log(`wrote ${join(args.out, "report.md")} and results.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
