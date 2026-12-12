/**
 * The list of marks a document carries.
 *
 * Kept out of the panel component and out of React because the order and the
 * page numbers are decisions, not layout: a list that puts page 10 before page
 * 2 because it sorted strings is a bug a test should catch, not a student.
 */

export interface MarkRow {
  id: string;
  /** 1-based page, as the reader counts. */
  page: number;
  kind: "ink" | "highlight";
  colour: string;
  /** The words under a highlight, when it has any. */
  quote?: string;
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
export function markRows(ink: RowSource[], highlights: RowSource[]): MarkRow[] {
  const rows: MarkRow[] = [];
  for (const mark of ink) {
    rows.push({ id: mark.id, page: mark.page, kind: "ink", colour: mark.colour });
  }
  for (const mark of highlights) {
    rows.push({
      id: mark.id,
      page: mark.page,
      kind: "highlight",
      colour: mark.colour,
      quote: mark.quote?.trim() || undefined,
    });
  }
  // Page first, then the ink before the highlights on it. Not by name: sorting
  // the kind as a string puts "highlight" before "ink" and the page reads
  // backwards from what the student drew.
  const rank = (row: MarkRow) => (row.kind === "ink" ? 0 : 1);
  return rows.sort((a, b) => (a.page === b.page ? rank(a) - rank(b) : a.page - b.page));
}
