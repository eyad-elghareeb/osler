/**
 * The saved reading position of an epub, and whether it still means anything.
 *
 * A position is stored as an epubjs CFI. A CFI is positional: it addresses a
 * place in the book's spine, so when a book is republished with a different
 * spine the same string can either stop resolving (handled already: the reader
 * falls back to the first page) or, worse, resolve to a completely different
 * chapter. The second case is the quiet one: the student resumes and lands
 * somewhere they never read, with nothing on screen to explain it.
 *
 * So the position carries the section href it was taken in. On open, a record
 * whose href is no longer in the book is not resumed at all: the reader clears
 * it and starts at the opening page, which is at least true. Legacy records
 * (written before the href was stored) still resume on their CFI alone.
 */

export interface SavedEpubPosition {
  cfi: string;
  /** Section href the CFI was taken in; absent on records written earlier. */
  href?: string;
  updatedAt?: number;
  /** Spine progress 0–100 when recorded, so the library hub's resume strip
   *  can show how far into the book the student is without reopening it.
   *  Absent on records written before the strip existed. */
  percent?: number;
  /** TOC label of the chapter the CFI sits in (content language, as authored).
   *  Absent when the book has no TOC label for that section, or on older
   *  records — the strip then shows the book alone rather than inventing a
   *  chapter name. */
  chapter?: string;
}

/** Cap on a stored chapter label — synced payloads are untrusted, and a TOC
 *  label is a line of text, never a paragraph. */
const EPUB_CHAPTER_LABEL_LIMIT = 200;

/** Parse a stored `epub-progress:` value. Returns null for anything unusable. */
export function parseSavedEpubPosition(raw: string | null | undefined): SavedEpubPosition | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      cfi?: unknown;
      href?: unknown;
      updatedAt?: unknown;
      percent?: unknown;
      chapter?: unknown;
    };
    if (typeof parsed?.cfi !== "string" || !parsed.cfi) return null;
    const percent =
      typeof parsed.percent === "number" && Number.isFinite(parsed.percent)
        ? Math.min(100, Math.max(0, Math.round(parsed.percent)))
        : undefined;
    const chapter =
      typeof parsed.chapter === "string" && parsed.chapter.trim()
        ? parsed.chapter.trim().slice(0, EPUB_CHAPTER_LABEL_LIMIT)
        : undefined;
    return {
      cfi: parsed.cfi,
      ...(typeof parsed.href === "string" && parsed.href ? { href: parsed.href } : {}),
      ...(typeof parsed.updatedAt === "number" ? { updatedAt: parsed.updatedAt } : {}),
      ...(percent !== undefined ? { percent } : {}),
      ...(chapter ? { chapter } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * May this position be resumed in the book that just opened?
 *
 * `hasSection` answers whether the book still contains a given section href.
 * A record with no href is legacy and resumes; a record whose href is gone
 * does not, because its CFI now points somewhere the student never was.
 */
export function shouldResumePosition(
  saved: SavedEpubPosition | null,
  hasSection: (href: string) => boolean,
): boolean {
  if (!saved) return false;
  if (!saved.href) return true;
  return hasSection(saved.href);
}
