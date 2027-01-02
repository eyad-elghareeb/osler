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
import { imageCeilingRefusal } from "./image-probe";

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
  /** True when the sibling image copy stopped EARLY for a reason another run
   *  can fix: the subrequest budget ran out mid-folder. Callers must SKIP the
   *  D1 insert so the file is retried whole (puts are idempotent) rather than
   *  adopting a working copy missing images.
   *
   *  This is deliberately NOT set when the pack simply has more images than
   *  `imageLimit` — see `imagesOverLimit`. */
  imagesTruncated: boolean;
  /** Images beyond `imageLimit` that were NOT copied into the working copy,
   *  because the pack has more siblings than one adopt may take. This is a
   *  LOWER BOUND: the listing stops at `imageLimit + 1`, so the true shortfall
   *  can be larger and R2 never reports the total. Retryable never: the limit is
   *  configuration, so the file is adopted anyway and the shortfall reported.
   *  The published `content-files/` copy is untouched, so this degrades the
   *  editor preview, not what students read. */
  imagesOverLimit: number;
}

/** Managed packs are parsed, validated and served as JSON — a single file
 *  bigger than this cannot be validated or edited and would blow the worker
 *  memory ceiling on `.text()`. Refused with a clear error, never silently. */
export const MAX_MANAGED_PACK_BYTES = 30 * 1024 * 1024;

/** Sibling images copied per adopted file. Image puts are idempotent, so a
 *  file that hits the cap is retried whole next run (see imagesTruncated). */
export const ADOPT_IMAGE_LIMIT = 200;

/** Per-file manifest contribution. Pure data — aggregated per folder by
 *  mergeFileMetas, cached per file in `fileCounts`/folder aggregates so a
 *  1000-file scope never re-downloads bodies it already accounted for. */
export interface FileMeta {
  questionCount: number;
  itemCount: number;
  /** The pack's authored `meta.title`. mergeFileMetas spreads it after the
   *  folder-derived node title, so an Arabic pack titled in Arabic stops
   *  displaying its English folder name. Mirrors getPackMetadata in
   *  scripts/generate-content-manifests.js. Cached entries written before
   *  this field existed simply lack it and keep the folder title until the
   *  file next changes, the same convergence description/lang already use. */
  title?: string;
  description?: string;
  lang?: "en" | "ar";
  /** Admin review weight for this file, 0-100, read from the file's own top
   *  level (or its `meta` block). It rides the file so the manifest never
   *  disagrees with the content, and the per-file cache below is keyed by the
   *  R2 size/etag — so changing a weight invalidates that file's entry and the
   *  next regeneration re-reads it. No extra pass needed. */
  reviewWeight?: number;
  tags: string[];
  stationSummary: Array<{ id?: string; title?: string; specialty?: string; difficulty?: string; type?: string; time?: number }>;
  stationSpecialties: string[];
  stationDifficulties: string[];
  stationTypes: string[];
  stationTimeMax: number;
}

const EMPTY_META: FileMeta = {
  questionCount: 0,
  itemCount: 0,
  tags: [],
  stationSummary: [],
  stationSpecialties: [],
  stationDifficulties: [],
  stationTypes: [],
  stationTimeMax: 0,
};

/**
 * Manifest contribution of one data file. Pure — no R2.
 *
 * - `text == null` (body not fetched and not preloaded) → null: the caller
 *   defers the file and marks the node stale instead of guessing.
 * - Non-JSON data files (md/pdf/…) count 1 item without needing a body.
 * - Unparseable JSON contributes zero (mirrors the manifest generator, which
 *   skips malformed packs rather than counting ghosts).
 */
export function metadataForDataFile(fileName: string, text: string | null): FileMeta | null {
  if (text == null) return null;
  if (!fileName.endsWith(".json")) {
    return { ...EMPTY_META, itemCount: 1, tags: [] };
  }
  let data: Record<string, any>;
  try {
    data = JSON.parse(text) as Record<string, any>;
  } catch {
    return { ...EMPTY_META, tags: [] };
  }
  const FILE_KEYS = ["questions", "passages", "prompts", "cards", "videos", "stations"] as const;
  let questionCount = 0;
  let itemCount = 0;
  let title: string | undefined;
  let description: string | undefined;
  let lang: "en" | "ar" | undefined;
  const tags = new Set<string>();
  const stationSummary: FileMeta["stationSummary"] = [];
  const stationSpecialties = new Set<string>();
  const stationDifficulties = new Set<string>();
  const stationTypes = new Set<string>();
  let stationTimeMax = 0;
  const meta = data.meta && typeof data.meta === "object" ? data.meta : {};
  if (typeof meta.title === "string" && meta.title.trim()) title = meta.title.trim().slice(0, 200);
  if (typeof meta.description === "string") description = meta.description;
  if (meta.lang === "en" || meta.lang === "ar") lang = meta.lang;
  const rawWeight = typeof data.reviewWeight === "number" ? data.reviewWeight : meta.reviewWeight;
  const reviewWeight = typeof rawWeight === "number" && Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : undefined;
  for (const key of FILE_KEYS) {
    const entries = Array.isArray((data as any)[key]) ? (data as any)[key] : [];
    itemCount += entries.length;
    questionCount += key === "passages"
      ? entries.reduce((n: number, p: any) => n + (Array.isArray(p?.questions) ? p.questions.length : 1), 0)
      : entries.length;
    if (key === "questions" && Array.isArray((data as any).emqs)) {
      const sets = (data as any).emqs as any[];
      itemCount += sets.length;
      questionCount += sets.reduce((n: number, s: any) => n + (Array.isArray(s?.stems) ? s.stems.length : 0), 0);
      for (const set of sets) {
        if (!set || typeof set !== "object") continue;
        for (const tag of Array.isArray(set.tags) ? set.tags : []) {
          if (typeof tag === "string" && tag.trim()) tags.add(tag.trim());
        }
        for (const stem of Array.isArray(set.stems) ? set.stems : []) {
          for (const tag of Array.isArray(stem?.tags) ? stem.tags : []) {
            if (typeof tag === "string" && tag.trim()) tags.add(tag.trim());
          }
        }
      }
    }
    for (const entry of entries) {
      if (!Array.isArray(entry?.tags)) continue;
      for (const tag of entry.tags) if (typeof tag === "string" && tag.trim()) tags.add(tag.trim());
    }
    if (key === "stations") {
      for (const station of entries) {
        if (!station || typeof station !== "object") continue;
        const id = typeof station.id === "string" ? station.id : undefined;
        const title = typeof station.title === "string" ? station.title : undefined;
        const specialty = typeof station.specialty === "string" ? station.specialty : undefined;
        const difficulty = typeof station.difficulty === "string" ? station.difficulty : undefined;
        const type = typeof station.type === "string" ? station.type : undefined;
        const time = typeof station.time === "number" ? station.time : undefined;
        if (specialty) stationSpecialties.add(specialty);
        if (difficulty) stationDifficulties.add(difficulty);
        if (type) stationTypes.add(type);
        if (typeof time === "number" && time > stationTimeMax) stationTimeMax = time;
        stationSummary.push({ id, title, specialty, difficulty, type, time });
      }
    }
  }
  return {
    questionCount,
    itemCount,
    ...(reviewWeight !== undefined ? { reviewWeight } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(lang ? { lang } : {}),
    tags: [...tags].sort(),
    stationSummary,
    stationSpecialties: [...stationSpecialties].sort(),
    stationDifficulties: [...stationDifficulties].sort(),
    stationTypes: [...stationTypes].sort(),
    stationTimeMax,
  };
}

/**
 * Aggregate per-file contributions into one folder-level metadata object —
 * the exact shape manifestMetadataForFiles returns (counts always present,
 * description/lang/tags only when non-empty, station roll-up only for OSCE).
 */
export function mergeFileMetas(parts: FileMeta[]): Record<string, any> {
  let questionCount = 0;
  let itemCount = 0;
  let title: string | undefined;
  let description: string | undefined;
  let lang: "en" | "ar" | undefined;
  const tags = new Set<string>();
  const stationSummary: FileMeta["stationSummary"] = [];
  const stationSpecialties = new Set<string>();
  const stationDifficulties = new Set<string>();
  const stationTypes = new Set<string>();
  let stationTimeMax = 0;
  let reviewWeight: number | undefined;
  for (const p of parts) {
    questionCount += p.questionCount;
    itemCount += p.itemCount;
    // Highest wins when a pack ships several data files, so the weight is
    // deterministic whichever file order the listing returns.
    if (typeof p.reviewWeight === "number" && p.reviewWeight > (reviewWeight ?? 0)) reviewWeight = p.reviewWeight;
    if (!title && p.title) title = p.title;
    if (!description && p.description) description = p.description;
    if (!lang && p.lang) lang = p.lang;
    for (const t of p.tags) tags.add(t);
    for (const s of p.stationSummary) stationSummary.push(s);
    for (const s of p.stationSpecialties) stationSpecialties.add(s);
    for (const s of p.stationDifficulties) stationDifficulties.add(s);
    for (const s of p.stationTypes) stationTypes.add(s);
    if (p.stationTimeMax > stationTimeMax) stationTimeMax = p.stationTimeMax;
  }
  if (!description && stationSummary.length > 0) {
    const sp = [...stationSpecialties].sort();
    if (sp.length > 0) {
      description = `${stationSummary.length} station${stationSummary.length === 1 ? "" : "s"} · ${sp.join(", ")}`;
    }
  }
  if (stationSummary.length > 0) {
    for (const sp of stationSpecialties) if (typeof sp === "string" && sp.trim()) tags.add(sp.trim());
    for (const tp of stationTypes) if (typeof tp === "string" && tp.trim()) tags.add(tp.trim());
  }
  const result: Record<string, any> = {
    questionCount,
    itemCount,
    ...(reviewWeight !== undefined ? { reviewWeight } : {}),
    // Spread after the folder-derived node title by the caller, so the
    // authored title wins for leaf packs; branches never merge file metas.
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(lang ? { lang } : {}),
    ...(tags.size ? { tags: [...tags].sort() } : {}),
  };
  if (stationSummary.length > 0) {
    result.stationSummary = stationSummary;
    result.stationSpecialties = [...stationSpecialties].sort();
    result.stationDifficulties = [...stationDifficulties].sort();
    result.stationTypes = [...stationTypes].sort();
    if (stationTimeMax > 0) result.stationTimeMax = stationTimeMax;
  }
  return result;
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
  imageLimit = ADOPT_IMAGE_LIMIT,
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
  // R2 reports size without downloading: refuse an unvalidatable pack with a
  // clear error instead of blowing the 128 MB worker memory on .text().
  const size = typeof src.size === "number" ? src.size : 0;
  if (size > MAX_MANAGED_PACK_BYTES) {
    throw new Error(
      `File is ${(size / 1048576).toFixed(1)} MB; managed packs are capped at 30 MB (split the pack or host it as a library PDF)`,
    );
  }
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

  // Refuse a pack whose sibling images declare impossible dimensions BEFORE
  // anything is written. Every other door refuses these at the point the bytes
  // land (image-probe.ts); this is the door an operator drives, so without it
  // the pack is adopted and the bomb reaches students with nobody in the loop.
  // A refusal names the file and adopts nothing, so the operator fixes the
  // image and re-runs — adoption is idempotent.
  const dir = fileSegment.includes("/") ? fileSegment.slice(0, fileSegment.lastIndexOf("/") + 1) : "";
  const imgPrefix = `${prefix}${dir}images/`;
  const errors: string[] = [];
  let imagesTruncated = false;
  let imagesOverLimit = 0;
  let probeOutOfBudget = false;
  {
    spend(1);
    const probeListed: any = await r2.list({ prefix: imgPrefix, limit: imageLimit });
    for (const probeObj of (probeListed?.objects || []) as any[]) {
      const probeRel = String(probeObj.key).slice(imgPrefix.length);
      if (!probeRel || probeRel.endsWith("/")) continue;
      // One header read per image: a prefix get, never the whole body. The
      // head is the same 1 MiB the raw asset door buffers — a JPEG's frame
      // header sits behind its APP/EXIF segments, so the old 64-byte head
      // could not prove most JPEGs at all and read their dimensions as
      // unknown (allowed). A header padded past even this head now refuses
      // as unverifiable instead of passing.
      if (!headroom(4)) { probeOutOfBudget = true; break; }
      spend(1);
      const head = await r2.get(probeObj.key, { range: { offset: 0, length: 1024 * 1024 } });
      if (!head?.arrayBuffer) continue;
      const refusal = imageCeilingRefusal(new Uint8Array(await head.arrayBuffer()));
      if (refusal) {
        throw new Error(`${probeObj.key}: ${refusal} Nothing was adopted — resize the image and re-upload the pack.`);
      }
    }
  }
  if (probeOutOfBudget) {
    // Not probed is not the same as fine: skip the insert so the next run
    // finishes the folder, exactly like a truncated image copy.
    errors.push(`${imgPrefix}: image check ran out of request budget — pack will be retried next run`);
    return { objectId, r2Base, contentType, title, key, body: text, ops: ledger.used - startOps, errors, imagesTruncated: true, imagesOverLimit: 0 };
  }

  spend(2);
  await Promise.all([
    r2.put(`${r2Base}/draft.json`, text, { httpMetadata: { contentType: "application/json" } }),
    r2.put(`${r2Base}/published.json`, text, { httpMetadata: { contentType: "application/json" } }),
  ]);

  // Copy the pack's sibling images/ so the adopted object is self-contained.
  // Bounded per pack and failure-tolerant: one unreadable image must not fail
  // the whole file. Stops while headroom is left instead of dying mid-loop on
  // the invocation cap. Streamed end to end — image bytes are never buffered.
  try {
    spend(1);
    const imgListed: any = await r2.list({ prefix: imgPrefix, limit: imageLimit + 1 });
    const imgObjs: any[] = imgListed?.objects || [];
    // Two DIFFERENT conditions, previously conflated into one flag:
    //
    //  - The pack has more siblings than imageLimit. No number of retries
    //    changes that, so treating it as "truncated, retry me" livelocked every
    //    pack over the limit: the caller skipped the insert, the next run
    //    measured the same count, forever. It is configuration, so adopt
    //    anyway and report the shortfall.
    //  - The subrequest budget ran out partway. That genuinely is retryable,
    //    and skipping the insert is what lets the next run finish the folder.
    if (imgObjs.length > imageLimit || imgListed?.truncated) {
      imagesOverLimit = imgObjs.length > imageLimit ? imgObjs.length - imageLimit : 1;
    }
    if (imgListed && imgListed.objects) {
      for (const imgObj of imgObjs.slice(0, imageLimit)) {
        if (!headroom(4)) { imagesTruncated = true; break; }
        const imgRel = String(imgObj.key).slice(imgPrefix.length);
        if (!imgRel || imgRel.endsWith("/")) continue;
        try {
          spend(2);
          const imgFile = await r2.get(imgObj.key);
          if (!imgFile || !imgFile.body) continue;
          await r2.put(`${r2Base}/images/${imgRel}`, imgFile.body, {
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
  if (imagesOverLimit > 0) {
    // Never "will be retried": another run would measure the same count. The
    // figure is a lower bound — the listing stops one past the limit, so the
    // real shortfall can be larger and saying so is the point.
    if (errors.length < 50) {
      errors.push(
        `${imgPrefix}: at least ${imagesOverLimit} image(s) past the ${imageLimit}-image adopt limit were not copied into the working copy — the published copy is unaffected. Raise ADOPT_IMAGE_LIMIT or host these images with the pack.`,
      );
    }
  } else if (imagesTruncated && errors.length < 50) {
    errors.push(`${imgPrefix}: image copy ran out of request budget — pack will be retried next run`);
  }

  return { objectId, r2Base, contentType, title, key, body: text, ops: ledger.used - startOps, errors, imagesTruncated, imagesOverLimit };
}
