/**
 * Advanced export — source selection, tag filtering and chapter building.
 *
 * The advanced booklet exports several packs at once. This module owns the
 * three decisions that shape the document:
 *
 *   1. WHICH packs  → the caller picks sources; this module resolves each
 *      one's body (published content or a managed draft) and flattens it
 *      into printable questions.
 *   2. WHICH questions → a tag filter (and an optional difficulty filter)
 *      narrows every pack to the questions that carry the chosen tags.
 *   3. HOW they are grouped → each pack becomes a PART, and the pack's own
 *      block structure (its `chapters` array) becomes the chapters inside
 *      that part. A pack with no chapters is one chapter.
 *
 * Everything here is pure and synchronous — no React, no network. The
 * fetching lives in the caller (which knows about the admin API); this
 * module only reshapes data it is handed.
 *
 * Lives under the pdf module because it produces the pdf module's own
 * types. It is NOT exported from the pdf barrel: it is admin-facing
 * plumbing, not a document API.
 */

import type { AnyContent, ContentChapter, ContentTreeNode } from "@/lib/osler/types";
import type { PoolQuestion } from "@/lib/osler/qbank-pool";
import { UNASSIGNED_CHAPTER_ID } from "./types";
import type { AdvancedPdfChapter, AdvancedPdfPart, FullQuestion, PdfImage } from "./types";

/**
 * The minimum a part builder needs to know about its source.
 *
 * The admin's source list (a UI concept — category, origin, tags) is
 * richer, but the booklet only cares about identity and naming. Typing the
 * builder against this narrow shape keeps the pdf module free of admin
 * concepts and lets the admin layer add fields without touching it.
 */
export interface PartSource {
  id: string;
  title: string;
  description?: string;
}

/** Flatten a pack body into printable questions, keeping the tags. */
export function poolToFullQuestions(
  pool: PoolQuestion[],
  images?: Map<string, PdfImage[]>,
): FullQuestion[] {
  return pool.map((q) => ({
    qid: q.qid,
    stem: q.stem,
    choices: q.choices ?? [],
    // Written prompts carry `correct: -1` — the PDF engine draws them as
    // open questions with a model answer, never as a choice letter.
    correct: q.correct,
    explanation: q.explanation ?? "",
    modelAnswer: q.modelAnswer,
    isWritten: q.correct < 0,
    difficulty: q.difficulty,
    tags: q.tags,
    rubric: q.rubric,
    images: images?.get(q.id),
  }));
}

/** Every distinct tag across a pool, sorted, upper-cased duplicates merged. */
export function collectPoolTags(pool: PoolQuestion[]): string[] {
  const set = new Set<string>();
  for (const q of pool) {
    for (const tag of q.tags ?? []) {
      const trimmed = tag.trim();
      if (trimmed) set.add(trimmed);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/**
 * Resolve a pack's chapters against a question pool.
 *
 * The pool builder (`contentToQuestions`) has ALREADY resolved each
 * question's chapter — by explicit id, by passage id, by 1-based index
 * range, or by the question's own `chapter` field — and stamped it onto
 * the pool item as `chapter`/`chapterId`. This function groups by those
 * resolved refs rather than re-deriving the ranges, because the pool may
 * have been FILTERED (by tag) first: after filtering, a question's
 * position no longer matches the pack's index addressing, so re-running
 * the range logic here would put questions in the wrong chapter.
 *
 * The declared chapter array supplies the order and the titles. A question
 * whose resolved chapter is not in that array forms its own group — its
 * own `chapter` field was the only thing that claimed it.
 *
 * A pool question that no chapter claimed is collected into a trailing
 * chapter rather than dropped: a filtered booklet must never silently lose
 * questions.
 */
export function buildChapters(
  pool: PoolQuestion[],
  chapters: ContentChapter[] | undefined,
  fallbackTitle: string,
  images?: Map<string, PdfImage[]>,
): AdvancedPdfChapter[] {
  const out: AdvancedPdfChapter[] = [];
  const claimed = new Set<number>();

  const take = (indexes: number[], chapter: AdvancedPdfChapter) => {
    indexes.forEach((i) => claimed.add(i));
    out.push({ ...chapter, questions: poolToFullQuestions(indexes.sort((a, b) => a - b).map((i) => pool[i]), images) });
  };

  if (Array.isArray(chapters) && chapters.length > 0) {
    chapters.forEach((ch, ci) => {
      const indexes: number[] = [];
      pool.forEach((q, i) => {
        if (claimed.has(i)) return;
        const byId = !!q.chapterId && q.chapterId === ch.id;
        const byTitle = !!q.chapter && q.chapter === ch.title;
        if (byId || byTitle) indexes.push(i);
      });
      take(indexes, {
        id: ch.id || `chapter-${ci + 1}`,
        title: ch.title || `Chapter ${ci + 1}`,
        description: ch.description,
        questions: [],
      });
    });

    // Questions whose resolved chapter is NOT in the declared array — the
    // pack tagged them individually. Group them by their own chapter name.
    const extra = new Map<string, number[]>();
    pool.forEach((q, i) => {
      if (claimed.has(i)) return;
      const key = q.chapterId || q.chapter;
      if (!key) return;
      const list = extra.get(key) ?? [];
      list.push(i);
      extra.set(key, list);
    });
    for (const [key, indexes] of extra) {
      const title = pool[indexes[0]].chapter ?? key;
      take(indexes, { id: key, title, questions: [] });
    }
  }

  // Anything no chapter claimed — including every question when the pack
  // declares no chapters at all. This is a flow segment, not a section:
  // its questions continue the chapter before it.
  const rest = pool.map((_, i) => i).filter((i) => !claimed.has(i));
  if (rest.length > 0) {
    take(rest, { id: UNASSIGNED_CHAPTER_ID, title: fallbackTitle, questions: [], hidden: true });
  }

  // A declared chapter that ended up empty carries no content — dropping it
  // keeps the table of contents honest (no entry pointing at nothing).
  return out.filter((ch) => ch.questions.length > 0);
}
/** A question belongs to the filter when it carries ANY of the chosen tags.
 *  An empty selection keeps everything. */
export function filterPoolByTags(pool: PoolQuestion[], tags: string[]): PoolQuestion[] {
  if (!tags || tags.length === 0) return pool;
  const set = new Set(tags);
  return pool.filter((q) => Array.isArray(q.tags) && q.tags.some((t) => set.has(t)));
}

/** The declared chapters of a pack body, or undefined for the engines that
 *  have none (flashcards, OSCE stations, videos). */
export function chaptersOf(content: AnyContent): ContentChapter[] | undefined {
  const chapters = (content as { chapters?: ContentChapter[] }).chapters;
  return Array.isArray(chapters) ? chapters : undefined;
}

/** How one part is assembled from its source's question pool. */
export interface BuildPartOptions {
  /** The topics to keep — empty keeps everything. */
  tags?: string[];
  /** The title of the single fallback chapter, for a pack with no chapters. */
  fallbackChapterTitle: string;
  /** The pack's own declared chapters (titles, descriptions, order). */
  chapters?: ContentChapter[];
  /** Rasterized figures, keyed by the pool question's id. */
  images?: Map<string, PdfImage[]>;
}

/**
 * Build one part (one source pack) from its question pool.
 *
 * The pool is passed in rather than the body: the caller already built it
 * (it needs the pool to resolve the pack's figures), and building it twice
 * would mean asking the same questions twice.
 */
export function buildPart(
  source: PartSource,
  pool: PoolQuestion[],
  opts: BuildPartOptions,
): AdvancedPdfPart {
  const filtered = filterPoolByTags(pool, opts.tags ?? []);
  const chapters = buildChapters(filtered, opts.chapters, opts.fallbackChapterTitle, opts.images);
  const qCount = chapters.reduce((n, c) => n + c.questions.length, 0);
  return {
    id: source.id,
    title: source.title,
    description: source.description,
    meta: `${qCount} questions`,
    chapters,
  };
}

/**
 * Flatten a part's chapters into one continuous run of questions.
 *
 * "Strip chapters" is for the packs that carry a block structure the
 * reader does not want in print — an exam pack split into ten blocks, a
 * deck split by system. The questions keep their order; the block
 * boundaries, the block titles and the contents entries all go away, and
 * the part reads as one continuous section.
 *
 * The merged chapter is marked HIDDEN: it is a flow segment, so it gets no
 * numbered opener and no line in the table of contents.
 */
export function stripChapters(part: AdvancedPdfPart): AdvancedPdfPart {
  const questions = part.chapters.flatMap((c) => c.questions);
  if (questions.length === 0) return { ...part, chapters: [] };
  return {
    ...part,
    chapters: [
      {
        id: `${part.id}-flat`,
        title: part.title,
        questions,
        hidden: true,
      },
    ],
  };
}

/**
 * Split a flat pool into blocks of `size` questions.
 *
 * Used when a pack declares no chapters and the admin asked for block
 * chapters — the house standard for packs over 20 questions is a chapter
 * per block of 20, and the booklet mirrors it.
 */
export function blockChapters(pool: PoolQuestion[], size = 20, prefix = "Block"): AdvancedPdfChapter[] {
  if (pool.length === 0) return [];
  const out: AdvancedPdfChapter[] = [];
  for (let i = 0; i < pool.length; i += size) {
    const slice = pool.slice(i, i + size);
    out.push({
      id: `${prefix.toLowerCase()}-${Math.floor(i / size) + 1}`,
      title: `${prefix} ${Math.floor(i / size) + 1}`,
      questions: poolToFullQuestions(slice),
    });
  }
  return out;
}

/**
 * Regroup a part's questions into chapters of exactly `size` questions.
 *
 * The admin's "chapter size" option (1 / 10 / 20 / 50) splits the part's
 * questions evenly, ignoring the pack's own chapter structure. An empty
 * part yields no chapters.
 */
export function regroupIntoFixedSize(part: AdvancedPdfPart, size: number): AdvancedPdfPart {
  const all = part.chapters.flatMap((c) => c.questions);
  if (all.length === 0) return { ...part, chapters: [] };
  const chunks: AdvancedPdfChapter[] = [];
  for (let i = 0; i < all.length; i += size) {
    const slice = all.slice(i, i + size);
    chunks.push({
      id: `${part.id}-chunk-${Math.floor(i / size) + 1}`,
      title: `${part.title} — ${Math.floor(i / size) + 1}`,
      questions: slice,
    });
  }
  return { ...part, chapters: chunks };
}

/**
 * The union of every selected source's tags, with the number of questions
 * carrying each one. This is what the tag picker lists.
 */
export interface TagFacet {
  tag: string;
  /** How many questions across all sources carry this tag. */
  count: number;
}

/**
 * Count questions per tag across several loaded bodies.
 *
 * The counts are computed against the UNFILTERED pools: a facet that
 * changed as the admin ticked tags would make the picker a moving target.
 */
export function countTagsAcross(pools: PoolQuestion[][]): TagFacet[] {
  const counts = new Map<string, number>();
  for (const pool of pools) {
    for (const q of pool) {
      for (const tag of q.tags ?? []) {
        const trimmed = tag.trim();
        if (!trimmed) continue;
        counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** Total questions across a part list. */
export function totalQuestions(parts: AdvancedPdfPart[]): number {
  return parts.reduce((n, p) => n + p.chapters.reduce((m, c) => m + c.questions.length, 0), 0);
}

/**
 * The content tree node that owns a pack — used to resolve the pack's
 * category folder so the booklet can label each part with its category.
 */
export function categoryOfNode(node: ContentTreeNode): string {
  return node.path?.split("/")[0] ?? "";
}
