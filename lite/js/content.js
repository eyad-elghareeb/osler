/**
 * Osler Lite — content tree + question pool.
 *
 * A port of the pieces of `@/lib/osler/content.ts` and
 * `@/lib/osler/qbank-pool.ts` the Q-Bank client needs:
 *
 *   - walk the category manifest's folder tree
 *   - fetch a leaf pack's data files and merge them into one content object
 *   - flatten any content shape (quiz / bank / written / mixed) into the
 *     generic question list the session renders
 */

import { CATEGORY } from "./config.js";
import { fetchPackFile } from "./api.js";

/* ── Tree helpers ─────────────────────────────────────────────────────── */

/** Find a node by uid anywhere in the tree. */
export function findNode(nodes, uid) {
  for (const node of nodes ?? []) {
    if (node.uid === uid) return node;
    const hit = node.items?.length ? findNode(node.items, uid) : null;
    if (hit) return hit;
  }
  return null;
}

/* ── Pack loading ─────────────────────────────────────────────────────── */

const FILE_TYPE_KEYS = {
  questions: "quiz",
  passages: "bank",
  prompts: "written",
};

function inferTypeFromFiles(files) {
  for (const f of files ?? []) {
    const base = f.replace(/\.[^.]+$/, "");
    if (FILE_TYPE_KEYS[base]) return FILE_TYPE_KEYS[base];
  }
  return "quiz";
}

/**
 * Fetch every JSON data file of a leaf pack and merge them into one
 * content object (array fields concatenate, `type` is preserved).
 */
export async function loadPack(node) {
  const files = (node.files ?? []).filter((f) => f.endsWith(".json"));
  if (!files.length) throw new Error(`No JSON data files in ${node.path}`);

  const results = await Promise.all(files.map((file) => fetchPackFile(node, file)));

  const merged = {};
  for (const data of results) {
    for (const [key, value] of Object.entries(data ?? {})) {
      if (Array.isArray(value)) {
        if (!merged[key]) merged[key] = [];
        merged[key].push(...value);
      } else if (typeof value === "string" && key === "type") {
        merged[key] = value;
      } else if (merged[key] === undefined && key === "meta") {
        merged[key] = value;
      }
    }
  }

  const type = node.type || inferTypeFromFiles(files);
  const content = { ...merged, type };
  content.meta = {
    uid: node.uid,
    title: node.title,
    description: node.description,
    lang: node.lang,
    ...(merged.meta ?? {}),
  };
  return content;
}

/* ── Question pool ────────────────────────────────────────────────────── */

function normalizeImages(raw) {
  if (!raw) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  const out = list
    .map((item) => (typeof item === "string" ? { src: item } : item))
    .filter((item) => item && item.src);
  return out.length ? out : undefined;
}

function normalizeChoiceImages(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((item) => normalizeImages(item));
}

/** Resolve a question's chapter from the pack's `chapters` array. */
function resolveChapter(chapters, q, index) {
  if (!chapters?.length) {
    return { chapter: q.chapter, chapterId: q.chapterId };
  }
  for (const ch of chapters) {
    if (ch.questionIds && q.id && ch.questionIds.includes(q.id)) {
      return { chapter: ch.title, chapterId: ch.id };
    }
    if (ch.passageIds && q.passageId && ch.passageIds.includes(q.passageId)) {
      return { chapter: ch.title, chapterId: ch.id };
    }
    if (ch.start != null && ch.end != null && index >= ch.start && index <= ch.end) {
      return { chapter: ch.title, chapterId: ch.id };
    }
    if (ch.from != null && ch.to != null && index >= ch.from && index <= ch.to) {
      return { chapter: ch.title, chapterId: ch.id };
    }
    const range = typeof ch.range === "string" && /(\d+)\s*[-–—:]\s*(\d+)/.exec(ch.range);
    if (range) {
      const start = Math.min(Number(range[1]), Number(range[2]));
      const end = Math.max(Number(range[1]), Number(range[2]));
      if (index >= start && index <= end) return { chapter: ch.title, chapterId: ch.id };
    }
  }
  return { chapter: q.chapter, chapterId: q.chapterId };
}

/**
 * Flatten any content shape into the generic question list the session
 * renders. Mirrors `contentToQuestions` in the host app.
 */
export function contentToQuestions(content, node) {
  const out = [];
  const chapters = content.chapters;
  const source = {
    sourceUid: node?.uid,
    sourceTitle: node?.title,
    sourcePath: node?.path,
    sourceCategory: CATEGORY,
  };

  const addMcq = (q, passage) => {
    const index = out.length + 1;
    const { chapter, chapterId } = resolveChapter(
      chapters,
      {
        id: q.id,
        chapter: q.chapter ?? passage?.chapter,
        chapterId: q.chapterId ?? passage?.chapterId,
        passageId: q.passageId ?? passage?.id,
      },
      index,
    );
    const rawChoiceImages = Array.isArray(q.choiceImages)
      ? q.choiceImages
      : (q.options ?? []).map((_o, i) => q.choiceImages?.[i]);

    out.push({
      id: q.id ?? `q${index}`,
      stem: passage?.content
        ? `${passage.content}\n\n${q.question ?? q.stem ?? ""}`
        : (q.question ?? q.stem ?? ""),
      images: normalizeImages(passage?.images ?? q.images ?? q.image),
      choiceImages: normalizeChoiceImages(rawChoiceImages),
      choices: q.options ?? q.choices ?? [],
      correct: typeof q.correct === "number" ? q.correct : 0,
      explanation: q.explanation ?? "",
      explanationImages: normalizeImages(q.explanationImages ?? q.explanationImage),
      tags: q.tags,
      difficulty: q.difficulty ? `${q.difficulty}/5` : undefined,
      chapter,
      chapterId,
      ...source,
    });
  };

  const addWritten = (p) => {
    const index = out.length + 1;
    const { chapter, chapterId } = resolveChapter(
      chapters,
      { id: p.id, chapter: p.chapter, chapterId: p.chapterId },
      index,
    );
    out.push({
      id: p.id ?? `p${index}`,
      stem: p.prompt ?? p.question ?? "",
      choices: [],
      correct: -1,
      modelAnswer: p.modelAnswer,
      explanation:
        p.explanation ??
        (Array.isArray(p.rubric) && p.rubric.length
          ? `Self-grading rubric:\n${p.rubric.map((r, i) => `${i + 1}. ${r}`).join("\n")}`
          : ""),
      rubric: Array.isArray(p.rubric) ? p.rubric : undefined,
      tags: p.tags,
      difficulty: p.difficulty ? `${p.difficulty}/5` : undefined,
      chapter,
      chapterId,
      ...source,
    });
  };

  const addEmqSet = (set) => {
    const options = Array.isArray(set.options) ? [...set.options] : [];
    const stems = Array.isArray(set.stems) ? set.stems : [];
    stems.forEach((s, si) => {
      const index = out.length + 1;
      const { chapter, chapterId } = resolveChapter(
        chapters,
        { id: s.id, chapter: s.chapter ?? set.chapter, chapterId: s.chapterId ?? set.chapterId },
        index,
      );
      const diff = s.difficulty ?? set.difficulty;
      out.push({
        id: s.id ?? `emq${index}`,
        stem: s.question ?? "",
        images: normalizeImages(s.images ?? set.images),
        choices: options,
        correct: typeof s.correct === "number" ? s.correct : 0,
        explanation: s.explanation ?? "",
        explanationImages: normalizeImages(s.explanationImages),
        tags: s.tags ?? set.tags,
        difficulty: diff ? `${diff}/5` : undefined,
        chapter,
        chapterId,
        emqSetId: set.id,
        emqTheme: set.theme,
        emqInstruction: set.instruction,
        emqIndex: si,
        emqTotal: stems.length,
        ...source,
      });
    });
  };

  const type = content.type;

  if (type === "quiz") {
    for (const q of content.questions ?? []) {
      if (Array.isArray(q.options) && q.options.length) addMcq(q);
      else if (q.rubric || q.modelAnswer || q.prompt) addWritten(q);
      else addMcq(q);
    }
    for (const set of content.emqs ?? []) addEmqSet(set);
    for (const p of content.prompts ?? []) addWritten(p);
  } else if (type === "bank") {
    for (const passage of content.passages ?? []) {
      for (const q of passage.questions ?? []) addMcq(q, passage);
    }
    for (const q of content.questions ?? []) {
      if (Array.isArray(q.options) && q.options.length) addMcq(q);
      else if (q.rubric || q.modelAnswer || q.prompt) addWritten(q);
      else addMcq(q);
    }
    for (const set of content.emqs ?? []) addEmqSet(set);
    for (const p of content.prompts ?? []) addWritten(p);
  } else if (type === "written") {
    for (const p of content.prompts ?? []) addWritten(p);
    for (const q of content.questions ?? []) addMcq(q);
  } else if (type === "mixed") {
    for (const passage of content.passages ?? []) {
      for (const q of passage.questions ?? []) addMcq(q, passage);
    }
    for (const q of content.questions ?? []) {
      if (q.type === "written" || (!q.options && (q.rubric || q.modelAnswer || q.prompt))) addWritten(q);
      else addMcq(q);
    }
    for (const set of content.emqs ?? []) addEmqSet(set);
    for (const p of content.prompts ?? []) addWritten(p);
  } else {
    // Unknown shape — treat anything with an `questions` array as a quiz.
    for (const q of content.questions ?? []) addMcq(q);
    for (const set of content.emqs ?? []) addEmqSet(set);
  }

  return out;
}
