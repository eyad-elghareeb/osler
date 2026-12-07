"use client";

/**
 * Content-type converters for the Admin Content Studio.
 *
 * Pure, synchronous functions — no React, no network. Each converter takes
 * the current body (string) plus the content types, and returns the new body
 * + new content type. Callers persist the result (adminApi.createContent).
 *
 * Only LOSSLESS conversions are offered. Anything that would silently drop
 * content — flattening questions into flashcards, rendering a pack as a
 * markdown study sheet, splitting a mixed pack in half — is deliberately
 * unavailable. Those rewrites need judgement calls, so they belong to an LLM
 * rewrite, not a blind transform.
 *
 * Offered conversions:
 *
 *   quiz ↔ bank — banks accept flat top-level `questions` (no `passages`
 *     array required), so quiz → bank is a pure type change. bank → quiz
 *     flattens passage sub-questions into the top-level list; the questions
 *     themselves survive verbatim, only the passage shells go away.
 *   quiz/bank/written → mixed — keeps the source half, adds the missing
 *     (empty) section for the Mixed editor to fill in.
 *
 * The `chapters` option controls the student session-setup experience: kept
 * chapters become the chapter filter in the session-start modal; removed
 * chapters leave one unfiltered pool. "Removed" strips both the top-level
 * `chapters` array and every per-item `chapter`/`chapterId` ref — the modal
 * derives filters from either, so leaving the refs behind would change
 * nothing.
 */

import type { ContentType } from "@/components/osler/admin/admin-api";
import type { StringKey } from "@/lib/osler/i18n";

export interface ConvertResult {
  contentType: ContentType;
  body: string;
  /** Human-readable summary of what the converter did, shown in the dialog. */
  summary: string;
  /** Items produced (e.g. "12 cards", "5 questions"). */
  itemCount?: number;
}

export interface ConvertOption {
  target: ContentType;
  /** i18n keys — translated at render time by ConvertDialog. */
  // Typed as StringKey rather than the literal union of the four
  // convertOptionsFrom() entries: the EPUB branch in ConvertDialog
  // builds its own option, and the narrow union rejected its keys.
  labelKey: StringKey;
  descriptionKey: StringKey;
}

export type ChapterHandling = "retain" | "remove";

export interface ConvertSettings {
  /** Keep chapters (session-setup filter) or strip them (one pool). */
  chapters?: ChapterHandling;
}

/** Returns the list of target types available for a given source type. */
export function convertOptionsFrom(from: ContentType): ConvertOption[] {
  switch (from) {
    case "quiz":
      return [
        { target: "bank", labelKey: "admin.studio.convertLabelBank", descriptionKey: "admin.studio.convertDescQuizToBank" },
        { target: "mixed", labelKey: "admin.studio.convertLabelMixed", descriptionKey: "admin.studio.convertDescToMixed" },
      ];
    case "bank":
      return [
        { target: "quiz", labelKey: "admin.studio.convertLabelQuiz", descriptionKey: "admin.studio.convertDescBankToQuiz" },
        { target: "mixed", labelKey: "admin.studio.convertLabelMixed", descriptionKey: "admin.studio.convertDescToMixed" },
      ];
    case "written":
      return [
        { target: "mixed", labelKey: "admin.studio.convertLabelMixed", descriptionKey: "admin.studio.convertDescWrittenToMixed" },
      ];
    // mixed / flashcard / library / osce / video have no lossless target —
    // every conversion out of them drops content, so none is offered.
    default:
      return [];
  }
}

/** Does this body declare chapters (top-level array or per-item refs)? */
export function sourceHasChapters(body: string): boolean {
  const parsed = safeParse(body);
  if (!parsed || typeof parsed !== "object") return false;
  if (Array.isArray(parsed.chapters) && parsed.chapters.length > 0) return true;
  const lists: unknown[] = [
    ...(Array.isArray(parsed.questions) ? parsed.questions : []),
    ...(Array.isArray(parsed.prompts) ? parsed.prompts : []),
    ...(Array.isArray(parsed.passages) ? parsed.passages : []),
    ...emqStemsOf(parsed),
  ];
  for (const p of parsed.passages ?? []) {
    if (p && typeof p === "object" && Array.isArray((p as any).questions)) {
      lists.push(...(p as any).questions);
    }
  }
  return lists.some((item) => {
    if (item == null || typeof item !== "object") return false;
    const rec = item as Record<string, unknown>;
    return (
      (typeof rec.chapter === "string" && rec.chapter.trim() !== "") ||
      rec.chapterId != null
    );
  });
}

/** Run a conversion. Throws on unsupported pairs (caller should use
 *  `convertOptionsFrom` to filter the dropdown). Also throws on invalid JSON
 *  so callers never silently create an empty pack from a broken body. */
export function convertContent(
  from: ContentType,
  to: ContentType,
  body: string,
  settings?: ConvertSettings,
): ConvertResult {
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch (e: any) {
    throw new Error(`Invalid JSON body: ${e?.message ?? "unparseable"}`);
  }
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid JSON body: expected an object");
  const strip = settings?.chapters === "remove";

  switch (from) {
    case "quiz":
      if (to === "bank") return quizToBank(parsed, strip);
      if (to === "mixed") return toMixed(parsed, "quiz", strip);
      break;
    case "bank":
      if (to === "quiz") return bankToQuiz(parsed, strip);
      if (to === "mixed") return toMixed(parsed, "bank", strip);
      break;
    case "written":
      if (to === "mixed") return toMixed(parsed, "written", strip);
      break;
  }
  throw new Error(`Unsupported conversion: ${from} → ${to}`);
}

// ── Converters ──────────────────────────────────────────────────────────────

function quizToBank(parsed: any, strip: boolean): ConvertResult {
  const questions = Array.isArray(parsed?.questions) ? parsed.questions : [];
  const emqs = emqSetsOf(parsed);
  const out: any = { ...parsed, type: "bank" };
  if (!Array.isArray(out.questions)) out.questions = [];
  if (strip) stripChapterRefs(out);
  return {
    contentType: "bank",
    body: JSON.stringify(out, null, 2),
    summary:
      `Changed type quiz → bank; kept ${questions.length} flat question(s)` +
      (emqs.length > 0 ? ` + ${emqs.length} EMQ set(s)` : "") +
      `. No passages needed.` +
      chapterNote(out, strip),
    itemCount: questions.length + emqStemCount(parsed),
  };
}

function bankToQuiz(parsed: any, strip: boolean): ConvertResult {
  const passages = Array.isArray(parsed?.passages) ? parsed.passages : [];
  const flat = Array.isArray(parsed?.questions) ? parsed.questions : [];
  const emqs = emqSetsOf(parsed);
  // Pool order: passage sub-questions in document order, then flat questions,
  // then EMQ stems (which stay in their own sets).
  const fromPassages = passages.flatMap((p: any) =>
    Array.isArray(p?.questions) ? p.questions : [],
  );
  const merged = [...fromPassages, ...flat];
  // Hardening: flattened passage + flat lists can share ids (e.g. q1 in two
  // passages). Duplicate ids break grading/progress keys, so suffix repeats
  // deterministically and report them instead of silently colliding.
  const seen = new Set<string>();
  let dupes = 0;
  for (const q of merged) {
    const id = typeof q?.id === "string" ? q.id : null;
    if (!id) continue;
    if (seen.has(id)) {
      dupes += 1;
      q.id = `${id}__${dupes + 1}`;
    }
    seen.add(typeof q?.id === "string" ? q.id : id ?? "");
  }
  // Hardening: passage shells can carry vignette text (content/title) that has
  // nowhere to go on a flat quiz. Count them so the summary warns instead of
  // silently dropping clinical context.
  const droppedIntros = passages.filter(
    (p: any) =>
      (typeof p?.content === "string" && p.content.trim() !== "") ||
      (typeof p?.title === "string" && p.title.trim() !== ""),
  ).length;
  const out: any = { ...parsed, type: "quiz", questions: merged };
  delete out.passages;
  if (strip) stripChapterRefs(out);
  // Hardening: EMQ stems carry zero-based `correct` into the set's options —
  // a stem whose index is out of range scores nothing. Flag them in the
  // summary rather than failing the whole conversion.
  const badEmq = emqs.reduce(
    (n: number, s: any) =>
      n +
      (Array.isArray(s?.stems)
        ? s.stems.filter(
            (st: any) =>
              !Number.isInteger(st?.correct) ||
              st.correct < 0 ||
              st.correct >= (Array.isArray(s?.options) ? s.options.length : 0),
          ).length
        : 0),
    0,
  );
  return {
    contentType: "quiz",
    body: JSON.stringify(out, null, 2),
    summary:
      `Flattened ${passages.length} passage(s) into ${out.questions.length} question(s)` +
      (emqs.length > 0 ? `, kept ${emqs.length} EMQ set(s)` : "") +
      (dupes > 0 ? ` — re-stamped ${dupes} duplicate id(s)` : "") +
      (droppedIntros > 0 ? ` — WARNING: ${droppedIntros} passage intro(s) dropped (vignette lived on the passage shell)` : "") +
      (badEmq > 0 ? ` — WARNING: ${badEmq} EMQ stem(s) with out-of-range correct index` : "") +
      `.` +
      chapterNote(out, strip),
    itemCount: out.questions.length + emqStemCount(parsed),
  };
}

function toMixed(parsed: any, from: ContentType, strip: boolean): ConvertResult {
  const out: any = { ...parsed, type: "mixed" };
  if (!Array.isArray(out.prompts)) out.prompts = [];
  if (from === "written" && !Array.isArray(out.questions)) out.questions = [];
  if (strip) stripChapterRefs(out);
  const mcqCount =
    (Array.isArray(out.questions) ? out.questions.length : 0) +
    (Array.isArray(out.passages)
      ? out.passages.reduce(
          (n: number, p: any) => n + (Array.isArray(p?.questions) ? p.questions.length : 0),
          0,
        )
      : 0) +
    emqStemCount(out);
  const promptCount = Array.isArray(out.prompts) ? out.prompts.length : 0;
  const kept =
    from === "written"
      ? `Kept ${promptCount} prompt(s); add MCQ questions in the Mixed editor.`
      : `Kept ${mcqCount} MCQ question(s); add written prompts in the Mixed editor.`;
  const emptyWarn =
    (from === "written" && mcqCount === 0) || (from !== "written" && promptCount === 0)
      ? " NOTE: one section is empty — fill it in the Mixed editor before publishing (mixed validation needs BOTH)."
      : "";
  return {
    contentType: "mixed",
    body: JSON.stringify(out, null, 2),
    summary: kept + emptyWarn + chapterNote(out, strip),
    itemCount: from === "written" ? promptCount : mcqCount,
  };
}

// ── Chapters ────────────────────────────────────────────────────────────────

/** Remove the top-level chapters array and every per-item chapter ref. */
function stripChapterRefs(out: any): void {
  delete out.chapters;
  for (const q of out.questions ?? []) stripItemChapter(q);
  for (const p of out.prompts ?? []) stripItemChapter(p);
  for (const passage of out.passages ?? []) {
    stripItemChapter(passage);
    for (const q of passage?.questions ?? []) stripItemChapter(q);
  }
  for (const stem of emqStemsOf(out)) stripItemChapter(stem);
}

function stripItemChapter(item: any): void {
  if (item && typeof item === "object") {
    delete item.chapter;
    delete item.chapterId;
  }
}

/** Trailing summary sentence describing what happened to chapters. */
function chapterNote(out: any, stripped: boolean): string {
  if (stripped) return " Removed chapters — session setup shows one pool.";
  const n = Array.isArray(out.chapters) ? out.chapters.length : 0;
  if (n > 0) return ` Kept ${n} chapter(s) — available as filters in session setup.`;
  return "";
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function safeParse(body: string): any {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** EMQ sets survive quiz/bank/mixed conversions verbatim — they are
 *  set-based and never depend on the flat/passage shape around them. */
function emqSetsOf(parsed: any): any[] {
  return Array.isArray(parsed?.emqs) ? parsed.emqs : [];
}

function emqStemsOf(parsed: any): any[] {
  return emqSetsOf(parsed).flatMap((s: any) =>
    (Array.isArray(s?.stems) ? s.stems : []).map((q: any) => ({ ...q, emqTheme: s?.theme })),
  );
}

/** Scored EMQ stems — the per-stem count summaries and itemCounts use. */
function emqStemCount(parsed: any): number {
  return emqSetsOf(parsed).reduce(
    (n: number, s: any) => n + (Array.isArray(s?.stems) ? s.stems.length : 0),
    0,
  );
}
