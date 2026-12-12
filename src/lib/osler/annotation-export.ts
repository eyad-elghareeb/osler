/**
 * Marks as text.
 *
 * The JSON backup is for getting the marks back into Osler. This is for getting
 * them out of Osler: a page of markdown a student can paste into their notes,
 * read on a phone, or print, grouped by the page it came from, with the words
 * under each mark and whatever they wrote about it.
 *
 * Kept pure and away from the DOM: what a digest says is a decision, not a
 * download.
 */

export interface DigestRow {
  page: number;
  kind: "ink" | "highlight" | "text";
  quote?: string;
  /** What a typed box on the page says. */
  text?: string;
  note?: string;
}

/** One document's marks as markdown, in page order. A mark with words quotes
 *  them; a mark without any says what it is, because a line of dashes tells a
 *  reader nothing when they come back to it a month later. */
export function marksMarkdown(title: string, rows: DigestRow[]): string {
  const lines: string[] = [`# ${title.trim() || "Marks"}`, ""];
  if (!rows.length) {
    lines.push("No marks.");
    return lines.join("\n") + "\n";
  }
  const byPage = new Map<number, DigestRow[]>();
  for (const row of rows) {
    const list = byPage.get(row.page) ?? [];
    list.push(row);
    byPage.set(row.page, list);
  }
  for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
    lines.push(`## Page ${page}`, "");
    for (const row of byPage.get(page) ?? []) {
      const quote = row.quote?.trim();
      const note = row.note?.trim();
      const typed = row.text?.trim();
      const head = quote
        ? `> ${quote}`
        : row.kind === "text"
          ? `Typed on the page: ${typed ? typed.replace(/\n+/g, " ") : "(empty)"}`
          : row.kind === "ink"
            ? "Ink on the page."
            : "A highlight with no words.";
      lines.push(`- ${head}`);
      if (note) lines.push(`  ${note.replace(/\n+/g, " ")}`);
    }
    lines.push("");
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** A filename that will not collide with another document's digest. */
export function digestFilename(title: string, date = new Date()): string {
  const stem = (title || "marks")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "marks";
  const stamp = date.toISOString().slice(0, 10);
  return `osler-${stem}-${stamp}.md`;
}
