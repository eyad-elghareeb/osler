/**
 * Where a student left off in the PDFs section.
 *
 * The shelf could only ever start from the top: open a book, leave, come back,
 * and nothing remembered you had been reading it. The reader itself cannot say
 * which page you were on (on desktop it is the browser's own PDF viewer in an
 * iframe), so this remembers the document rather than the page — the part the
 * app can actually honour.
 *
 * Deliberately dependency-free and storage-agnostic: the studio passes
 * `window.localStorage`, the tests pass a fake, and a browser that refuses
 * storage (private mode, quota, a locked-down webview) degrades to "no
 * recents" instead of throwing inside a render.
 */

export interface PdfRecent {
  /** Path inside its category, e.g. "cardiology/gold-2026.pdf". */
  file: string;
  /** Storage category the document was opened from. */
  category: string;
  /** Title to show without a manifest lookup. */
  title: string;
  /** When it was opened, ms since epoch. */
  at: number;
}

export const PDF_RECENTS_KEY = "osler-pdf-recents";

/** How many documents the shelf remembers. Enough to cover a study session,
 *  short enough that the row never becomes a second shelf. */
export const PDF_RECENTS_LIMIT = 6;

/** The slice of Storage this module needs — so tests can hand it a fake. */
export interface PdfRecentsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): PdfRecentsStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isRecent(value: unknown): value is PdfRecent {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.file === "string" &&
    entry.file.length > 0 &&
    typeof entry.category === "string" &&
    entry.category.length > 0 &&
    typeof entry.title === "string" &&
    typeof entry.at === "number" &&
    Number.isFinite(entry.at)
  );
}

/** Most recent first. Anything unreadable in storage reads as "nothing yet". */
export function readPdfRecents(storage: PdfRecentsStorage | null = defaultStorage()): PdfRecent[] {
  if (!storage) return [];
  let raw: string | null = null;
  try {
    raw = storage.getItem(PDF_RECENTS_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isRecent)
      .sort((a, b) => b.at - a.at)
      .slice(0, PDF_RECENTS_LIMIT);
  } catch {
    // A corrupt value is not worth a crash or a console shout: the shelf simply
    // has nothing to continue.
    return [];
  }
}

/**
 * Record that a document was opened, and return the list the shelf should show.
 *
 * One entry per document: opening the same book twice moves it to the front
 * rather than filling the row with it. The category travels with the entry
 * because the same relative path can live in `pdf/` or still in `library/`, and
 * reopening has to ask the right one.
 */
export function recordPdfRecent(
  entry: { file: string; category: string; title: string; at?: number },
  storage: PdfRecentsStorage | null = defaultStorage(),
): PdfRecent[] {
  const next: PdfRecent = {
    file: entry.file,
    category: entry.category,
    title: entry.title,
    at: entry.at ?? Date.now(),
  };
  const rest = readPdfRecents(storage).filter(
    (recent) => !(recent.file === next.file && recent.category === next.category),
  );
  const list = [next, ...rest].slice(0, PDF_RECENTS_LIMIT);
  if (storage) {
    try {
      storage.setItem(PDF_RECENTS_KEY, JSON.stringify(list));
    } catch {
      // Quota or a refused write: the in-memory list is still what the caller
      // renders, so the row works for this session.
    }
  }
  return list;
}
