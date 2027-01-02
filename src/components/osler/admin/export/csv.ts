"use client";

/**
 * Advanced export — the CSV formatter.
 *
 * The same source selection and tag filter that drive the PDF booklet also
 * drive a spreadsheet: one row per question, one column per field. An admin
 * usually wants a spreadsheet for the questions they still need to edit
 * (word counts, difficulty calibration, coverage checks), not a booklet.
 *
 * The CSV is written by hand rather than with a library because the shape
 * is fixed and the escaping rules are three lines long.
 */

import type { AdvancedPdfPart } from "@/lib/osler/pdf";

/** One question flattened for a spreadsheet row. */
export interface CsvQuestion {
  /** The question's site-wide number, when it has one. Its own column, and
   *  the column that makes a correction written against a spreadsheet row
   *  refer to the same question the app shows a student. */
  qid?: string;
  part: string;
  chapter: string;
  number: number;
  stem: string;
  options: string[];
  /** The answer letter, or empty for an open (written) question. */
  answer: string;
  explanation: string;
  tags: string;
  difficulty: string;
}

/**
 * Escape one CSV cell.
 *
 * Two escapes, in order:
 *   1. A formula guard — a cell whose first non-space character is `=`,
 *      `+`, `-`, `@`, `|` or `%` can be executed by Excel and Sheets when the file is
 *      opened (`-2+2` is a formula, and both apps trim the leading spaces
 *      before deciding). Prefixing it with an apostrophe (Excel's "treat
 *      as text" marker) keeps it inert; a legitimate "-5 mmHg" still reads
 *      as itself, the apostrophe is not displayed. This is the same rule
 *      the worker's exam CSV escape applies (exams.ts csvEscape) — the two
 *      formatters must not disagree about what a formula is.
 *      The blank run is every whitespace character (`\s`), matching the
 *      worker: CR/LF, vertical tab, form feed, NBSP and a BOM are all
 *      trimmed by some spreadsheet reader before it decides a cell is a
 *      formula.
 *   2. Quoting — a cell holding a comma, a quote or a newline is wrapped,
 *      with its quotes doubled. Semicolon and tab are quoted too: they are
 *      the list/tab separators in other Excel locales and import modes, so
 *      an unquoted `a;=2+2` would split into a second, live formula cell
 *      there even though the comma never splits.
 */
export function csvCell(value: string): string {
  if (value == null) return "";
  let str = String(value);
  if (/^\s*[=+\-@|%]/.test(str)) str = `'${str}`;
  if (!/[",\n\r;\t]/.test(str)) return str;
  return `"${str.replace(/"/g, '""')}"`;
}

/** The header row — English, because a spreadsheet column name is a tool
 *  convention, not interface copy (the column NAMES are what other software
 *  expects to find). */
export const CSV_HEADERS = [
  "Part",
  "Chapter",
  "Question ID",
  "Number",
  "Stem",
  "Option A",
  "Option B",
  "Option C",
  "Option D",
  "Option E",
  "Answer",
  "Explanation",
  "Tags",
  "Difficulty",
] as const;

/** Flatten booklet parts into spreadsheet rows. */
export function partsToCsvRows(parts: AdvancedPdfPart[]): CsvQuestion[] {
  const rows: CsvQuestion[] = [];
  let n = 0;
  for (const part of parts) {
    for (const ch of part.chapters) {
      for (const q of ch.questions) {
        n += 1;
        rows.push({
          qid: q.qid,
          part: part.title,
          chapter: ch.title,
          number: n,
          stem: q.stem ?? "",
          options: q.choices ?? [],
          answer:
            q.correct >= 0 && q.correct < (q.choices?.length ?? 0)
              ? String.fromCharCode(65 + q.correct)
              : "",
          explanation: q.explanation ?? "",
          tags: (q.tags ?? []).join("; "),
          difficulty: q.difficulty ?? "",
        });
      }
    }
  }
  return rows;
}

/** Build the full CSV text (header + rows). */
export function buildCsv(parts: AdvancedPdfPart[]): string {
  const rows = partsToCsvRows(parts);
  const lines: string[] = [CSV_HEADERS.join(",")];
  for (const r of rows) {
    const cells = [
      r.part,
      r.chapter,
      r.qid ?? "",
      String(r.number),
      r.stem,
      ...[0, 1, 2, 3, 4].map((i) => r.options[i] ?? ""),
      r.answer,
      r.explanation,
      r.tags,
      r.difficulty,
    ];
    lines.push(cells.map(csvCell).join(","));
  }
  return lines.join("\r\n");
}

/** Hand a text blob to the browser as a download. */
export function downloadCsv(text: string, filename: string): void {
  // The BOM makes Excel read the file as UTF-8 — without it, an Arabic
  // question comes back as mojibake.
  const blob = new Blob(["\uFEFF", text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoking immediately can cancel the download in some browsers; one frame
  // of delay is enough for the click to be handled.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
