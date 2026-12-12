/**
 * The list of marks a document carries.
 *
 * Kept out of the panel component and out of React because the order, the page
 * numbers and the record each mark is filed under are decisions, not layout: a
 * list that puts page 10 before page 2 because it sorted strings is a bug a
 * test should catch, not a student, and a note filed against an id the mark was
 * not stored as is a note that silently goes nowhere.
 */

import { markRecordId } from "./annotations";

export interface MarkRow {
  id: string;
  /** 1-based page, as the reader counts. */
  page: number;
  kind: "ink" | "highlight";
  colour: string;
  /** The words under a highlight, when it has any. */
  quote?: string;
  /** The record this mark is stored as, and so the record a note is filed on. */
  recordId: string;
  /** What the student wrote about it, if anything. */
  note?: string;
}

/** The shape this needs from a stroke: no geometry, only what a row shows. */
export interface RowSource {
  id: string;
  page: number;
  colour: string;
  quote?: string;
}

/** Every mark in the document as one row each, in page order, ink before the
 *  highlights on the same page so a page reads as "what I drew, what I marked". */
export function markRows(
  source: string,
  ink: RowSource[],
  highlights: RowSource[],
  notes: Record<string, string> = {},
): MarkRow[] {
  const rows: MarkRow[] = [];
  const withNote = (recordId: string): string | undefined => {
    const note = notes[recordId];
    return note && note.trim() ? note.trim() : undefined;
  };
  for (const mark of ink) {
    const recordId = markRecordId(source, "ink", mark.page, mark.id);
    rows.push({
      id: mark.id,
      page: mark.page,
      kind: "ink",
      colour: mark.colour,
      recordId,
      note: withNote(recordId),
    });
  }
  for (const mark of highlights) {
    const recordId = markRecordId(source, "highlight", mark.page, mark.id);
    rows.push({
      id: mark.id,
      page: mark.page,
      kind: "highlight",
      colour: mark.colour,
      quote: mark.quote?.trim() || undefined,
      recordId,
      note: withNote(recordId),
    });
  }
  // Page first, then the ink before the highlights on it. Not by name: sorting
  // the kind as a string puts "highlight" before "ink" and the page reads
  // backwards from what the student drew.
  const rank = (row: MarkRow) => (row.kind === "ink" ? 0 : 1);
  return rows.sort((a, b) => (a.page === b.page ? rank(a) - rank(b) : a.page - b.page));
}
