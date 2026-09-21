/**
 * Gallery gesture trace — diagnostic tooling for the VerticalSnapGallery.
 *
 * A module-level ring buffer that records terse decision lines from every
 * gallery instance (question/explanation/flashcard). The overlay at
 * `?qbdebug=1` renders it. Zero cost when disabled: traceGallery() returns
 * after a single boolean check, and nothing subscribes to anything.
 *
 * This is dev tooling, not product surface: message strings are assembled
 * at the log site (numbers baked in) so this module needs no i18n.
 */

export interface GalleryTraceLine {
  /** ms since navigation start (performance.now). */
  t: number;
  /** Instance tag: "qq" (quiz question), "qe" (quiz explanation), "g". */
  inst: string;
  /** Preformatted message. */
  msg: string;
}

const CAP = 80;

let enabled: boolean | null = null;
let lines: GalleryTraceLine[] = [];
const listeners = new Set<() => void>();

/** True when `?qbdebug=1` (or `#qbdebug=1`) is present. Client-only. */
export function isGalleryDebugEnabled(): boolean {
  if (enabled !== null) return enabled;
  if (typeof window === "undefined") {
    enabled = false;
    return enabled;
  }
  try {
    const q = new URLSearchParams(window.location.search).get("qbdebug");
    const h = window.location.hash.includes("qbdebug=1");
    enabled = q === "1" || h;
  } catch {
    enabled = false;
  }
  return enabled;
}

export function traceGallery(inst: string, msg: string): void {
  if (!isGalleryDebugEnabled()) return;
  lines.push({ t: Math.round(performance.now()), inst, msg });
  if (lines.length > CAP) lines.splice(0, lines.length - CAP);
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // A broken overlay listener must never break the gesture path.
    }
  });
}

export function readGalleryTrace(): GalleryTraceLine[] {
  return lines;
}

export function clearGalleryTrace(): void {
  lines = [];
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore
    }
  });
}

export function subscribeGalleryTrace(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
