#!/usr/bin/env node
/**
 * Question-bank audit with Gemini Decision 2 (Decisions API).
 *
 * Runs off a LOCAL copy of the pack data by default and never writes anywhere.
 * Pointing it at a live instance takes --api plus --allow-live, so it cannot
 * happen by accident: export the packs first (see docs/gemini-decision-audit.md).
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
 * Usage (local packs; the key comes from the environment, never a file):
 *   node scripts/audit/qbank-decisions-audit.mjs --dir /tmp/family --provider skip
 *   GEMINI_API_KEY=... node scripts/audit/qbank-decisions-audit.mjs \
 *     --dir /tmp/family --provider gemini --course Family --out /tmp/family-audit
 *
 * Reading a live instance instead needs --api <url> AND --allow-live, and is
 * GET-only; see the hard rule in main().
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
  answerKeyMargin: 0.25, // model's top option must beat the keyed option by this much
  lectureMisfit: 0.35, // P(belongs to this lecture) below this = flag
  lectureUnsure: 0.6, // between misfit and this = review, not flag
  duplicate: 0.65, // P(same question as a sibling) at or above this = flag
  defect: 0.75, // P(unfair item) at or above this = flag
  siblingPool: 6, // lexical prefilter: how many siblings go into the request
  stemChars: 140, // per sibling stem, keeps the shared input small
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
    item.explanation ? `\n\nEXPLANATION ON FILE: ${clip(item.explanation, 300)}` : "\n\nEXPLANATION ON FILE: (none)",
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

/** Stage 3 (analytics): diagnose an item against its measured response data.
 *
 * The payload is aggregates only - per-option share, top-30% share, attempts,
 * skip and flag rates, median and p90 time. No student identifiers, no
 * per-student rows, nothing a person wrote. The model does not measure
 * difficulty here; it says why the measured numbers look the way they do.
 */
export function buildDiagnosisRequest(item, stats, catalog) {
  const optionLines = item.options
    .map((o, i) => {
      const L = LETTERS[i];
      const share = stats.share?.[L];
      const top = stats.topShare?.[L];
      return `${L}. ${clip(o, 160)}${share == null ? "" : `  [chosen ${Math.round(share * 100)}% overall${top == null ? "" : `, ${Math.round(top * 100)}% of top 30%`}]`}`;
    })
    .join("\n");

  const input = [
    "COURSE: ", catalog.course,
    "\nLECTURE: ", item.lecture,
    "\n\nQUESTION: ", item.stem,
    "\n\nOPTIONS (with measured response share):\n", optionLines,
    "\n\nMARKED ANSWER: ", item.correct.map((c) => `${LETTERS[c]}. ${item.options[c] ?? ""}`).join(" ; ") || "(none)",
    item.explanation ? `\n\nEXPLANATION ON FILE: ${clip(item.explanation, 300)}` : "",
    "\n\nMEASURED RESPONSE DATA:",
    `\nattempts: ${stats.attempts}`,
    stats.pCorrect == null ? "" : `\nshare answering correctly: ${Math.round(stats.pCorrect * 100)}%`,
    stats.skipRate == null ? "" : `\nskip rate: ${Math.round(stats.skipRate * 100)}%`,
    stats.flagRate == null ? "" : `\nreport/flag rate: ${Math.round(stats.flagRate * 100)}%`,
    stats.medianMs == null ? "" : `\nmedian response time: ${Math.round(stats.medianMs / 1000)}s`,
    stats.p90Ms == null ? "" : `\np90 response time: ${Math.round(stats.p90Ms / 1000)}s`,
    stats.discrimination == null ? "" : `\ndiscrimination (top 30% minus bottom 30% correct): ${stats.discrimination.toFixed(2)}`,
  ].join("");

  return {
    model: MODEL,
    input,
    questions: {
      diagnosis: {
        type: "choice",
        instructions:
          "Given the measured response data, why is this item behaving the way it does? Choose the single best explanation. The numbers are the measurement; do not restate or re-estimate difficulty.",
        criteria: {
          key_wrong: "The keyed answer is wrong.",
          ambiguous: "The stem is ambiguous, or two options are defensible.",
          distractor_better: "A distractor is genuinely more correct than the keyed answer.",
          not_taught: "The item asks something the lecture does not teach.",
          sound_hard: "The item is sound; it is simply hard.",
          sound_easy: "The item is sound but too easy - padding that teaches nothing.",
          thin_data: "Too few responses to tell.",
        },
      },
    },
  };
}

/* ── Providers ───────────────────────────────────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Token-bucket paced to the API's metered input-token budget.
 *
 * The free tier meters input tokens per minute for this model (50k/min at the
 * time of writing), not requests, so a whole-bank pass has to be paced rather
 * than fanned out. Every request waits until its estimated tokens fit in the
 * trailing 60-second window.
 */
export class TokenPacer {
  constructor({ budgetPerMinute = 45_000, log = () => {} } = {}) {
    this.budget = budgetPerMinute;
    this.log = log;
    this.window = [];
  }
  prune(now) {
    const cut = now - 60_000;
    while (this.window.length && this.window[0].at < cut) this.window.shift();
  }
  used(now) {
    this.prune(now);
    return this.window.reduce((n, e) => n + e.tokens, 0);
  }
  async waitFor(tokens) {
    for (;;) {
      const now = Date.now();
      const used = this.used(now);
      if (used + tokens <= this.budget) {
        const entry = { at: now, tokens };
        this.window.push(entry);
        return entry;
      }
      const oldest = this.window[0];
      const wait = Math.max(250, 60_000 - (now - oldest.at) + 50);
      await sleep(Math.min(wait, 15_000));
    }
  }
  /** Replace a reservation with what the API actually billed. */
  settle(entry, actual) {
    if (entry && Number.isFinite(actual)) entry.tokens = actual;
  }
}

/** Real provider: POST {base}/v1beta/decisions, paced, honours Retry-After. */
export function geminiProvider({ apiKey, base = "https://generativelanguage.googleapis.com", pacer, log = () => {} }) {
  return async function decide(body) {
    const estimate = estimateTokens(body);
    let lastErr;
    for (let attempt = 0; attempt < 6; attempt++) {
      const entry = pacer ? await pacer.waitFor(estimate) : null;
      const res = await fetch(`${base}${ENDPOINT}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const json = await res.json();
        if (pacer) pacer.settle(entry, json?.usage?.total_input_tokens);
        return json;
      }
      const text = await res.text();
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after") || 0);
        const wait = retryAfter ? retryAfter * 1000 + 500 : 30_000;
        log(`429 rate limited, waiting ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        lastErr = new Error(`decisions 429: ${clip(text, 300)}`);
        continue;
      }
      lastErr = new Error(`decisions ${res.status}: ${clip(text, 400)}`);
      if (res.status < 500) break;
      await sleep(1000 * 2 ** attempt);
    }
    throw lastErr;
  };
}

/** Replay provider: canned answers keyed by item id, for plumbing tests. */
export function replayProvider(answers) {
  return async function decide(body, itemId) {
    return answers[itemId] || { answers: {}, usage: { total_input_tokens: 0 } };
  };
}

/* ── State (resumable JSONL) ─────────────────────────────────────────── */

async function readState(path) {
  const rows = new Map();
  let raw = "";
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return rows;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      rows.set(row.id, { ...rows.get(row.id), ...row });
    } catch {
      /* a torn last line from a killed run: ignore it */
    }
  }
  return rows;
}

/* ── Running ─────────────────────────────────────────────────────────── */

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** Phase 1: four questions per item, one request each, appended as they land. */
export async function runMain({ packs, provider, providerName, statePath, concurrency = 4, catalogFor, log = () => {} }) {
  const state = await readState(statePath);
  let calls = 0;
  let tokens = 0;
  for (const pack of packs) {
    const items = itemize(pack);
    const catalog = { ...catalogFor(pack), packChapters: (pack.body.chapters || []).map((c) => `${c.title} (${c.start}-${c.end})`) };
    const todo = items.filter((i) => !state.get(i.id)?.model);
    if (!todo.length) {
      log(`${pack.path}: already done`);
      continue;
    }
    const { appendFile } = await import("node:fs/promises");
    const rows = await mapLimit(todo, concurrency, async (item) => {
      const pool = siblingPool(item, items);
      const row = {
        ...pickItem(item),
        packPath: pack.path,
        packTitle: pack.body.title || pack.title,
        lectureNumber: item.lectureNumber,
        pre: preChecks(item, items),
      };
      if (providerName === "skip") return row;
      try {
        const res = await provider(buildRequest(item, pool, catalog), item.id);
        calls++;
        tokens += res?.usage?.total_input_tokens || 0;
        row.model = summarise(res, item, pool);
        row.usage = res?.usage?.total_input_tokens || 0;
      } catch (err) {
        row.error = String(err.message || err);
      }
      // Append as each item lands: a killed run loses at most the in-flight items.
      await appendFile(statePath, JSON.stringify(row) + "\n");
      return row;
    });
    for (const r of rows) state.set(r.id, { ...state.get(r.id), ...r });
    log(`${pack.path}: ${rows.length}/${items.length} items, ${calls} calls, ${tokens} tokens`);
  }
  return { calls, tokens };
}

async function appendLines(path, rows) {
  const { appendFile } = await import("node:fs/promises");
  await appendFile(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

/** Phase 2: name the likely lecture home for items the model says are misfiled. */
export async function runHome({ packs, provider, statePath, concurrency = 4, catalogFor, log = () => {} }) {
  const state = await readState(statePath);
  const packsByPath = new Map(packs.map((p) => [p.path, p]));
  const misfits = [...state.values()].filter(
    (r) => r.model && r.model.lectureFit != null && r.model.lectureFit < THRESHOLDS.lectureMisfit && !r.home,
  );
  if (!misfits.length) return { calls: 0, tokens: 0, items: 0 };
  let calls = 0;
  let tokens = 0;
  const { appendFile } = await import("node:fs/promises");
  const rows = await mapLimit(misfits, concurrency, async (row) => {
    const pack = packsByPath.get(row.packPath);
    const item = itemize(pack).find((i) => i.id === row.id);
    if (!item) return null;
    const catalog = { ...catalogFor(pack), packChapters: [] };
    let out;
    try {
      const res = await provider(buildHomeRequest(item, catalog), `${item.id}#home`);
      calls++;
      tokens += res?.usage?.total_input_tokens || 0;
      out = { id: row.id, home: res?.answers?.lecture_home || null, homeUsage: res?.usage?.total_input_tokens || 0 };
    } catch (err) {
      out = { id: row.id, homeError: String(err.message || err) };
    }
    await appendFile(statePath, JSON.stringify(out) + "\n");
    return out;
  });
  log(`stage 2: ${misfits.length} misfits, ${calls} calls, ${tokens} tokens`);
  return { calls, tokens, items: misfits.length };
}

/** Phase 3: diagnosis for items whose statistics already look wrong. */
export async function runDiagnose({ packs, stats, provider, statePath, concurrency = 4, catalogFor, log = () => {} }) {
  const byId = new Map();
  for (const pack of packs) for (const item of itemize(pack)) byId.set(item.id, { item, pack });
  const entries = Object.entries(stats).filter(([id, s]) => byId.has(id) && s);
  let calls = 0;
  let tokens = 0;
  const rows = await mapLimit(entries, concurrency, async ([id, s]) => {
    const { item, pack } = byId.get(id);
    const catalog = { ...catalogFor(pack), packChapters: [] };
    try {
      const res = await provider(buildDiagnosisRequest(item, s, catalog), `${id}#diagnose`);
      calls++;
      tokens += res?.usage?.total_input_tokens || 0;
      return { id, diagnosis: res?.answers?.diagnosis || null, diagnosisUsage: res?.usage?.total_input_tokens || 0 };
    } catch (err) {
      return { id, diagnosisError: String(err.message || err) };
    }
  });
  await appendLines(statePath, rows.filter(Boolean));
  log(`diagnose: ${entries.length} items, ${calls} calls, ${tokens} tokens`);
  return { calls, tokens, items: entries.length };
}

/* ── Judging + report ────────────────────────────────────────────────── */

/** Turn model answers + pre-checks into flat, readable flags. */
export function judge(row) {
  const flags = row.pre.map((p) => ({ source: "check", code: p.code, probability: null, reason: p.detail }));
  const m = row.model;
  if (!m) return flags;
  const keyed = row.correct[0];
  const keyLetter = keyed != null ? LETTERS[keyed] : null;

  // Answer key: only when the model prefers a DIFFERENT option by a stated
  // margin over the keyed one. "Keeps the key but is only 0.4 sure" is a hard
  // question, not a defect, and mixing the two teaches a reader to distrust
  // the list.
  if (m.answerKey && keyLetter) {
    const p = m.answerKey.pKeyed ?? 0;
    const top = m.answerKey.top;
    const margin = (m.answerKey.pTop ?? 0) - p;
    if (top && top !== keyLetter && margin >= THRESHOLDS.answerKeyMargin) {
      flags.push({
        source: "model",
        code: "answer-key",
        probability: m.answerKey.pTop,
        margin,
        reason: `model prefers ${top} (${fmt(m.answerKey.pTop)}) over the keyed ${keyLetter} (${fmt(p)}), margin ${fmt(margin)}`,
      });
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
    flags.push({ source: "model", code: "near-duplicate", probability: m.duplicate.pTop, reason: `same question as ${m.duplicate.top} (${fmt(m.duplicate.pTop)})` });
  }
  if (m.defect != null && m.defect >= THRESHOLDS.defect) {
    flags.push({ source: "model", code: "item-defect", probability: m.defect, reason: `P(unfair or unanswerable as written) = ${fmt(m.defect)}` });
  }
  return flags;
}

const fmt = (p) => (p == null ? "n/a" : Number(p).toFixed(2));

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
  return {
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
}

/* ── Cost model ──────────────────────────────────────────────────────── */

/** Rough token count for pacing and the pre-run estimate. Responses report the
 *  exact usage; this is only for planning. */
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

const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : "n/a");

/** Model-vs-checks agreement: the part that says whether the model earns its keep. */
function agreement(rows) {
  const modelFlagged = rows.filter((r) => r.flags.some((f) => f.source === "model"));
  const checkFlagged = rows.filter((r) => r.flags.some((f) => f.source === "check"));
  const both = rows.filter((r) => r.flags.some((f) => f.source === "model") && r.flags.some((f) => f.source === "check"));
  const modelOnly = modelFlagged.filter((r) => !r.flags.some((f) => f.source === "check"));
  const checkOnly = checkFlagged.filter((r) => !r.flags.some((f) => f.source === "model"));
  return { modelFlagged, checkFlagged, both, modelOnly, checkOnly };
}

/** Histogram of a 0..1 model probability, bucketed at 0.1. */
function hist(values) {
  const buckets = Array.from({ length: 10 }, () => 0);
  for (const v of values) if (v != null) buckets[Math.min(9, Math.floor(v * 10))]++;
  return buckets;
}

export function renderMarkdown({ rows, packs, usage, providerName, estimate, startedAt, costUsd }) {
  const flagged = rows.filter((r) => r.flags.length);
  const byCode = {};
  for (const r of rows) for (const f of r.flags) byCode[f.code] = (byCode[f.code] || 0) + 1;
  const agg = agreement(rows);

  const L = [];
  L.push("# Question bank audit — Family Medicine, Per Lecture");
  L.push("");
  L.push(`Run ${startedAt} · model \`${MODEL}\` · provider \`${providerName}\` · read-only`);
  L.push("");
  L.push("Every line below was composed in code from the model's probabilities and the item it was");
  L.push("asked about. The model returns numbers, not sentences: there is no model-authored text here.");
  L.push("");
  if (providerName === "skip") {
    L.push("> **No model pass.** Only the deterministic checks ran. The model columns are absent, not empty.");
    L.push("");
  }
  if (providerName === "replay") {
    L.push("> **Replayed fixture answers, not model output.** Pipeline test; do not read it as findings.");
    L.push("");
  }

  L.push("## Totals");
  L.push("");
  L.push(`- packs: ${packs.length}`);
  L.push(`- items: ${rows.length}`);
  L.push(`- items with at least one flag: ${flagged.length} (${pct(flagged.length, rows.length)})`);
  L.push(`- items flagged by the model: ${agg.modelFlagged.length} (${pct(agg.modelFlagged.length, rows.length)})`);
  L.push(`- items flagged by deterministic checks only: ${agg.checkOnly.length}`);
  L.push(`- items flagged by both: ${agg.both.length}`);
  L.push(`- model calls: ${usage.calls} · input tokens: ${usage.inputTokens}`);
  if (estimate) L.push(`- planned from the real prompt shape: ${estimate.tokens} tokens over ${estimate.items} items`);
  if (costUsd != null) L.push(`- cost at $0.10/1M input tokens: $${costUsd.toFixed(3)}`);
  L.push("");
  L.push("| flag | count |");
  L.push("| --- | --- |");
  for (const [code, n] of Object.entries(byCode).sort((a, b) => b[1] - a[1])) L.push(`| ${CODE_LABEL[code] || code} | ${n} |`);
  L.push("");

  // Model probabilities, so a reader can see where the thresholds sit.
  const keys = rows.map((r) => r.model?.answerKey?.pKeyed).filter((v) => v != null);
  const fits = rows.map((r) => r.model?.lectureFit).filter((v) => v != null);
  const dups = rows.map((r) => r.model?.duplicate?.top && r.model.duplicate.top !== "none" ? r.model.duplicate.pTop : null).filter((v) => v != null);
  const defects = rows.map((r) => r.model?.defect).filter((v) => v != null);
  if (keys.length) {
    L.push("## Where the probabilities landed");
    L.push("");
    L.push("Buckets are 0.0–0.9 then 1.0. `P(key)` is the probability on the marked answer; a value below");
    L.push(`${THRESHOLDS.answerKeyWrong} is the answer-key flag. \`P(lecture)\` below ${THRESHOLDS.lectureMisfit} is the misfit flag.`);
    L.push("");
    L.push("| bucket | P(key) | P(lecture fit) | P(same as sibling) | P(unfair item) |");
    L.push("| --- | --- | --- | --- | --- |");
    const h = [hist(keys), hist(fits), hist(dups), hist(defects)];
    for (let b = 0; b < 10; b++) L.push(`| ${b / 10}–${b / 10 + 0.1} | ${h[0][b]} | ${h[1][b]} | ${h[2][b]} | ${h[3][b]} |`);
    L.push("");
  }

  if (agg.modelOnly.length) {
    L.push("## Model flags with no deterministic signal");
    L.push("");
    L.push("These are the items only a judgment over the content could have found. If this list is");
    L.push("mostly noise, the model is not earning its cost; if it is mostly real, it is.");
    L.push("");
    for (const r of agg.modelOnly.slice(0, 60)) {
      const f = r.flags.filter((x) => x.source === "model")[0];
      L.push(`- ${r.packTitle} · #${r.position} · ${r.id} — ${CODE_LABEL[f.code] || f.code} (${f.probability == null ? "-" : fmt(f.probability)}): ${f.reason} — "${clip(r.stem, 90)}"`);
    }
    if (agg.modelOnly.length > 60) L.push(`- … and ${agg.modelOnly.length - 60} more (see results.json)`);
    L.push("");
  }

  // Tags versus the model's lecture judgement. Today's misfiled questions had
  // tags that matched the pack, so "does the tag name this lecture" is useless;
  // the number that matters is how often the model disagrees with a confident tag.
  const lectureTitles = packs.map((p) => ({ key: `L${String(packs.indexOf(p) + 1).padStart(2, "0")}`, title: lectureNameOf(p) }));
  const titleOf = (key) => lectureTitles.find((l) => l.key === key)?.title || key;
  const misfits = rows.filter((r) => r.flags.some((f) => f.code === "lecture-misfit"));
  if (misfits.length) {
    const names = (text, title) => {
      const words = String(title).toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 3);
      const blob = String(text).toLowerCase();
      return words.length > 0 && words.some((w) => blob.includes(w));
    };
    let tagAgreesWithPack = 0;
    let tagNamesHome = 0;
    let taggedOtherwise = 0;
    let homeKnown = 0;
    for (const r of misfits) {
      const tagBlob = (r.tags || []).join(" | ") + " " + (r.packTitle || "");
      if (names(tagBlob, r.lecture)) tagAgreesWithPack++;
      else taggedOtherwise++;
      if (r.home?.choice && r.home.choice !== "L00") {
        homeKnown++;
        if (names(tagBlob, titleOf(r.home.choice))) tagNamesHome++;
      }
    }
    L.push("## Tags versus the model on misfiled items");
    L.push("");
    L.push(`- items flagged as filed under the wrong lecture: ${misfits.length}`);
    L.push(`- of those, the tags name the pack's own lecture (the tag check passes, the model disagrees with it): ${tagAgreesWithPack}`);
    L.push(`- of those, the tags name some other lecture: ${taggedOtherwise}`);
    L.push(`- with a named likely home: ${homeKnown}; the tags name that home lecture in ${tagNamesHome} of them`);
    L.push("");
  }

  const keptKey = rows.filter((r) => r.model?.answerKey && r.correct?.[0] != null && r.model.answerKey.top === LETTERS[r.correct[0]] && (r.model.answerKey.pKeyed ?? 1) < THRESHOLDS.answerKeyWrong);
  if (keptKey.length) {
    L.push(`> ${keptKey.length} items had the model keeping the keyed answer but at low confidence. Those are hard questions, not defects, and are deliberately not flagged.`);
    L.push("");
  }

  const chapterIssues = packs.map((p) => ({ path: p.path, gaps: chapterGaps(p) })).filter((p) => p.gaps.length);
  if (chapterIssues.length) {
    L.push("## Chapter ranges");
    L.push("");
    for (const p of chapterIssues) for (const g of p.gaps) L.push(`- ${p.path} — ${g}`);
    L.push("");
  }

  L.push("## Per pack");
  const byPack = new Map();
  for (const r of rows) {
    if (!byPack.has(r.packPath)) byPack.set(r.packPath, []);
    byPack.get(r.packPath).push(r);
  }
  for (const pack of packs) {
    const list = (byPack.get(pack.path) || []).sort((a, b) => String(a.position).localeCompare(String(b.position), "en", { numeric: true }));
    const hits = list.filter((r) => r.flags.length);
    if (!hits.length) continue;
    L.push("");
    L.push(`### ${pack.body.title || pack.title}`);
    L.push("");
    L.push(`\`${pack.path}\` · ${list.length} items · ${hits.length} flagged`);
    L.push("");
    L.push("| # | id | flag | p | why |");
    L.push("| --- | --- | --- | --- | --- |");
    for (const r of hits) {
      for (const f of r.flags) {
        L.push(`| ${r.position} | ${r.id} | ${CODE_LABEL[f.code] || f.code} | ${f.probability == null ? "-" : fmt(f.probability)} | ${f.reason.replace(/\|/g, "\\|")} — "${clip(r.stem, 70).replace(/\|/g, "\\|")}" |`);
      }
    }
  }

  const errors = rows.filter((r) => r.error || r.homeError);
  if (errors.length) {
    L.push("");
    L.push("## Errors");
    for (const e of errors.slice(0, 40)) L.push(`- ${e.id}: ${e.error || e.homeError}`);
  }
  L.push("");
  return L.join("\n");
}

/* ── CLI ─────────────────────────────────────────────────────────────── */

function parseArgs(argv) {
  const out = { provider: "skip", concurrency: 4, out: "/tmp/qbank-audit", phase: "all" };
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

  // HARD RULE: this harness runs off a local copy of the pack data. Reaching a
  // live instance needs BOTH --api and --allow-live, so a live call can never
  // happen by default or by a typo, and a person has to have said so.
  if (api && args["allow-live"] !== "true") {
    throw new Error(
      "refusing to read a live instance: pass --allow-live only when a person has explicitly allowed it, " +
        "otherwise export the packs to a directory and use --dir",
    );
  }
  if (!dir && !api) {
    throw new Error("no source: pass --dir <local pack directory> (preferred) or --api with --allow-live");
  }
  const course = args.course || "Family";
  const group = args.group || "Per Lecture";
  const limit = args.limit ? Number(args.limit) : 0;
  const providerName = args.provider;
  const phase = args.phase;

  let packs = dir ? await loadFromDir({ dir, limit }) : await loadFromApi({ api, course, group, limit });
  if (!packs.length) throw new Error("no packs loaded");
  const allPacks = packs;
  if (args["pack-from"] || args["pack-to"]) {
    const from = Number(args["pack-from"] || 1);
    const to = Number(args["pack-to"] || packs.length);
    packs = packs.slice(from - 1, to);
  }

  await mkdir(args.out, { recursive: true });
  const statePath = args.state || join(args.out, "state.jsonl");
  const catalogFor = (pack) => ({
    course,
    lectures: allPacks.map((p, i) => ({ key: `L${String(i + 1).padStart(2, "0")}`, title: lectureNameOf(p) })),
  });

  let provider = async () => ({ answers: {} });
  let pacer = null;
  if (phase === "report") {
    // Report-only rebuilds from the saved state; no key needed.
  } else if (providerName === "gemini") {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY is not set; use --provider skip or --provider replay");
    pacer = new TokenPacer({ budgetPerMinute: Number(args["tokens-per-minute"] || 45_000), log: console.log });
    // The key travels in a header to this base, so an override must stay
    // https (localhost http is allowed for a local stub in tests).
    const base = process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com";
    const baseUrl = new URL(base);
    if (baseUrl.protocol !== "https:" && !(baseUrl.protocol === "http:" && ["localhost", "127.0.0.1"].includes(baseUrl.hostname))) {
      throw new Error(`GEMINI_BASE must be https (got ${baseUrl.protocol}//${baseUrl.host}); refusing to send the API key there`);
    }
    provider = geminiProvider({ apiKey, base, pacer, log: console.log });
  } else if (providerName === "replay") {
    const file = args.replay || new URL("./fixtures/decisions-replay.json", import.meta.url);
    provider = replayProvider(JSON.parse(await readFile(file, "utf8")));
  }

  const usage = { calls: 0, inputTokens: 0 };
  if (phase === "all" || phase === "main") {
    const r = await runMain({ packs, provider, providerName, statePath, concurrency: Number(args.concurrency), catalogFor, log: (m) => console.log(m) });
    usage.calls += r.calls;
    usage.inputTokens += r.tokens;
  }
  if (phase === "all" || phase === "home") {
    const r = await runHome({ packs: allPacks, provider, statePath, concurrency: Number(args.concurrency), catalogFor, log: (m) => console.log(m) });
    usage.calls += r.calls;
    usage.inputTokens += r.tokens;
  }
  if (phase === "diagnose") {
    const stats = JSON.parse(await readFile(args.stats, "utf8"));
    const r = await runDiagnose({ packs: allPacks, stats, provider, statePath, concurrency: Number(args.concurrency), catalogFor, log: (m) => console.log(m) });
    usage.calls += r.calls;
    usage.inputTokens += r.tokens;
  }
  if (phase === "all" || phase === "report") {
    const state = await readState(statePath);
    const rows = [...state.values()].filter((r) => r.packPath && allPacks.some((p) => p.path === r.packPath));
    for (const r of rows) r.flags = judge(r);
    const billed = rows.reduce((n, r) => n + (r.usage || 0) + (r.homeUsage || 0), 0);
    const estimate = estimateRun(allPacks, catalogFor);
    const startedAt = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
    const md = renderMarkdown({ rows, packs: allPacks, usage: { calls: usage.calls, inputTokens: billed || usage.inputTokens }, providerName, estimate, startedAt, costUsd: (billed || 0) / 10_000_000 });
    await writeFile(join(args.out, "report.md"), md);
    await writeFile(join(args.out, "results.json"), JSON.stringify({ providerName, estimate, usage: { ...usage, billed }, rows }, null, 1));
    console.log(`report: ${rows.length} items, ${billed} billed tokens, $${((billed || 0) / 10_000_000).toFixed(3)}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
