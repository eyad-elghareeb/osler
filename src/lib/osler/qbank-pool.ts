/**
 * Osler QBank shared question-pool utilities.
 *
 * Single source of truth for:
 *   - converting AnyContent → flat question list (`contentToQuestions`)
 *   - counting questions in a pack (`countQuestions`)
 *   - merging multiple packs into one pool (`buildQuestionPool`)
 *   - filtering by question-level tags (`filterPoolByTags`)
 *   - filtering by stored progress (`filterPoolByProgress`)
 *   - picking N questions in sequential/random order (`pickQuestions`)
 *
 * Used by:
 *   - Content tab (for stats/counts)
 *   - Create Test tab (for source picker + build action)
 *   - Previous Tests / Review (for reconstructing saved sessions)
 *   - Tracker tab (for building review sessions from selections)
 *
 * Constraints enforced here (see `osler-qbank-rework-plan.md` §2):
 *   - `buildQuestionPool` merges `quiz` + `bank` + `written` + `mixed` packs freely.
 *     MCQ and written questions coexist in the same pool; per-question
 *     detection (`correct >= 0` for MCQ, rubric/modelAnswer for written)
 *     drives the rendering branch at runtime.
 */

import type {
  AnyContent,
  BankContent,
  BankPassage,
  BankQuestion,
  ContentChapter,
  ContentImage,
  EmqSet,
  Exhibit,
  EngineType,
  FlashcardContent,
  MixedContent,
  OsceContent,
  QuizContent,
  QuizQuestion,
  WrittenContent,
  WrittenPrompt,
  RubricItem,
  ContentTreeNode,
  ProgressResolution,
} from "./types";
import { storage } from "./storage";
import { mergeRelatedArticles } from "./related-articles";

/** Number of scored stems across a pack's EMQ sets (1 point per stem). */
export function countEmqStems(emqs: EmqSet[] | undefined): number {
  if (!Array.isArray(emqs)) return 0;
  return emqs.reduce((n, s) => n + (Array.isArray(s?.stems) ? s.stems.length : 0), 0);
}

/** Map an engine type to its content category folder (mirrors content.ts). */
function categoryFolderForEngine(type: EngineType): string {
  const map: Record<string, string> = {
    quiz: "qbank",
    bank: "qbank",
    written: "qbank",
    mixed: "qbank",
    flashcard: "flashcard",
    osce: "osce",
    library: "library",
    video: "videos",
  };
  return map[type] ?? type;
}

/* ── Types ──────────────────────────────────────────────────────────── */

export interface PoolQuestionChild {
  id: string;
  label?: string;
  question?: string;
  modelAnswer?: string;
  rubric?: string[];
  explanation?: string;
}

export interface PoolQuestion {
  id: string;
  /**
   * The question's site-wide number (bare digits), straight from the content
   * file. Absent on content published before the corpus was numbered; readers
   * then fall back to the pack-local `id` and say so by not labelling it.
   */
  qid?: string;
  stem: string;
  /** Optional image(s) shown above the stem (resolved against the source pack). */
  images?: ContentImage | ContentImage[];
  /** Optional image(s) shown above a specific choice, keyed by 0-based index. */
  choiceImages?: (ContentImage | ContentImage[] | undefined)[];
  choices: string[];
  correct: number; // -1 for non-MCQ; for multi-select this is the first correct index
  /** Multi-select items grade against this set instead of `correct`. */
  multiple?: boolean;
  correctOptions?: number[];
  minSelect?: number;
  maxSelect?: number;
  scoring?: "all-or-nothing" | "partial";
  explanation: string;
  /** Released exam item the student left blank — verdict must stay neutral. */
  skipped?: boolean;
  /** Optional image(s) shown below the explanation. */
  explanationImages?: ContentImage | ContentImage[];
  /** UWorld-style supporting exhibits (HTML tables, documents, media, iframes). */
  exhibits?: Exhibit[];
  modelAnswer?: string;
  tags?: string[];
  /** Library articles linked to this question (authored; see types.ts). */
  relatedArticles?: string[];
  difficulty?: string;
  rubric?: RubricItem[];
  /** Declared full credit for a written item; defaults to summed rubric points. */
  maxScore?: number;
  redFlags?: string[];
  differential?: string[];
  children?: PoolQuestionChild[];
  chapter?: string;
  chapterId?: string;
  /**
   * EMQ linkage — set when this pool item is a stem of an extended-matching
   * set (mirrors how passage sub-questions stay linked to their passage).
   * `choices` already holds the shared option list, so these fields only
   * carry the grouping needed to render the theme banner.
   */
  emqSetId?: string;
  emqTheme?: string;
  emqInstruction?: string;
  /** 0-based position of this stem inside its set. */
  emqIndex?: number;
  /** Number of stems in the set. */
  emqTotal?: number;
  /**
   * Originating pack uid. Always set when produced by `buildQuestionPool`.
   * May be undefined for legacy single-pack paths that call `contentToQuestions`
   * without passing a source — callers must fall back to `session.itemId`.
   */
  sourceUid?: string;
  /** Title of the originating pack. */
  sourceTitle?: string;
  /** Content-relative folder path of the originating pack (for asset resolution). */
  sourcePath?: string;
  /** Category folder of the originating pack (qbank / flashcard / osce / …). */
  sourceCategory?: string;
  /**
   * Set when this question came from a D1 question bank. In a tutor sitting
   * the key rides with the question (`correct`/`correctOptions` set) so
   * feedback is instant; in a timed sitting it never reaches the browser
   * (`correct` stays -1 until the server grades the submitted answer and
   * the verdict is patched in). Either way the submitted answer is graded
   * and recorded through the bank answer endpoint.
   */
  d1BankId?: string;
  /** Source bank's published pass rate, patched in when the server grades;
   *  undefined on a bank question means that recording has not landed yet. */
  d1SourceRate?: { passRate: number; sample: number | null } | null;
}

export interface ChapterSummary {
  id: string;
  title: string;
  count: number;
}

export type ProgressFilter = "new" | "wrong" | "flagged";
export type OnlyMode =
  | "all"
  | ProgressFilter
  | "new+wrong"
  | "new+flagged"
  | "wrong+flagged"
  | "new+wrong+flagged";
export type OrderMode = "sequential" | "random";
export type { ProgressResolution };

const PROGRESS_FILTER_ORDER: ProgressFilter[] = ["new", "wrong", "flagged"];

/**
 * Written prompts may carry their rubric as plain strings or as
 * review objects (`{ id, criterion, maxPoints }` — the published house
 * schema). Every renderer and grader wants the display text, and nothing
 * wants `[object Object]` or a `toLocaleLowerCase` TypeError, so both
 * shapes normalize here once.
 */
export function rubricText(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .map((r) => {
      if (typeof r === "string") return r;
      if (r && typeof r === "object") {
        const o = r as { criterion?: unknown; label?: unknown; text?: unknown };
        return String(o.criterion ?? o.label ?? o.text ?? "");
      }
      return "";
    })
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/** Display label for one rubric item of either shape. */
export function rubricLabel(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const o = item as { criterion?: unknown; label?: unknown; text?: unknown };
    return String(o.criterion ?? o.label ?? o.text ?? "");
  }
  return String(item ?? "");
}

/** Preserve structured rubric rows (criterion + points) through the pool. */
export function rubricItems(raw: unknown): RubricItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .map((r): RubricItem | "" => {
      if (typeof r === "string") return r;
      if (r && typeof r === "object") {
        const o = r as { criterion?: unknown; label?: unknown; text?: unknown; points?: unknown; maxPoints?: unknown };
        const criterion = String(o.criterion ?? o.label ?? o.text ?? "");
        const points = Number(o.points ?? o.maxPoints);
        return criterion ? { criterion, points: Number.isFinite(points) && points >= 0 ? points : 1 } : "";
      }
      return "";
    })
    .filter((r): r is RubricItem => r !== "" && r !== undefined);
  return items.length > 0 ? items : undefined;
}

export function progressFiltersForMode(mode: OnlyMode): ProgressFilter[] {
  return mode === "all" ? [] : mode.split("+").filter(
    (filter): filter is ProgressFilter => PROGRESS_FILTER_ORDER.includes(filter as ProgressFilter),
  );
}

export function isProgressFilterActive(mode: OnlyMode, filter: ProgressFilter): boolean {
  return progressFiltersForMode(mode).includes(filter);
}

export function toggleProgressFilter(mode: OnlyMode, filter: ProgressFilter): OnlyMode {
  const filters = new Set(progressFiltersForMode(mode));
  if (filters.has(filter)) filters.delete(filter);
  else filters.add(filter);
  const next = PROGRESS_FILTER_ORDER.filter((item) => filters.has(item)).join("+");
  return next ? next as OnlyMode : "all";
}

/* ── Counting ───────────────────────────────────────────────────────── */

export function countQuestions(content: AnyContent | null | undefined): number {
  if (!content) return 0;
  switch (content.type) {
    case "quiz":
      return (content.questions?.length ?? 0) + countEmqStems(content.emqs) + (content.prompts?.length ?? 0);
    case "bank":
      return (
        (content.passages ?? []).reduce((a, p) => a + p.questions.length, 0) +
        (content.questions?.length ?? 0) +
        countEmqStems(content.emqs) +
        (content.prompts?.length ?? 0)
      );
    case "mixed":
      return (
        (content.passages ?? []).reduce((a, p) => a + p.questions.length, 0) +
        (content.questions?.length ?? 0) +
        countEmqStems(content.emqs) +
        (content.prompts?.length ?? 0)
      );
    case "flashcard":
      return content.cards?.length ?? 0;
    case "written":
      return content.prompts.length + (content.questions?.length ?? 0);
    case "osce":
      return content.stations?.length ?? 0;
    default:
      return 0;
  }
}

/* ── Chapter parsing & resolution ────────────────────────────────────── */

export function parseChapterRange(rangeStr?: string): { start: number; end: number } | null {
  if (!rangeStr) return null;
  const match = rangeStr.match(/(\d+)\s*[-–—:]\s*(\d+)/);
  if (!match) return null;
  const start = parseInt(match[1], 10);
  const end = parseInt(match[2], 10);
  if (isNaN(start) || isNaN(end)) return null;
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

export function resolveQuestionChapter(
  chapters: ContentChapter[] | undefined,
  q: { id?: string; chapter?: string; chapterId?: string; passageId?: string },
  qIndex: number, // 1-based index in the pack
): { chapter?: string; chapterId?: string } {
  if (chapters && chapters.length > 0) {
    for (const ch of chapters) {
      if (ch.questionIds && q.id && ch.questionIds.includes(q.id)) {
        return { chapter: ch.title, chapterId: ch.id };
      }
      if (ch.passageIds && q.passageId && ch.passageIds.includes(q.passageId)) {
        return { chapter: ch.title, chapterId: ch.id };
      }
      if (ch.start != null && ch.end != null && qIndex >= ch.start && qIndex <= ch.end) {
        return { chapter: ch.title, chapterId: ch.id };
      }
      if (ch.from != null && ch.to != null && qIndex >= ch.from && qIndex <= ch.to) {
        return { chapter: ch.title, chapterId: ch.id };
      }
      const parsed = parseChapterRange(ch.range);
      if (parsed && qIndex >= parsed.start && qIndex <= parsed.end) {
        return { chapter: ch.title, chapterId: ch.id };
      }
      if (q.chapterId && q.chapterId === ch.id) {
        return { chapter: ch.title, chapterId: ch.id };
      }
      if (q.chapter && (q.chapter === ch.id || q.chapter === ch.title)) {
        return { chapter: ch.title, chapterId: ch.id };
      }
    }
  }
  if (q.chapter) {
    return { chapter: q.chapter, chapterId: q.chapterId ?? q.chapter };
  }
  return {};
}

/** Normalize image fields (accepting string, ContentImage, or arrays of either) */
export function normalizeContentImages(
  img?: ContentImage | ContentImage[] | string | string[],
): ContentImage | ContentImage[] | undefined {
  if (!img) return undefined;
  if (Array.isArray(img)) {
    const list = img
      .map((item) => (typeof item === "string" ? { src: item } : item))
      .filter((item): item is ContentImage => Boolean(item?.src));
    return list.length > 0 ? list : undefined;
  }
  return typeof img === "string" ? { src: img } : img;
}

/** Normalize choiceImages array */
export function normalizeChoiceImages(
  images?: unknown[],
): (ContentImage | ContentImage[] | undefined)[] | undefined {
  if (!Array.isArray(images) || images.length === 0) return undefined;
  return images.map((item) =>
    normalizeContentImages(item as ContentImage | ContentImage[] | string | string[]),
  );
}

/**
 * Extract summary of chapters for a given content pack (including question count per chapter).
 */
export function getChapters(content: AnyContent | null | undefined): ChapterSummary[] {
  if (!content) return [];
  const questions = contentToQuestions(content);
  if (questions.length === 0) return [];

  const chaptersProp: ContentChapter[] =
    (content as QuizContent | BankContent | MixedContent | WrittenContent).chapters ?? [];

  if (chaptersProp.length > 0) {
    return chaptersProp.map((ch) => {
      const matchingCount = questions.filter(
        (q) => q.chapterId === ch.id || q.chapter === ch.title,
      ).length;
      return {
        id: ch.id,
        title: ch.title,
        count: matchingCount,
      };
    });
  }

  // If no root chapters array was declared, look for distinct question chapters
  const map = new Map<string, { id: string; title: string; count: number }>();
  for (const q of questions) {
    if (q.chapter) {
      const key = q.chapterId || q.chapter;
      const existing = map.get(key);
      if (existing) {
        existing.count++;
      } else {
        map.set(key, { id: key, title: q.chapter, count: 1 });
      }
    }
  }
  return Array.from(map.values());
}

export function hasChapters(content: AnyContent | null | undefined): boolean {
  return getChapters(content).length > 0;
}

/* ── Single-pack conversion ─────────────────────────────────────────── */

/**
 * Convert a single content pack's raw shape into the generic PoolQuestion[]
 * used by the QBank runtime. Optional `sourceUid`/`sourceTitle` stamp each
 * question with its origin so multi-pack pools can record progress correctly.
 *
 * Mirrors the historical `contentToQuestions` from qbank-studio.tsx verbatim
 * (just lifted here so other modules can call it without circular imports).
 */
export function contentToQuestions(
  content: AnyContent,
  sourceUid?: string,
  sourceTitle?: string,
  sourceNode?: ContentTreeNode,
): PoolQuestion[] {
  const sourcePath = sourceNode?.path;
  const sourceCategory = sourceNode
    ? categoryFolderForEngine(sourceNode.type)
    : undefined;
  const out: PoolQuestion[] = [];

  const chaptersProp: ContentChapter[] | undefined =
    (content as QuizContent | BankContent | MixedContent | WrittenContent).chapters;
  const packRelated = (content as { meta?: { relatedArticles?: string[] } }).meta?.relatedArticles;
  const chapterRelated = (chapterId: string | undefined) =>
    chaptersProp?.find((c) => c.id === chapterId)?.relatedArticles;

  const addMcqQuestion = (
    q: QuizQuestion | BankQuestion | any,
    passage?: BankPassage,
  ) => {
    const qIndex = out.length + 1;
    const { chapter, chapterId } = resolveQuestionChapter(
      chaptersProp,
      {
        id: q.id,
        chapter: q.chapter ?? passage?.chapter,
        chapterId: q.chapterId ?? passage?.chapterId,
        passageId: q.passageId ?? passage?.id,
      },
      qIndex,
    );
    const rawImages = passage?.images ?? q.images ?? q.image;
    const rawChoiceImages = q.choiceImages;
    const rawExplImages = q.explanationImages ?? q.explanationImage;

    out.push({
      id: q.id,
      qid: typeof q.qid === "string" ? q.qid : undefined,
      stem: passage?.content
        ? `${passage.content}\n\n${q.question ?? q.stem ?? ""}`
        : (q.question ?? q.stem ?? ""),
      images: normalizeContentImages(rawImages),
      choiceImages: normalizeChoiceImages(
        Array.isArray(rawChoiceImages)
          ? rawChoiceImages
          : q.options?.map((_o: any, i: number) => (q as any).choiceImages?.[i]),
      ),
      choices: q.options ?? q.choices ?? [],
      correct: typeof q.correct === "number" ? q.correct : (Array.isArray(q.correct) ? (q.correct[0] ?? 0) : 0),
      multiple: q.multiple === true || Array.isArray(q.correct),
      correctOptions: Array.isArray(q.correct) ? [...q.correct] : (q.multiple && typeof q.correct === "number" ? [q.correct] : undefined),
      minSelect: typeof q.minSelect === "number" ? q.minSelect : undefined,
      maxSelect: typeof q.maxSelect === "number" ? q.maxSelect : undefined,
      scoring: q.scoring === "partial" ? "partial" : q.multiple ? "all-or-nothing" : undefined,
      explanation: q.explanation ?? "",
      explanationImages: normalizeContentImages(rawExplImages),
      exhibits: Array.isArray(q.exhibits) ? q.exhibits : undefined,
      tags: q.tags,
      relatedArticles: mergeRelatedArticles(q.relatedArticles, passage?.relatedArticles, chapterRelated(chapterId), packRelated),
      difficulty: q.difficulty ? `${q.difficulty}/5` : undefined,
      chapter,
      chapterId,
      sourceUid,
      sourceTitle,
      sourcePath,
      sourceCategory,
    });
  };

  const addWrittenPrompt = (p: WrittenPrompt | any) => {
    const qIndex = out.length + 1;
    const { chapter, chapterId } = resolveQuestionChapter(
      chaptersProp,
      {
        id: p.id,
        chapter: p.chapter,
        chapterId: p.chapterId,
      },
      qIndex,
    );
    const children = p.children?.map((c: any) => ({
      id: c.id,
      label: c.label,
      question: c.question,
      modelAnswer: c.modelAnswer,
      rubric: rubricText(c.rubric),
      explanation: c.explanation,
    }));
    const rawImages = p.images ?? p.image;
    const rawExplImages = p.explanationImages ?? p.explanationImage;
    const rubric = rubricItems(p.rubric);
    const rubricStrings = rubricText(p.rubric);

    out.push({
      id: p.id,
      qid: typeof p.qid === "string" ? p.qid : undefined,
      stem: p.prompt ?? p.question ?? "",
      images: normalizeContentImages(rawImages),
      choices: [],
      correct: -1,
      modelAnswer: p.modelAnswer,
      // An explanation comes from the authored field or not at all. It used to
      // be synthesised from the rubric criteria when a prompt had none, which
      // printed the criteria twice on the grading card: once as the
      // self-grading rubric the student ticks, and again as a numbered list
      // under "Explanation". A generated explanation is not an explanation.
      explanation: p.explanation ?? "",
      explanationImages: normalizeContentImages(rawExplImages),
      rubric,
      maxScore: typeof p.maxScore === "number" ? p.maxScore : undefined,
      tags: p.tags,
      relatedArticles: mergeRelatedArticles(p.relatedArticles, chapterRelated(chapterId), packRelated),
      difficulty: p.difficulty ? `${p.difficulty}/5` : undefined,
      children,
      chapter,
      chapterId,
      sourceUid,
      sourceTitle,
      sourcePath,
      sourceCategory,
    });
  };

  /**
   * Expand one EMQ set into per-stem pool questions. Each stem answers from
   * the set's shared option list and stays linked to its siblings via
   * `emqSetId` — the same relationship passage sub-questions have to their
   * passage. Pool order is set-major (all of set 1's stems, then set 2's),
   * so Block ranges address flattened stems exactly as the player resolves
   * them for chapter filtering.
   */
  const addEmqSet = (set: EmqSet) => {
    const options = Array.isArray(set.options) ? [...set.options] : [];
    const stems = Array.isArray(set.stems) ? set.stems : [];
    stems.forEach((s, si) => {
      const qIndex = out.length + 1;
      const { chapter, chapterId } = resolveQuestionChapter(
        chaptersProp,
        {
          id: s.id,
          chapter: s.chapter ?? set.chapter,
          chapterId: s.chapterId ?? set.chapterId,
        },
        qIndex,
      );
      const diff = s.difficulty ?? set.difficulty;
      out.push({
        id: s.id,
        qid: typeof (s as any).qid === "string" ? (s as any).qid : undefined,
        stem: s.question ?? "",
        images: normalizeContentImages(s.images ?? set.images),
        choices: options,
        correct: typeof s.correct === "number" ? s.correct : 0,
        explanation: s.explanation ?? "",
        explanationImages: normalizeContentImages(s.explanationImages),
        tags: s.tags ?? set.tags,
        relatedArticles: mergeRelatedArticles(s.relatedArticles, set.relatedArticles, chapterRelated(chapterId), packRelated),
        difficulty: diff ? `${diff}/5` : undefined,
        chapter,
        chapterId,
        emqSetId: set.id,
        emqTheme: set.theme,
        emqInstruction: set.instruction,
        emqIndex: si,
        emqTotal: stems.length,
        sourceUid,
        sourceTitle,
        sourcePath,
        sourceCategory,
      });
    });
  };

  if (content.type === "quiz") {
    const quiz = content as QuizContent;
    for (const q of quiz.questions ?? []) {
      if ((q as any).options && (q as any).options.length > 0) {
        addMcqQuestion(q);
      } else if ((q as any).rubric || (q as any).modelAnswer || (q as any).prompt) {
        addWrittenPrompt(q);
      } else {
        addMcqQuestion(q);
      }
    }
    for (const set of quiz.emqs ?? []) addEmqSet(set);
    for (const p of quiz.prompts ?? []) {
      addWrittenPrompt(p);
    }
  } else if (content.type === "bank") {
    const bank = content as BankContent;
    for (const passage of bank.passages ?? []) {
      for (const question of passage.questions) addMcqQuestion(question, passage);
    }
    for (const question of bank.questions ?? []) {
      if ((question as any).options && (question as any).options.length > 0) {
        addMcqQuestion(question);
      } else if ((question as any).rubric || (question as any).modelAnswer || (question as any).prompt) {
        addWrittenPrompt(question);
      } else {
        addMcqQuestion(question);
      }
    }
    for (const set of bank.emqs ?? []) addEmqSet(set);
    for (const p of bank.prompts ?? []) {
      addWrittenPrompt(p);
    }
  } else if (content.type === "mixed") {
    const mixed = content as MixedContent;
    for (const passage of mixed.passages ?? []) {
      for (const question of passage.questions) addMcqQuestion(question, passage);
    }
    for (const q of mixed.questions ?? []) {
      const anyQ = q as any;
      if (anyQ.type === "written" || (!anyQ.options && (anyQ.rubric || anyQ.modelAnswer || anyQ.prompt))) {
        addWrittenPrompt(anyQ);
      } else {
        addMcqQuestion(anyQ);
      }
    }
    for (const set of mixed.emqs ?? []) addEmqSet(set);
    for (const p of mixed.prompts ?? []) {
      addWrittenPrompt(p);
    }
  } else if (content.type === "written") {
    const written = content as WrittenContent;
    for (const p of written.prompts ?? []) addWrittenPrompt(p);
    for (const q of written.questions ?? []) addMcqQuestion(q);
  } else if (content.type === "flashcard") {
    (content as FlashcardContent).cards.forEach((c) => {
      out.push({
        id: c.id,
        stem: c.front ?? c.text ?? "",
        choices: [],
        correct: -1,
        explanation: c.back ?? c.extra ?? "",
        tags: c.tags,
        sourceUid,
        sourceTitle,
      });
    });
  } else if (content.type === "osce") {
    (content as OsceContent).stations.forEach((s) => {
      const rubricArr = s.rubric?.mustAsk || [];
      out.push({
        id: s.id,
        stem: s.task || s.title,
        choices: [],
        correct: -1,
        explanation:
          rubricArr.length > 0
            ? `Performance rubric:\n${rubricArr.map((r: string, i: number) => `${i + 1}. ${r}`).join("\n")}`
            : "",
        rubric: rubricArr,
        redFlags: s.hiddenProfile?.redFlags || [],
        differential: s.hiddenProfile?.keySymptoms || [],
        tags: ["osce"],
        sourceUid,
        sourceTitle,
      });
    });
  }
  return out;
}

/* ── Multi-pack pool building ───────────────────────────────────────── */

export interface PoolSourceEntry {
  node: ContentTreeNode;
  content: AnyContent | null;
}

/**
 * Build a merged question pool from multiple source packs.
 *
 * Rules:
 *   - `quiz`, `bank`, `written`, and `mixed` may be freely mixed in one pool.
 *     MCQ questions (quiz/bank) have `correct >= 0` and choices; written
 *     questions have `correct === -1` and rubric/modelAnswer. Per-question
 *     detection drives the rendering branch at runtime.
 *   - `flashcard`/`osce`/`video` are ignored here — QBank Studio does not
 *     own them.
 */
export function buildQuestionPool(entries: PoolSourceEntry[]): PoolQuestion[] {
  const pool: PoolQuestion[] = [];
  for (const { node, content } of entries) {
    if (!content) continue;
    // Drop flashcard/osce/video — not owned by QBank
    if (
      content.type === "flashcard" ||
      content.type === "osce" ||
      content.type === "video"
    ) {
      continue;
    }
    const stamped = contentToQuestions(content, node.uid, node.title, node);
    pool.push(...stamped);
  }
  return pool;
}

/* ── Tag filtering (question-level) ─────────────────────────────────── */

/**
 * Filter a pool to questions whose `tags` array contains at least one of the
 * given `tags`. Operates on the *question-level* tags (SessionQuestion.tags).
 *
 * Empty `tags` array returns the pool unchanged.
 */
export function filterPoolByTags(pool: PoolQuestion[], tags: string[]): PoolQuestion[] {
  if (!tags || tags.length === 0) return pool;
  const set = new Set(tags);
  return pool.filter((q) => Array.isArray(q.tags) && q.tags.some((t) => set.has(t)));
}

/* ── Chapter filtering ──────────────────────────────────────────────── */

/**
 * Filter a pool to questions belonging to any of the selected chapters (by chapter title or id).
 */
export function filterPoolByChapters(pool: PoolQuestion[], chapters: string[]): PoolQuestion[] {
  if (!chapters || chapters.length === 0) return pool;
  const set = new Set(chapters);
  return pool.filter(
    (q) => (q.chapter && set.has(q.chapter)) || (q.chapterId && set.has(q.chapterId)),
  );
}

/* ── Question Type filtering ────────────────────────────────────────── */

/**
 * Filter a pool by question type ("all" | "mcq" | "written").
 */
export function filterPoolByQuestionType(
  pool: PoolQuestion[],
  type?: "all" | "mcq" | "written",
): PoolQuestion[] {
  if (!type || type === "all") return pool;
  if (type === "mcq") return pool.filter((q) => q.correct >= 0);
  if (type === "written") return pool.filter((q) => q.correct < 0);
  return pool;
}

/* ── Difficulty filtering ───────────────────────────────────────────── */

/**
 * Filter a pool by difficulty rating ("all" | "easy" | "medium" | "hard").
 */
export function filterPoolByDifficulty(
  pool: PoolQuestion[],
  difficulty?: "all" | "easy" | "medium" | "hard",
): PoolQuestion[] {
  if (!difficulty || difficulty === "all") return pool;
  return pool.filter((q) => {
    if (!q.difficulty) return false;
    const num = parseInt(q.difficulty, 10);
    if (isNaN(num)) {
      const lower = q.difficulty.toLowerCase();
      if (difficulty === "easy") return lower.includes("easy");
      if (difficulty === "medium") return lower.includes("med");
      if (difficulty === "hard") return lower.includes("hard");
      return false;
    }
    if (difficulty === "easy") return num <= 2;
    if (difficulty === "medium") return num === 3;
    if (difficulty === "hard") return num >= 4;
    return false;
  });
}

/* ── Progress filtering ─────────────────────────────────────────────── */

/** The minimal shape the wrong/flagged predicates need — QuestionRecord and
 *  the records surfaced by the tracker both satisfy it structurally. */
export interface ProgressRecordLike {
  attempts?: number;
  correctCount?: number;
  correct?: boolean;
  flagged?: boolean;
  /** Stored either as a boolean or as the timestamp it was first flagged. */
  everFlagged?: boolean | number;
  dismissed?: boolean;
}

/** One home for the wrong predicate so the tracker's list, its counts and the
 *  review-session pool cannot disagree. Dismissed records are never wrong. */
export function recordIsWrong(rec: ProgressRecordLike, resolution: ProgressResolution, includeDismissed = false): boolean {
  if (rec.dismissed && !includeDismissed) return false;
  return resolution === "accumulate"
    ? (rec.attempts ?? 0) > (rec.correctCount ?? 0)
    : (rec.attempts ?? 0) > 0 && !rec.correct;
}

/** Flag predicate with the same resolution semantics as recordIsWrong. */
export function recordIsFlagged(rec: ProgressRecordLike, resolution: ProgressResolution, includeDismissed = false): boolean {
  if (rec.dismissed && !includeDismissed) return false;
  return resolution === "accumulate" ? !!(rec.flagged || rec.everFlagged) : !!rec.flagged;
}

/**
 * Filter a pool based on stored progress for each question.
 *
 *   - "all"      → return pool unchanged
 *   - selected categories → include questions matching any selected category
 *   - "new"      → unanswered questions, including flagged records with zero attempts
 *   - "wrong"    → attempted questions whose latest answer is incorrect
 *   - "flagged"  → questions whose latest record has flagged=true
 */
export function filterPoolByProgress(
  pool: PoolQuestion[],
  mode: OnlyMode,
  /** Optional fallback uid when sourceUid is missing (single-pack path). */
  fallbackUid?: string,
  /** How wrong/flagged resolve against a newer attempt: "override" reads the
   *  latest attempt's outcome; "accumulate" keeps anything that was ever
   *  wrong or ever flagged. Defaults to the historic override behavior. */
  resolution: ProgressResolution = "override",
): PoolQuestion[] {
  const filters = progressFiltersForMode(mode);
  if (filters.length === 0) return pool;
  return pool.filter((q) => {
    const uid = q.sourceUid || fallbackUid;
    if (!uid) return false;
    const rec = storage.getRecord(uid, q.id);
    if (filters.includes("new") && (!rec || (!(rec.attempts ?? 0) && !rec.dismissed))) return true;
    if (!rec || rec.dismissed) return false;
    return (
      (filters.includes("wrong") && recordIsWrong(rec, resolution)) ||
      (filters.includes("flagged") && recordIsFlagged(rec, resolution))
    );
  });
}

/* ── Picking / ordering ─────────────────────────────────────────────── */

/**
 * True when any question in the pool carries stored progress — attempted at
 * least once or flagged (dismissed records don't count). Gates the
 * wrong/flagged resolution picker: the choice matters whenever the session
 * can re-solve content the user has already attempted, not only when the
 * launch pool is narrowed to the wrong/flagged subsets.
 */
export function poolHasSolvedQuestions(
  pool: PoolQuestion[],
  /** Optional fallback uid when sourceUid is missing (single-pack path). */
  fallbackUid?: string,
): boolean {
  return pool.some((q) => {
    const uid = q.sourceUid || fallbackUid;
    if (!uid) return false;
    const rec = storage.getRecord(uid, q.id);
    if (!rec || rec.dismissed) return false;
    return (rec.attempts ?? 0) > 0 || !!rec.flagged;
  });
}


/**
 * Pick `count` questions from a pool, optionally shuffled.
 */
export function pickQuestions(
  pool: PoolQuestion[],
  count: number,
  order: OrderMode = "sequential",
): PoolQuestion[] {
  if (count <= 0) return [];
  if (order === "random") {
    const shuffled = [...pool];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled.slice(0, Math.min(count, shuffled.length));
  }
  return pool.slice(0, Math.min(count, pool.length));
}

/* ── Engine-family helper (for source picker UI) ────────────────────── */

/**
 * Return the merge family for an engine type.
 */
export function poolFamilyForEngine(type: EngineType): "mcq" | "written" | "mixed" | null {
  if (type === "quiz" || type === "bank") return "mcq";
  if (type === "written") return "written";
  if (type === "mixed") return "mixed";
  return null;
}

/**
 * Given a list of selected engine types, return the family they all share
 * (or null if mixed).
 */
export function sharedPoolFamily(types: EngineType[]): "mcq" | "written" | "mixed" | null {
  if (types.length === 0) return null;
  const first = poolFamilyForEngine(types[0]);
  if (!first) return null;
  for (const t of types) {
    if (poolFamilyForEngine(t) !== first) return null;
  }
  return first;
}

/**
 * Check if a set of engine types can be pooled together.
 * quiz/bank/written/mixed are all compatible. flashcard/osce/video cannot participate.
 */
export function canPoolTogether(types: EngineType[]): boolean {
  return types.every((t) => {
    const f = poolFamilyForEngine(t);
    return f === "mcq" || f === "written" || f === "mixed";
  });
}

/**
 * Determine the engine type for a pool question (per-question detection).
 * MCQ questions (correct >= 0) return "quiz"; written/osce questions return
 * their actual engine type.
 */
export function engineForPoolQuestion(q: PoolQuestion): EngineType {
  if (q.correct >= 0) return "quiz";
  if (q.rubric && q.rubric.length > 0 && q.choices.length === 0) return "written";
  return "quiz";
}
