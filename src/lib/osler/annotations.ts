/**
 * Reading annotations — the model, and the decisions that have to be pure.
 *
 * A highlight today is a paint instruction: `{ text, ranges }` is enough to
 * colour a passage and nothing more. An annotation is the student's own
 * writing attached to a passage: the quote it sits on, the note they wrote
 * about it, and (later) ink drawn over a page. That is what has to survive a
 * content re-import, a second device and a trip through the Notes page, so
 * the decisions underneath it live here, away from React and IndexedDB, where
 * a test can pin them down:
 *
 *  - `placeTextAnchor` decides WHERE a saved annotation lands in the current
 *    text. Offsets are a hint, not the truth: content is re-published, an
 *    editor inserts a sentence above the passage, and every offset below it
 *    moves. The quote is the truth, with the recorded surroundings to choose
 *    between several copies of it.
 *  - `reanchorAll` says which annotations could not be placed at all. They are
 *    reported, never dropped: losing a student's note because a paragraph was
 *    reworded is the one failure this feature cannot have.
 *  - `fingerprint` is the cheap check that says "the source changed since you
 *    marked this" without downloading a hash of every article on open.
 *  - `mergeAnnotations` is the union two devices (or a restore) will need, and
 *    it ranks deletions by `updatedAt` so a delete on the phone is not
 *    resurrected by the laptop.
 */

export const ANNOTATION_SCHEMA = 1;

export type AnnotationKind = "highlight" | "note" | "ink";

/** What an annotation hangs off. `path` is the site's own identity for the
 *  file (an article's relative path inside the library, an epub or pdf path). */
export type AnnotationSourceType = "article" | "epub" | "pdf";

export interface AnnotationSource {
  type: AnnotationSourceType;
  path: string;
  title?: string;
  /** `fingerprint()` of the source text when the annotation was made. */
  fingerprint?: string;
}

/**
 * A text anchor. `quote` is what the student marked and is the only field that
 * has to be right; `start`/`end` are the offsets we measured at the time and
 * are used as a hint when the quote appears more than once. `before`/`after`
 * are a few characters of context, recorded to break that tie when the text
 * around the passage is unchanged.
 */
export interface TextAnchor {
  kind: "text";
  quote: string;
  start: number;
  end: number;
  before?: string;
  after?: string;
  /** EPUB only: the CFI, which is a stable anchor inside a fixed book. */
  cfi?: string;
}

/** One pen stroke, as flat `x0,y0,x1,y1,…` pairs in 0–1000 page units, so the
 *  same ink lands in the same place at any screen size. */
export interface InkStroke {
  points: number[];
}

/**
 * Ink lives on a page with fixed geometry. Over reflowing markdown text it
 * cannot work: the text rewraps at a different width on rotation, and a stroke
 * drawn over a sentence ends up over a different one. Pages (pdf, or a canvas
 * page in the notebook) have a stable coordinate space; flowing articles do
 * not.
 */
export interface InkAnchor {
  kind: "ink";
  page: number;
  width: number;
  height: number;
  strokes: InkStroke[];
}

export type AnnotationAnchor = TextAnchor | InkAnchor;

export interface Annotation {
  id: string;
  kind: AnnotationKind;
  source: AnnotationSource;
  anchor: AnnotationAnchor;
  color?: string;
  /** The student's own words, markdown. */
  note?: string;
  createdAt: number;
  updatedAt: number;
  /** Tombstone: content dropped, kept so a delete out-ranks the live copy on
   *  the other device instead of being resurrected by it. */
  deletedAt?: number;
  schema: number;
}

export interface Placement {
  start: number;
  end: number;
}

/** Whitespace differences are not differences. Text pulled from rendered HTML
 *  carries newlines and double spaces that the source markdown did not. */
export function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A short, stable hash of a source's text: the length plus a djb2 of the
 * normalised text. Not cryptographic — it answers "did this change since I
 * marked it", and a collision costs a stale badge, not a wrong anchor.
 */
export function fingerprint(text: string): string {
  const norm = normalizeForMatch(text);
  let hash = 5381;
  for (let i = 0; i < norm.length; i++) {
    hash = ((hash << 5) + hash + norm.charCodeAt(i)) | 0;
  }
  return `${norm.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

/** How much surrounding text to keep, in characters, when an annotation is
 *  made. Enough to tell two similar sentences apart, short enough that the
 *  record stays tiny. */
export const CONTEXT_CHARS = 32;

export function contextAround(
  bodyText: string,
  start: number,
  end: number
): { before: string; after: string } {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) {
    return { before: "", after: "" };
  }
  return {
    before: bodyText.slice(Math.max(0, start - CONTEXT_CHARS), start),
    after: bodyText.slice(end, end + CONTEXT_CHARS),
  };
}

/**
 * Where does this anchor sit in the text as it is now?
 *
 * 1. The recorded offsets, if they still slice to exactly the quote. This is
 *    the common case and costs one string compare.
 * 2. The quote itself, when it appears once.
 * 3. Among several copies, the one whose recorded surroundings still match.
 * 4. Otherwise the copy nearest the recorded offset.
 *
 * `null` means the passage is gone. The caller reports that; it does not
 * delete the annotation.
 */
export function placeTextAnchor(anchor: TextAnchor, bodyText: string): Placement | null {
  const quote = anchor.quote ?? "";
  if (!quote || !bodyText) return null;

  const start = Number.isInteger(anchor.start) ? anchor.start : -1;
  const end = Number.isInteger(anchor.end) ? anchor.end : -1;
  if (start >= 0 && end > start && bodyText.slice(start, end) === quote) {
    return { start, end };
  }

  const hits: number[] = [];
  let from = 0;
  while (from <= bodyText.length - quote.length) {
    const idx = bodyText.indexOf(quote, from);
    if (idx < 0) break;
    hits.push(idx);
    from = idx + 1;
  }
  if (hits.length === 0) return null;
  if (hits.length === 1) return { start: hits[0], end: hits[0] + quote.length };

  const before = anchor.before ?? "";
  const after = anchor.after ?? "";
  if (before || after) {
    const contextual = hits.find((idx) => {
      const okBefore =
        !before || bodyText.slice(Math.max(0, idx - before.length), idx) === before;
      const okAfter =
        !after ||
        bodyText.slice(idx + quote.length, idx + quote.length + after.length) === after;
      return okBefore && okAfter;
    });
    if (contextual != null) {
      return { start: contextual, end: contextual + quote.length };
    }
  }

  let best = hits[0];
  let bestDistance = Infinity;
  for (const idx of hits) {
    const distance = Math.abs(idx - start);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = idx;
    }
  }
  return { start: best, end: best + quote.length };
}

export interface ReanchorResult {
  placed: Array<Placement & { id: string }>;
  /** Annotations whose passage is no longer in the text. Kept, shown as such. */
  stale: string[];
}

export function reanchorAll(items: Annotation[], bodyText: string): ReanchorResult {
  const placed: Array<Placement & { id: string }> = [];
  const stale: string[] = [];
  for (const item of liveAnnotations(items)) {
    if (item.anchor.kind !== "text") continue;
    const placement = placeTextAnchor(item.anchor, bodyText);
    if (placement) placed.push({ id: item.id, ...placement });
    else stale.push(item.id);
  }
  return { placed, stale };
}

export function liveAnnotations(items: Annotation[]): Annotation[] {
  return items.filter((item) => item && !item.deletedAt);
}

/**
 * Union of two replicas, newest `updatedAt` wins per id. A tombstone is an
 * ordinary record here, so a delete made on one device out-ranks the older
 * live copy on the other instead of the other resurrecting it.
 */
export function mergeAnnotations(local: Annotation[], remote: Annotation[]): Annotation[] {
  const byId = new Map<string, Annotation>();
  for (const item of [...local, ...remote]) {
    if (!item || typeof item.id !== "string" || !item.id) continue;
    const existing = byId.get(item.id);
    if (!existing || (item.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

/**
 * Thin a stroke before storing it. A finger on a phone emits a point every
 * frame, and most of those points sit on the line between their neighbours:
 * nothing visible is lost by dropping them, and a page of handwriting shrinks
 * by an order of magnitude. That is the difference between ink that fits a
 * sync document and ink that does not.
 *
 * Ramer-Douglas-Peucker: `tolerance` is how far the drawn line may move, in
 * the same 0-1000 page units as the points. The first and last point are
 * always kept, so a stroke never loses its ends.
 */
function perpendicularDistance(
  points: number[],
  index: number,
  from: number,
  to: number
): number {
  const x = points[index * 2];
  const y = points[index * 2 + 1];
  const x1 = points[from * 2];
  const y1 = points[from * 2 + 1];
  const x2 = points[to * 2];
  const y2 = points[to * 2 + 1];
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(x - x1, y - y1);
  const t = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy);
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

export function compactStroke(points: number[], tolerance = 0): number[] {
  const source = Array.isArray(points) ? points.slice() : [];
  const count = Math.floor(source.length / 2);
  if (count <= 2 || tolerance <= 0) return source;

  const keep = new Uint8Array(count);
  keep[0] = 1;
  keep[count - 1] = 1;
  const stack: Array<[number, number]> = [[0, count - 1]];
  while (stack.length) {
    const [from, to] = stack.pop() as [number, number];
    let worst = -1;
    let worstIndex = -1;
    for (let i = from + 1; i < to; i++) {
      const distance = perpendicularDistance(source, i, from, to);
      if (distance > worst) {
        worst = distance;
        worstIndex = i;
      }
    }
    if (worstIndex >= 0 && worst > tolerance) {
      keep[worstIndex] = 1;
      stack.push([from, worstIndex], [worstIndex, to]);
    }
  }

  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    if (keep[i]) out.push(source[i * 2], source[i * 2 + 1]);
  }
  return out;
}

/** Bytes an annotation costs in a sync document, as JSON. */
export function annotationBytes(item: Annotation): number {
  return JSON.stringify(item).length;
}

export function totalBytes(items: Annotation[]): number {
  return items.reduce((sum, item) => sum + annotationBytes(item), 0);
}

export interface NoteDraft {
  title: string;
  body: string;
  tags: string[];
}

/**
 * The bridge into Notes: an annotation turned into a real note. The quote
 * stays a blockquote so it reads as something that came from a source, the
 * student's own words sit under it, and the last line names where it came
 * from.
 */
export function noteDraftFrom(item: Annotation, sourceTitle?: string): NoteDraft {
  const quote =
    item.anchor.kind === "text" ? normalizeForMatch(item.anchor.quote) : "";
  const label = sourceTitle || item.source.title || item.source.path;
  const lines: string[] = [];
  if (quote) lines.push(`> ${quote}`, "");
  if (item.note && item.note.trim()) lines.push(item.note.trim(), "");
  lines.push(`From: ${label}`);

  const title = quote
    ? quote.length > 60
      ? `${quote.slice(0, 57).trimEnd()}...`
      : quote
    : label;

  return { title, body: lines.join("\n").trim(), tags: ["from-reading"] };
}

export interface SourceGroup {
  source: AnnotationSource;
  items: Annotation[];
}

/** Annotations grouped by the thing they came from, newest source first. */
export function groupBySource(items: Annotation[]): SourceGroup[] {
  const groups = new Map<string, SourceGroup>();
  for (const item of liveAnnotations(items)) {
    const key = `${item.source.type}:${item.source.path}`;
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { source: item.source, items: [item] });
  }
  const list = [...groups.values()];
  for (const group of list) {
    group.items.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }
  list.sort((a, b) => {
    const aLast = a.items[a.items.length - 1]?.updatedAt ?? 0;
    const bLast = b.items[b.items.length - 1]?.updatedAt ?? 0;
    return bLast - aLast;
  });
  return list;
}
