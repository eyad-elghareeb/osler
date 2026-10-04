// Shared single-file adopt core for the rclone-first workflow.
//
// The HTTP `backfill` handler, the one-shot `adopt-folder` handler and the
// MCP `backfill_folder` / `adopt_folder` tools all adopt raw
// `content-files/` packs into managed `content_objects` — one bad inline copy
// of this logic (type inference, title override, sibling image copy) and the
// three paths silently diverge. This module is the single implementation:
// callers list candidates, check their own registries and batch their own D1
// writes; the per-file R2 work lives here.
//
// Operates on raw R2Bucket + scalar params only (never the worker Env or the
// MCP ctx) so both surfaces can call it without a circular import.

import { CATEGORY_TO_DEFAULT_TYPE, guessImageContentType } from "./r2-keys";

export interface AdoptedFile {
  /** New content_objects id (caller generates it — keeps UUID logic local). */
  objectId: string;
  /** Managed working-copy base, e.g. `content/quiz/<uuid>`. */
  r2Base: string;
  contentType: string;
  title: string;
  /** The raw student-facing key this was adopted from. */
  key: string;
  /** Draft/published bodies staged to the managed base. */
  body: string;
  /** R2 subrequests spent (get + 2 puts + image list + 2 per image). */
  ops: number;
  /** Non-fatal notes (image copy failures) — capped by the caller. */
  errors: string[];
}

/**
 * Adopt one raw content file into a managed working copy (draft + published
 * JSON) plus its sibling `images/` folder. Throws when the source is missing
 * or unreadable — the caller records it and moves on.
 *
 * Mirrors the legacy inline backfill exactly: explicit `type` wins, then
 * mixed (mcq+written), then per-shape inference, then the category default;
 * the JSON `title` overrides the filename-derived title when present.
 */
export async function adoptOneBackfillFile(
  r2: R2Bucket,
  objectId: string,
  key: string,
  /** Scope prefix WITH trailing slash, e.g. `content-files/qbank/cardio/`. */
  prefix: string,
  cat: string,
  imageLimit = 50,
  /** Shared subrequest ledger — the core stops copying images while headroom
   *  is left instead of dying mid-loop on the invocation cap. */
  budget?: { used: number; cap: number },
): Promise<AdoptedFile> {
  const rel = key.slice(prefix.length);
  const fileSegment = rel;
  const tail = fileSegment.split("/").pop() ?? fileSegment;
  const idBase = tail.replace(/\.[^.]+$/, "");
  // Single ledger: the caller's shared budget when provided, else a local
  // counter returned for information.
  const ledger = budget ?? { used: 0, cap: Number.POSITIVE_INFINITY };
  const startOps = ledger.used;
  const spend = (n: number) => { ledger.used += n; };
  const headroom = (reserve: number) => ledger.used < ledger.cap - reserve;

  spend(1);
  const src = await r2.get(key);
  if (!src) throw new Error("Source key not found");
  const text = await src.text();

  let contentType: string | undefined;
  if (fileSegment.endsWith(".md") || fileSegment.endsWith(".html") || fileSegment.endsWith(".pdf") || fileSegment.endsWith(".epub")) {
    contentType = "library";
  } else if (fileSegment.endsWith(".json")) {
    try {
      const j = JSON.parse(text);
      const jHasMcq = (Array.isArray(j.questions) && j.questions.length > 0) ||
        (Array.isArray(j.passages) && j.passages.length > 0);
      const jHasWritten = Array.isArray(j.prompts) && j.prompts.length > 0;
      if (typeof j.type === "string" && j.type.trim()) contentType = j.type.trim();
      else if (jHasMcq && jHasWritten) contentType = "mixed";
      else if (Array.isArray(j.questions)) contentType = "quiz";
      else if (Array.isArray(j.passages)) contentType = "bank";
      else if (Array.isArray(j.prompts)) contentType = "written";
      else if (Array.isArray((j as any).cards) || Array.isArray((j as any).decks) || Array.isArray((j as any).subdecks)) contentType = "flashcard";
      else if (Array.isArray((j as any).stations)) contentType = "osce";
      else if (Array.isArray((j as any).videos)) contentType = "video";
    } catch {}
  }
  if (!contentType) {
    contentType = CATEGORY_TO_DEFAULT_TYPE[cat] || "quiz";
  }

  const r2Base = `content/${contentType}/${objectId}`;
  let title = idBase.replace(/[-_]+/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase());
  try {
    const j = JSON.parse(text);
    if (typeof j.title === "string" && j.title.trim()) title = j.title.trim().slice(0, 200);
  } catch {}

  spend(2);
  await Promise.all([
    r2.put(`${r2Base}/draft.json`, text, { httpMetadata: { contentType: "application/json" } }),
    r2.put(`${r2Base}/published.json`, text, { httpMetadata: { contentType: "application/json" } }),
  ]);

  // Copy the pack's sibling images/ so the adopted object is self-contained.
  // Bounded per pack and failure-tolerant: one unreadable image must not fail
  // the whole file. Stops while headroom is left instead of dying mid-loop on
  // the invocation cap.
  const errors: string[] = [];
  const dir = fileSegment.includes("/") ? fileSegment.slice(0, fileSegment.lastIndexOf("/") + 1) : "";
  const imgPrefix = `${prefix}${dir}images/`;
  try {
    spend(1);
    const imgListed: any = await r2.list({ prefix: imgPrefix, limit: imageLimit });
    if (imgListed && imgListed.objects) {
      for (const imgObj of imgListed.objects) {
        if (!headroom(4)) break;
        const imgRel = String(imgObj.key).slice(imgPrefix.length);
        if (!imgRel || imgRel.endsWith("/")) continue;
        try {
          spend(2);
          const imgFile = await r2.get(imgObj.key);
          if (!imgFile) continue;
          const imgBuf = await imgFile.arrayBuffer();
          await r2.put(`${r2Base}/images/${imgRel}`, imgBuf, {
            httpMetadata: { contentType: guessImageContentType(imgRel) },
          });
        } catch (imgErr: any) {
          if (errors.length < 50) errors.push(`${imgObj.key}: ${imgErr?.message ?? imgErr}`);
        }
      }
    }
  } catch (imgListErr: any) {
    if (errors.length < 50) errors.push(`${imgPrefix}: ${imgListErr?.message ?? imgListErr}`);
  }

  return { objectId, r2Base, contentType, title, key, body: text, ops: ledger.used - startOps, errors };
}
