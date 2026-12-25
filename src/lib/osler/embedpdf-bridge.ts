/**
 * The annotation bridge between Osler's store and the EmbedPDF reader.
 *
 * Osler's records stay canonical: sync, backup, the marks panel and
 * note-from-mark all read them, so EmbedPDF annotations are a projection of
 * those records on open and a write-back of the student's edits afterwards —
 * never a second store. Identity travels in the annotation name (`nm`):
 * `osler:<record id, URI-encoded>` for a projected record, and the viewer's
 * `annotationNamePrefix` (`osler-new:`) stamps everything the student creates
 * in the reader, so publisher annotations already inside a PDF are never
 * mistaken for the student's own marks and never written to the store.
 *
 * Geometry is the easy half: both sides speak PDF points from the page's
 * top-left (EmbedPDF's page space is y-down, like ours), so no axis flips.
 * What does not survive is ink character — pressure, tilt, speed, taper and
 * nib have no standard PDF ink fields. The original record keeps them: a
 * write-back that finds the geometry unchanged writes nothing at all, and
 * only a real edit replaces the stroke, flat-pressure, the way finger and
 * mouse ink already is.
 *
 * Records this bridge cannot represent (a `blobKey` ink record, an article
 * text anchor, an unknown anchor) are left completely untouched: not
 * projected, not deleted, not rewritten. Losing a student's mark because the
 * reader changed is the one failure this file exists to prevent.
 */

import type { Annotation, InkStroke } from "./annotations";

/** Name prefix for a projected Osler record: `osler:<encoded record id>`. */
export const OSLER_NM_PREFIX = "osler:";
/** The viewer's annotationNamePrefix: stamps marks created in the reader. */
export const OSLER_NEW_NM_PREFIX = "osler-new:";

/** The slice of an EmbedPDF annotation this bridge reads and writes. The
 *  full record carries dozens of engine fields; structural typing keeps the
 *  bridge honest about the few it depends on. */
export interface EmbedAnnotation {
  subtype: string;
  nm?: string | null;
  contents?: string | null;
  subject?: string | null;
  color?: string | null;
  opacity?: number | null;
  quadPoints?: ReadonlyArray<{
    upperLeft: { x: number; y: number };
    upperRight: { x: number; y: number };
    lowerLeft: { x: number; y: number };
    lowerRight: { x: number; y: number };
  }> | null;
  inkList?: ReadonlyArray<ReadonlyArray<{ x: number; y: number }>> | null;
  strokeWidth?: number | null;
  box?: { x: number; y: number; width: number; height: number } | null;
  rect?: { x: number; y: number; width: number; height: number } | null;
  fontSize?: number | null;
  fontColor?: string | null;
  textAlign?: string | null;
}

/** A draft for `annotation.create(pageIndex, draft)`. */
export interface EmbedDraft extends EmbedAnnotation {
  subtype: "highlight" | "ink" | "free-text";
  nm: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function nmForRecord(recordId: string): string {
  return `${OSLER_NM_PREFIX}${encodeURIComponent(recordId)}`;
}

/** The record id a projected annotation carries, or null for anything else. */
export function recordIdFromNm(nm: string | null | undefined): string | null {
  if (!nm || !nm.startsWith(OSLER_NM_PREFIX) || nm.startsWith(OSLER_NEW_NM_PREFIX)) return null;
  try {
    return decodeURIComponent(nm.slice(OSLER_NM_PREFIX.length));
  } catch {
    return null;
  }
}

/** True for a mark the student created inside the reader (prefix-stamped). */
export function isReaderCreated(nm: string | null | undefined): boolean {
  return Boolean(nm && nm.startsWith(OSLER_NEW_NM_PREFIX));
}

/**
 * One Osler record as an EmbedPDF draft, or null when the record is not a
 * PDF mark this reader can show. The page index rides beside the draft
 * because `create` takes it separately.
 */
export function draftFromRecord(
  record: Annotation,
): { page: number; draft: EmbedDraft } | null {
  if (record.deletedAt) return null;
  const anchor = record.anchor;
  const nm = nmForRecord(record.id);
  const contents = record.note?.trim() ? record.note : null;

  if (record.kind === "highlight" && anchor.kind === "rects") {
    if (!anchor.rects.length || anchor.rects.length % 4 !== 0) return null;
    const quadPoints: NonNullable<EmbedAnnotation["quadPoints"]>[number][] = [];
    for (let i = 0; i < anchor.rects.length; i += 4) {
      const [x, y, w, h] = anchor.rects.slice(i, i + 4).map(round2);
      quadPoints.push({
        upperLeft: { x, y },
        upperRight: { x: round2(x + w), y },
        lowerLeft: { x, y: round2(y + h) },
        lowerRight: { x: round2(x + w), y: round2(y + h) },
      });
    }
    return {
      page: anchor.page,
      draft: {
        subtype: "highlight",
        nm,
        quadPoints,
        color: record.color ?? "#fef08a",
        opacity: 0.6,
        contents,
        // The quote has no field of its own in a PDF highlight; the subject
        // carries it so a write-back keeps the words the note is about.
        subject: anchor.quote ?? null,
      },
    };
  }

  if (record.kind === "ink" && anchor.kind === "ink") {
    // A blob-backed record keeps no strokes locally; projecting an empty
    // annotation would invite a write-back that erases the pointer.
    if (anchor.blobKey || !anchor.strokes.length) return null;
    const inkList = anchor.strokes
      .filter((stroke) => stroke.points.length >= 4)
      .map((stroke) => {
        const path: { x: number; y: number }[] = [];
        for (let i = 0; i + 1 < stroke.points.length; i += 2) {
          path.push({ x: round2(stroke.points[i]), y: round2(stroke.points[i + 1]) });
        }
        return path;
      });
    if (!inkList.length) return null;
    const first = anchor.strokes[0];
    return {
      page: anchor.page,
      draft: {
        subtype: "ink",
        nm,
        inkList,
        color: first.color ?? record.color ?? "#1f2329",
        strokeWidth: Math.max(0.5, round2((first.width ?? 0.004) * (anchor.widthPt || 612))),
        opacity: 1,
        contents,
      },
    };
  }

  if (record.kind === "text" && anchor.kind === "textbox") {
    return {
      page: anchor.page,
      draft: {
        subtype: "free-text",
        nm,
        box: { x: round2(anchor.x), y: round2(anchor.y), width: round2(anchor.width), height: round2(anchor.size * 1.4) },
        contents: anchor.text,
        fontSize: anchor.size,
        fontColor: record.color ?? "#1f2329",
        textAlign: anchor.dir === "rtl" ? "right" : "left",
      },
    };
  }

  return null;
}

export interface PageSize {
  widthPt: number;
  heightPt: number;
}

/**
 * What a write-back should store for one annotation the student touched.
 * `id` is the record it belongs to (the projected id, or a fresh one minted
 * from the reader-stamped name for a new mark); `records` is one record per
 * stroke for ink, one otherwise. Returns null for annotations that are not
 * the student's Osler marks (publisher annotations, unsupported kinds).
 */
export function recordsFromAnnotation(
  annotation: EmbedAnnotation,
  page: number,
  size: PageSize,
  source: { path: string; title?: string },
  existing?: Annotation,
): Annotation[] | null {
  const projectedId = recordIdFromNm(annotation.nm);
  const fresh = isReaderCreated(annotation.nm);
  if (!projectedId && !fresh) return null;
  const baseId =
    projectedId ??
    `${source.path}#${annotation.subtype === "ink" ? "ink" : annotation.subtype === "free-text" ? "tb" : "hl"}#${page + 1}#${(annotation.nm ?? "").slice(OSLER_NEW_NM_PREFIX.length).replace(/[^A-Za-z0-9_-]/g, "-")}`;
  const now = Date.now();
  const common = {
    source: { type: "pdf" as const, path: source.path, title: source.title },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    schema: 1,
  };
  const note = annotation.contents?.trim() ? annotation.contents : undefined;

  if (annotation.subtype === "highlight" && annotation.quadPoints?.length) {
    const rects: number[] = [];
    for (const quad of annotation.quadPoints) {
      const xs = [quad.upperLeft.x, quad.upperRight.x, quad.lowerLeft.x, quad.lowerRight.x];
      const ys = [quad.upperLeft.y, quad.upperRight.y, quad.lowerLeft.y, quad.lowerRight.y];
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      rects.push(round2(x), round2(y), round2(Math.max(...xs) - x), round2(Math.max(...ys) - y));
    }
    return [
      {
        ...common,
        id: baseId,
        kind: "highlight",
        color: annotation.color ?? existing?.color ?? "#fef08a",
        note,
        anchor: {
          kind: "rects",
          page,
          widthPt: size.widthPt,
          heightPt: size.heightPt,
          rects,
          quote: annotation.subject ?? (existing?.anchor.kind === "rects" ? existing.anchor.quote : undefined),
        },
      },
    ];
  }

  if (annotation.subtype === "ink" && annotation.inkList?.length) {
    const color = annotation.color ?? existing?.color ?? "#1f2329";
    return annotation.inkList
      .filter((path) => path.length >= 2)
      .map((path, index) => {
        const points: number[] = [];
        for (const point of path) points.push(round2(point.x), round2(point.y));
        const stroke: InkStroke = {
          points,
          pressures: path.map(() => 0.5),
          width: (annotation.strokeWidth ?? 2) / (size.widthPt || 612),
          color,
          tool: "pen",
        };
        return {
          ...common,
          // The first stroke keeps the projected record's id (and its note);
          // grouped extra strokes become their own records beside it.
          id: index === 0 ? baseId : `${baseId}-s${index}`,
          kind: "ink" as const,
          color,
          note: index === 0 ? note : undefined,
          anchor: {
            kind: "ink" as const,
            page,
            widthPt: size.widthPt,
            heightPt: size.heightPt,
            strokes: [stroke],
          },
        };
      });
  }

  if (annotation.subtype === "free-text") {
    const box = annotation.box ?? annotation.rect;
    if (!box) return null;
    const text = annotation.contents ?? "";
    return [
      {
        ...common,
        id: baseId,
        kind: "text",
        color: annotation.fontColor ?? existing?.color,
        // A text box's words are the anchor text, not a note on the mark.
        note: existing?.note,
        anchor: {
          kind: "textbox",
          page,
          widthPt: size.widthPt,
          heightPt: size.heightPt,
          x: round2(box.x),
          y: round2(box.y),
          width: round2(box.width),
          size: annotation.fontSize ?? 12,
          dir: annotation.textAlign === "right" ? "rtl" : "ltr",
          text,
        },
      },
    ];
  }

  return null;
}

/**
 * Whether a write-back record says anything the stored record does not.
 * The projection round-trip must be a no-op: saving it would bump
 * `updatedAt`, win sync merges it has no business winning, and flatten ink
 * character (pressure/tilt) that only the stored record still holds.
 */
export function recordChanged(next: Annotation, existing: Annotation | undefined): boolean {
  if (!existing) return true;
  const strip = (r: Annotation) =>
    JSON.stringify({
      kind: r.kind,
      color: r.color ?? null,
      note: r.note?.trim() ? r.note : null,
      anchor: normaliseAnchor(r),
    });
  return strip(next) !== strip(existing);
}

function normaliseAnchor(record: Annotation): unknown {
  const anchor = record.anchor;
  if (anchor.kind === "ink") {
    // Compare geometry and paint only: pressure/tilt/speed live solely in
    // the stored record and must not read as a change by their absence.
    return {
      kind: anchor.kind,
      page: anchor.page,
      strokes: anchor.strokes.map((s) => ({
        points: s.points.map(round2),
        width: s.width ? round2(s.width * (anchor.widthPt || 612)) : null,
        color: s.color ?? record.color ?? null,
      })),
    };
  }
  if (anchor.kind === "rects") {
    return { ...anchor, rects: anchor.rects.map(round2), widthPt: 0, heightPt: 0 };
  }
  if (anchor.kind === "textbox") {
    return { ...anchor, x: round2(anchor.x), y: round2(anchor.y), width: round2(anchor.width), widthPt: 0, heightPt: 0 };
  }
  return anchor;
}
