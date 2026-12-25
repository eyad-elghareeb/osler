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

import { normaliseToolSettings, type ToolSettings } from "./annotation-tools";

export const ANNOTATION_SCHEMA = 1;


export type AnnotationKind = "highlight" | "note" | "ink" | "text";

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

/**
 * One pen stroke, in the PDF page's own coordinate space: `x0,y0,x1,y1,…` in
 * PDF points (1/72 inch), origin at the page's top-left corner. Storing the
 * page's space rather than the screen's is what makes the same ink land in the
 * same place on an iPad at 200% zoom, a phone at 40%, and a laptop at 100% with
 * the page rotated.
 *
 * `pressures`, when present, is one sample per point in 0–1. A pen that reports
 * pressure writes what it measured; a finger, a trackpad or a mouse reports a
 * flat 0.5, so on those the layer writes a width worked out from how fast the
 * hand moved instead. Either way the record holds the widths the stroke was
 * drawn with, so it looks the same on the next device.
 */
export interface InkStroke {
  points: number[];
  pressures?: number[];
  /** How fast the hand was moving at each sample, in page widths per second.
   *  A pencil drawn fast lays down a lighter line, so the width follows this as
   *  well as the pressure. Optional: strokes recorded before it existed draw
   *  exactly as they did. */
  speeds?: number[];
  /** How wide this stroke was drawn, as a fraction of the page width, so a
   *  hairline stays a hairline at every zoom and after a reload. */
  width?: number;
  /** The stroke's own colour. Ink is the one kind where two colours sit on the
   *  same page, so the colour belongs to the stroke, not to the page. */
  color?: string;
  /** Stroke opacity 0-1; the marker is translucent by definition, so
   *  this must survive reload and sync. Absent = opaque (old records). */
  opacity?: number;
  /** False for a stroke that must not taper, such as the technical pen's. */
  tapered?: boolean;
  /** Which tool drew it, so its pressure profile survives a reload. */
  tool?: "pen" | "pencil" | "mono" | "chisel" | "marker";
  /** A chisel nib's angle, in radians, when the stroke was made with one. */
  nib?: number;
  /** The pen's tilt, one altitude per point in radians: π/2 is upright and 0 is
   *  flat on the page. Written only for a tool whose tilt is switched on, so a
   *  pen that ignores tilt records no angles at all. */
  tilts?: number[];
  /** Which way the pen leans, one azimuth per point in radians. Recorded with
   *  the altitudes, and only when tilt is on. */
  azimuths?: number[];
}

/**
 * Ink lives on a page with fixed geometry. Over reflowing markdown text it
 * cannot work: the text rewraps at a different width on rotation, and a stroke
 * drawn over a sentence ends up over a different one. A PDF page has a stable
 * coordinate space, which is why PDF is the surface ink is built on.
 *
 * `blobKey` is where the page's ink actually lives once it is too big for the
 * sync document: one object in R2 per page, with this record holding only the
 * pointer. A record with a blob key keeps no strokes locally.
 */
export interface InkAnchor {
  kind: "ink";
  /** 0-based page index inside the source PDF. */
  page: number;
  /** Where this stroke sat in the page-shaped record it was split out of. */
  splitFrom?: number;
  /** The page box in PDF points, so a reader that never saw the original can
   *  map the strokes back onto the rendered page at any size. */
  widthPt: number;
  heightPt: number;
  strokes: InkStroke[];
  blobKey?: string;
  bytes?: number;
}

/**
 * A highlight on a PDF page. A PDF has no reliable text offsets to anchor to
 * (its text is laid out, not marked up), so a highlight is a set of boxes on
 * the page, in the page's own points, one box per line it covers. Storing the
 * boxes rather than the selected words is also what lets a highlight be
 * recoloured or widened later without finding the text again.
 */
export interface PdfRectAnchor {
  kind: "rects";
  /** 0-based page index inside the source PDF. */
  page: number;
  widthPt: number;
  heightPt: number;
  /** `x,y,width,height` in PDF points, repeated. */
  rects: number[];
  /** The words that were marked, as the page's text layer gave them. Without
   *  this a note made from a highlight could only say where it was, not what
   *  it said. */
  quote?: string;
}

/**
 * Typed text on a PDF page.
 *
 * Laid on the page rather than pinned to a point: the student taps where the
 * first line should start, types, and the box wraps at a fixed width. Both the
 * width and the font size are stored in PDF points, so the text sits in the
 * same place and reads at the same size on an iPad at 200% zoom, a phone at
 * 40% and a laptop at 100%. The box's height is not stored: it follows from the
 * text, so a box cannot be saved taller than what is in it.
 */
export interface TextBoxAnchor {
  kind: "textbox";
  /** 0-based page index inside the source PDF. */
  page: number;
  widthPt: number;
  heightPt: number;
  /** The box's top-left corner, in PDF points from the page's top-left. */
  x: number;
  y: number;
  /** How wide the text wraps, in PDF points. */
  width: number;
  /** The font size in PDF points. */
  size: number;
  /** Which way the page reads, recorded when the box was placed. A box in an
   *  Arabic chapter starts at its right edge and wraps leftwards; a box written
   *  before this was recorded has no direction and reads left to right, which
   *  is how it was placed. */
  dir?: "ltr" | "rtl";
  text: string;
}

export type AnnotationAnchor = TextAnchor | InkAnchor | PdfRectAnchor | TextBoxAnchor;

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

/** The on-screen box the page is drawn in, in CSS pixels. */
export interface PageViewport {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PagePoint {
  x: number;
  y: number;
  pressure?: number;
}

export type PageRotation = 0 | 90 | 180 | 270;

/**
 * Screen position → the PDF page's own coordinates.
 *
 * This is the single mapping every device goes through, and getting it wrong
 * puts a student's underline under the wrong line on the other device. It
 * accounts for the page being displayed at any size (zoom) and rotated by the
 * reader, both of which the reader reports, and it is independent of device
 * pixel ratio because it works in CSS pixels.
 */
export function toPagePoint(
  clientX: number,
  clientY: number,
  viewport: PageViewport,
  page: { widthPt: number; heightPt: number },
  rotation: PageRotation = 0,
  pressure?: number
): PagePoint {
  const u = viewport.width > 0 ? (clientX - viewport.left) / viewport.width : 0;
  const v = viewport.height > 0 ? (clientY - viewport.top) / viewport.height : 0;
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  const cu = clamp(u);
  const cv = clamp(v);
  const W = page.widthPt;
  const H = page.heightPt;
  let x = cu * W;
  let y = cv * H;
  if (rotation === 90) {
    x = cv * W;
    y = (1 - cu) * H;
  } else if (rotation === 180) {
    x = (1 - cu) * W;
    y = (1 - cv) * H;
  } else if (rotation === 270) {
    x = (1 - cv) * W;
    y = cu * H;
  }
  return pressure == null ? { x, y } : { x, y, pressure };
}

/** The inverse, used to paint a stored stroke back at whatever size and
 *  rotation this reader is showing. */
export function toDisplayPoint(
  point: PagePoint,
  viewport: PageViewport,
  page: { widthPt: number; heightPt: number },
  rotation: PageRotation = 0
): { clientX: number; clientY: number } {
  const W = page.widthPt || 1;
  const H = page.heightPt || 1;
  let u = point.x / W;
  let v = point.y / H;
  if (rotation === 90) {
    const x = u;
    u = 1 - v;
    v = x;
  } else if (rotation === 180) {
    u = 1 - u;
    v = 1 - v;
  } else if (rotation === 270) {
    const x = u;
    u = v;
    v = 1 - x;
  }
  return {
    clientX: viewport.left + u * viewport.width,
    clientY: viewport.top + v * viewport.height,
  };
}

/**
 * Pack a stroke for storage: two bytes per coordinate and one per pressure
 * sample, which is the difference between a 200-page PDF costing 8 MB and
 * costing 40 MB. Round-tripping is lossy by design (about 1/300 of a point,
 * far below anything a screen can show).
 */
export function encodeInkStroke(samples: PagePoint[], page: { widthPt: number; heightPt: number }): number[] {
  const W = page.widthPt || 1;
  const H = page.heightPt || 1;
  const out: number[] = [];
  for (const sample of samples) {
    const qx = Math.round(Math.min(1, Math.max(0, sample.x / W)) * 65535);
    const qy = Math.round(Math.min(1, Math.max(0, sample.y / H)) * 65535);
    const qp = Math.round(Math.min(1, Math.max(0, sample.pressure ?? 0.5)) * 255);
    out.push(qx, qy, qp);
  }
  return out;
}

export function decodeInkStroke(packed: number[], page: { widthPt: number; heightPt: number }): PagePoint[] {
  const W = page.widthPt || 1;
  const H = page.heightPt || 1;
  const samples: PagePoint[] = [];
  for (let i = 0; i + 2 < packed.length; i += 3) {
    samples.push({
      x: (packed[i] / 65535) * W,
      y: (packed[i + 1] / 65535) * H,
      pressure: packed[i + 2] / 255,
    });
  }
  return samples;
}

/** Bytes one encoded stroke costs in a blob, so the plan's numbers are
 *  measured rather than guessed. */
export function inkStrokeBytes(packed: number[]): number {
  return packed.length * 5;
}

/**
 * The identity of a source, independent of how this deployment serves it.
 *
 * A PDF's path used to be recorded as the URL the reader happened to load:
 * "/osler-content/pdf/cardio/ch3.pdf" on a self-hosted instance,
 * "https://<host>/v1/content/pdf/cardio/ch3.pdf" on a cloud one, and
 * "content-files/pdf/cardio/ch3.pdf" as the storage key. Those are three names
 * for one document, and marks saved under one are invisible to the other two,
 * so a deployment change or a second device loses the student's work. What the
 * marks belong to is the file, and that is the part after the category prefix.
 */
const SOURCE_PREFIXES = [
  "/osler-content/pdf/",
  "osler-content/pdf/",
  "/osler-content/library/",
  "osler-content/library/",
  "content-files/pdf/",
  "content-files/library/",
  "/v1/content/pdf/",
  "v1/content/pdf/",
  "/v1/content/library/",
  "v1/content/library/",
];

export function canonicalSourcePath(path: string): string {
  let value = (path ?? "").trim();
  if (!value) return "";
  // A full URL: keep the path, drop the origin, the query and any fragment.
  const scheme = value.indexOf("://");
  if (scheme !== -1) {
    const afterOrigin = value.slice(scheme + 3);
    const slash = afterOrigin.indexOf("/");
    value = slash === -1 ? "" : afterOrigin.slice(slash);
  }
  value = value.split("#")[0].split("?")[0];
  for (const prefix of SOURCE_PREFIXES) {
    const at = value.indexOf(prefix);
    if (at !== -1) return value.slice(at + prefix.length).replace(/^\/+/, "");
  }
  return value.replace(/^\/+/, "");
}

/**
 * The same record under the new identity, or null when it already has it.
 *
 * A record's id embeds its source path ("<path>#ink#<page>"), so the id has to
 * move with the path or the next save would write a second copy beside it.
 */
export function migrateSourceIdentity(item: Annotation): Annotation | null {
  const path = canonicalSourcePath(item.source.path);
  if (!path || path === item.source.path) return null;
  const oldPath = item.source.path;
  const id = item.id.startsWith(`${oldPath}#`) ? `${path}${item.id.slice(oldPath.length)}` : item.id;
  return { ...item, id, source: { ...item.source, path } };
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

/**
 * Where a note made from a mark points: the PDF section at the page the mark is
 * on, or the library at the article. The shape is the one the app's own router
 * builds, so the link is an ordinary internal URL and works after a reload.
 */
/**
 * The way back to a document, from nothing but its source.
 *
 * A list of marks knows which document each one came from but not which page,
 * so this is the one place that turns a source into a route: a PDF opens the
 * reader on its own page, an article opens the library at the passage. Used by
 * the link in a mark's row and by the link a note carries back, so the two can
 * never disagree about where a document lives.
 */
export function sourceHref(source: AnnotationSource, page?: number): string | null {
  const path = source.path;
  if (!path) return null;
  const q = new URLSearchParams({ article: path });
  if (source.type === "pdf") {
    if (page && page > 0) q.set("page", String(page));
    return `/pdfs/?${q.toString()}`;
  }
  if (source.type === "article") return `/library/?${q.toString()}`;
  return null;
}

export function sourceLinkFor(item: Annotation): string | null {
  const page =
    item.anchor.kind === "rects" || item.anchor.kind === "ink" ? item.anchor.page + 1 : undefined;
  return sourceHref(item.source, page);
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
    item.anchor.kind === "text"
      ? normalizeForMatch(item.anchor.quote)
      : item.anchor.kind === "rects"
        ? normalizeForMatch(item.anchor.quote ?? "")
        : "";
  const label = sourceTitle || item.source.title || item.source.path;
  // Ink and PDF highlights have no quote to anchor to: what identifies them is
  // the page they were made on, so the note says which one.
  const page =
    item.anchor.kind === "rects" || item.anchor.kind === "ink" ? item.anchor.page + 1 : null;
  const where = page ? `${label}, page ${page}` : label;
  const lines: string[] = [];
  if (quote) lines.push(`> ${quote}`, "");
  if (item.note && item.note.trim()) lines.push(item.note.trim(), "");
  // The way back: a link to the document, at the page the mark is on, so the
  // note is a way into the reading rather than a copy of it.
  const link = sourceLinkFor(item);
  lines.push(link ? `From: [${where}](${link})` : `From: ${where}`);

  const title = quote
    ? quote.length > 60
      ? `${quote.slice(0, 57).trimEnd()}...`
      : quote
    : page
      ? `${label} · p.${page}`
      : label;

  return { title, body: lines.join("\n").trim(), tags: ["from-reading"] };
}

/**
 * The note a mark becomes, named after the mark.
 *
 * Turning the same highlight into a note twice used to leave two notes with the
 * same words in them, and nothing in either said which mark it came from. The
 * id is the bridge: `notes.save` upserts by id, so converting again refreshes
 * the one note instead of making a second, and the id itself says where the
 * note came from.
 */
export function noteIdFor(annotationId: string): string {
  return `note-ann-${annotationId}`;
}

/**
 * One record per stroke, so two devices marking the same page merge.
 *
 * Ink used to be one record per page holding every stroke on it, which meant
 * the newest write won the whole page: a student who marked page 3 on the iPad
 * and on the laptop kept whichever device saved last, and lost the other's
 * strokes without a word. A record per stroke lets the sync merge per stroke,
 * which is the only merge that matches how ink is actually drawn.
 */
export function strokeRecordId(sourcePath: string, page: number, strokeId: string): string {
  return `${sourcePath}#ink#${page}#${strokeId}`;
}

/**
 * The record a mark is stored under, in one place.
 *
 * The save path writes with this and the marks list reads with it, so a note
 * can never be filed against an id the mark was not stored as. A highlight is
 * one record per page, because the words on a page are one selection; ink is
 * one record per stroke.
 */
export function markRecordId(
  sourcePath: string,
  kind: "ink" | "highlight" | "text",
  page: number,
  markId?: string,
): string {
  const token = (markId ?? "").replace(/#/g, "-");
  if (kind === "text") return token ? `${sourcePath}#tb#${page}#${token}` : `${sourcePath}#tb#${page}`;
  // A highlight is one record per mark, for the same reason ink is one record
  // per stroke: two colours on one page have to merge and delete separately.
  // Without an id it falls back to the page record, which is how the older
  // builds stored a whole page's highlights at once.
  if (kind === "highlight") return token ? `${sourcePath}#hl#${page}#${token}` : `${sourcePath}#hl#${page}`;
  return strokeRecordId(sourcePath, page, token);
}

/** The mark's own id, taken back out of the record it was stored as. A record
 *  written before highlights had ids of their own gives its page one stable
 *  name, so a reload writes the same record rather than a new one each time. */
export function markIdFromRecordId(recordId: string, kind: "ink" | "highlight" | "text"): string {
  // `path#hl#page#mark` is a mark of its own; `path#hl#page` is a whole page's
  // highlights written by an older build, and the page number is not a mark id.
  const parts = recordId.split("#");
  if (kind === "highlight") return parts.length >= 4 ? parts[3] : "page";
  return parts.length >= 4 ? parts[3] : "";
}

/**
 * The per-stroke records a page-shaped ink record becomes, or null when the
 * record is already one stroke or holds none.
 *
 * A stroke id has to survive a reload, so it is minted here and stored in the
 * record id rather than being a position in an array.
 */
export function splitPageInkRecord(
  item: Annotation,
  mintStrokeId: () => string,
): Annotation[] | null {
  if (item.kind !== "ink" || item.anchor.kind !== "ink") return null;
  const strokes = item.anchor.strokes ?? [];
  if (!strokes.length) return null;
  // One stroke is already one record: there is nothing to split, and splitting
  // it would mint a new id on every load, so the store grew by a record and a
  // tombstone each time the document was opened and the stroke's identity
  // changed under sync. Only a record holding several strokes needs this.
  if (strokes.length < 2) return null;
  const path = canonicalSourcePath(item.source.path) || item.source.path;
  // Held in a local so the narrowing survives into the callback.
  const anchor: InkAnchor = item.anchor;
  const page = anchor.page + 1;
  return strokes.map((stroke, index) => ({
    ...item,
    id: strokeRecordId(path, page, mintStrokeId()),
    anchor: { ...anchor, strokes: [stroke], splitFrom: index },
  }));
}

/**
 * A backup of everything marked, in one file the student owns.
 *
 * Sync only helps a device that is signed in and online; a cleared browser, a
 * device change or an instance without cloud has nothing to fall back on. The
 * file is the fallback: every record, tombstones included, so a restore cannot
 * resurrect something that was deliberately erased.
 */
export interface AnnotationBackup {
  kind: "osler-annotations";
  version: 1;
  exportedAt: number;
  items: Annotation[];
  /** The pens, as they were when the file was written. Optional: a file
   *  written before the pens had settings of their own is still a backup. */
  tools?: Record<string, ToolSettings>;
}

export function buildBackup(
  items: Annotation[],
  now = Date.now(),
  tools?: Record<string, ToolSettings>,
): AnnotationBackup {
  return {
    kind: "osler-annotations",
    version: 1,
    exportedAt: now,
    items: items.slice(),
    ...(tools ? { tools } : {}),
  };
}

export interface BackupRead {
  /** The records that could be read, ready for import. */
  items: Annotation[];
  /** How many entries were not an annotation at all. */
  skipped: number;
  /** The pens the file carried, when it carried any. */
  tools?: Record<string, ToolSettings>;
  /** Set when the file is not one of ours at all. */
  error?: "not-a-backup" | "unreadable";
}

/** Read a backup file, keeping every record that looks like one and counting
 *  the rest. A file that is not ours is refused rather than half-imported. */
export function parseBackup(text: string): BackupRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { items: [], skipped: 0, error: "unreadable" };
  }
  const record = parsed as Partial<AnnotationBackup> | null;
  if (!record || record.kind !== "osler-annotations" || !Array.isArray(record.items)) {
    return { items: [], skipped: 0, error: "not-a-backup" };
  }
  const items: Annotation[] = [];
  let skipped = 0;
  for (const entry of record.items) {
    const item = entry as Partial<Annotation> | null;
    const shaped =
      item &&
      typeof item === "object" &&
      typeof item.id === "string" &&
      item.id.length > 0 &&
      (item.kind === "highlight" || item.kind === "note" || item.kind === "ink" || item.kind === "text") &&
      typeof item.source === "object" &&
      item.source !== null &&
      typeof item.source.path === "string" &&
      typeof item.anchor === "object" &&
      item.anchor !== null;
    if (!shaped) {
      skipped += 1;
      continue;
    }
    const path = canonicalSourcePath(item.source!.path) || item.source!.path;
    items.push({ ...(item as Annotation), source: { ...item.source!, path } });
  }
  return { items, skipped, ...(record.tools ? { tools: normaliseToolSettings(record.tools) } : {}) };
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
