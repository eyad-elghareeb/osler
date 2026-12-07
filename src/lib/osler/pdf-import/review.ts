/**
 * PDF import review state — the pure half of the Content Studio's PDF import.
 *
 * The parsers return a draft plus a flat list of warnings written for an agent
 * ("Question 12: no answer found …"). This module turns that into rows an
 * admin can act on: one row per question, the warnings that belong to it, a
 * readiness rule the import button gates on, and the pack body the existing
 * import endpoint already accepts. No React, no I/O — the smoke script
 * (`scripts/pdf-import-smoke.ts`) exercises it directly.
 */

import type { DraftRubricItem, McqParseResult, WrittenParseResult } from "./parsers";

export type PdfImportMode = "quiz" | "written";

export interface ReviewRow {
  /** Stable React key (the parser's id, which is unique per file). */
  key: string;
  /** Question number as printed in the source, used for warning matching. */
  number: number;
  id: string;
  stem: string;
  options: string[];
  /** 0-based answer index, or null when the source had no answer. */
  correct: number | null;
  explanation: string;
  /** Written prompts only: the model answer the parser found. */
  sampleAnswer: string;
  /** Written prompts only. */
  rubric: DraftRubricItem[];
  /** Parser warnings that belong to this row. */
  warnings: string[];
  /** The admin dropped this row; it will not be imported. */
  dropped: boolean;
}

export interface PdfReview {
  mode: PdfImportMode;
  rows: ReviewRow[];
  /** Parser warnings that name no single question. */
  general: string[];
  stats: {
    /** Blocks the parser found, including ones it skipped. */
    blocks: number;
    /** Rows that would import right now. */
    ready: number;
    /** Rows the admin dropped. */
    dropped: number;
    /** Quiz rows with no answer key yet. */
    missingAnswers: number;
  };
}

/**
 * Splits parser warnings into per-question buckets.
 *
 * Both parsers lead with the block they mean ("Question 12: …", "Prompt 4:
 * …"); anything else ("No numbered question blocks detected …") is a file-level
 * note and stays general, because it cannot be attached to a row.
 */
export function splitWarnings(warnings: string[]): { byNumber: Map<number, string[]>; general: string[] } {
  const byNumber = new Map<number, string[]>();
  const general: string[] = [];
  for (const warning of warnings) {
    const match = /^(?:Question|Prompt)\s+(\d{1,3})\s*:/.exec(warning);
    if (!match) {
      general.push(warning);
      continue;
    }
    const num = Number(match[1]);
    const list = byNumber.get(num) ?? [];
    list.push(warning);
    byNumber.set(num, list);
  }
  return { byNumber, general };
}

function withStats(mode: PdfImportMode, rows: ReviewRow[], general: string[], blocks: number): PdfReview {
  return {
    mode,
    rows,
    general,
    stats: {
      blocks,
      ready: rows.filter((row) => rowReady(mode, row)).length,
      dropped: rows.filter((row) => row.dropped).length,
      missingAnswers: mode === "quiz" ? rows.filter((row) => !row.dropped && row.correct === null).length : 0,
    },
  };
}

export function buildQuizReview(parsed: McqParseResult): PdfReview {
  const { byNumber, general } = splitWarnings(parsed.warnings);
  const rows: ReviewRow[] = parsed.questions.map((q) => ({
    key: q.id,
    number: numberFromId(q.id),
    id: q.id,
    stem: q.question,
    options: q.options,
    correct: typeof q.correct === "number" ? q.correct : null,
    explanation: q.explanation ?? "",
    sampleAnswer: "",
    rubric: [],
    warnings: [],
    dropped: false,
  }));
  for (const row of rows) row.warnings = byNumber.get(row.number) ?? [];
  return withStats("quiz", rows, general, parsed.stats.blocks);
}

/** `q12` → 12: the printed number the parser put in the id. */
function numberFromId(id: string): number {
  const digits = /\d{1,3}/.exec(id)?.[0];
  return digits ? Number(digits) : 0;
}

export function buildWrittenReview(parsed: WrittenParseResult): PdfReview {
  const { byNumber, general } = splitWarnings(parsed.warnings);
  const rows: ReviewRow[] = parsed.prompts.map((p) => ({
    key: p.id,
    number: numberFromId(p.id),
    id: p.id,
    stem: p.prompt,
    options: [],
    correct: null,
    explanation: "",
    sampleAnswer: p.sampleAnswer ?? "",
    rubric: p.rubric ?? [],
    warnings: [],
    dropped: false,
  }));
  for (const row of rows) row.warnings = byNumber.get(row.number) ?? [];
  return withStats("written", rows, general, parsed.stats.blocks);
}

/** Whether one row can be imported as it stands. */
export function rowReady(mode: PdfImportMode, row: ReviewRow): boolean {
  if (row.dropped) return false;
  if (!row.stem.trim()) return false;
  if (mode === "quiz") {
    if (row.correct === null) return false;
    if (row.options.length < 2) return false;
    if (row.options.some((option) => !option.trim())) return false;
    return row.correct >= 0 && row.correct < row.options.length;
  }
  return row.rubric.length > 0 && row.rubric.every((item) => item.criterion.trim().length > 0);
}

export function readyRows(mode: PdfImportMode, rows: ReviewRow[]): ReviewRow[] {
  return rows.filter((row) => rowReady(mode, row));
}

/**
 * Builds the pack body the import endpoint expects.
 *
 * Shape matches what the MCP tools return as `draft` (`{ questions }` /
 * `{ prompts }`) so the two import paths produce the same file. Written
 * prompts are mapped to the app's field names: the parser's `sampleAnswer` is
 * `modelAnswer`, and its `maxPoints` is the rubric row's `points`.
 */
export function buildPackBody(mode: PdfImportMode, rows: ReviewRow[]): string {
  const usable = readyRows(mode, rows);
  if (mode === "quiz") {
    return JSON.stringify(
      {
        questions: usable.map((row) => ({
          id: row.id,
          question: row.stem.trim(),
          options: row.options.map((option) => option.trim()),
          correct: row.correct as number,
          explanation: row.explanation.trim(),
        })),
      },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      prompts: usable.map((row) => ({
        id: row.id,
        prompt: row.stem.trim(),
        ...(row.sampleAnswer.trim() ? { modelAnswer: row.sampleAnswer.trim() } : {}),
        rubric: row.rubric.map((item) => ({ criterion: item.criterion.trim(), points: item.maxPoints })),
      })),
    },
    null,
    2,
  );
}

/** `cardio-midterm-2025.pdf` → `cardio-midterm-2025`, trimmed to the title cap. */export function packTitleFromFile(fileName: string): string {
  const base = fileName.replace(/\.pdf$/i, "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
  return (base || "Imported PDF").slice(0, 200);
}

/**
 * Suggests the pack's content language from the extracted text.
 *
 * Arabic only wins when the paper is mostly Arabic: a lecture handout in
 * English with one Arabic line stays `en`, which is what the content chrome
 * and the RTL rule both expect. The admin can still change it in the dialog.
 */
export function suggestLanguage(pages: string[]): "ar" | "en" {
  const text = pages.join(" ");
  const arabic = (text.match(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return arabic > latin ? "ar" : "en";
}

/**
 * The parser writes "Skipped block" for a block it could not use. Those never
 * become rows, so the review screen shows them as file-level notes.
 */
export function isSkippedBlock(warning: string): boolean {
  return /^Skipped block/i.test(warning);
}
