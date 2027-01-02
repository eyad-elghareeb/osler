/**
 * Content objects, packs, manifests and the R2 keys behind them.
 *
 * The largest and quietest seam in the worker: a wrong cut here does not throw,
 * it publishes the wrong manifest, leaves a version stamp un-bumped, or reports
 * a half-failed asset copy as clean. The asset-copy report is the one piece of
 * state that crosses into the admin routes, and it crosses through an accessor
 * so the two sides cannot end up with a Map each.
 *
 * Everything here sits below the routes: no handler, no request, no session.
 */
import type { Env } from "./env";
import { now } from "./core";
import { json } from "./http";
import { cohortOf, semesterScopedBucket } from "./tenant";
import { FileMeta, mergeFileMetas, metadataForDataFile } from "./backfill-adopt";
import { OpLedger, ledgerFrom, listingPageCap, opReserve } from "./backfill-scope";
import { canonicalCacheKey, coalesceScoped, getCacheFlags, memoScopeId, purgePublishedCache, readWorkerConfig, weakEtagFor } from "./caching";
import { diffPublishedBodies, recordContentEditEvent } from "./content-edit-events";
import { AssetCopyResult, copyPackAssets, withMissingReferences } from "./pack-assets";
import { checkLiveDivergence, liveDivergenceMessage, sha1Hex } from "./publish-guard";
import { queueContentPublished } from "./push";
import { packIdFromContentPath } from "./entitlements";
import { CATEGORY_TYPE_MAP, ROUNDTRIP_ASSET_FILE_BYTES, ROUNDTRIP_MAX_ASSETS, assertImportAssetShape, assertNoSilentMove, folderNodeTitle, guessImageContentType, isArticleMetaFileName, resolvePublishDestination } from "./r2-keys";
import { MAX_REALTIME_POKE_FANOUT } from "./realtime-hub";
import { resyncFromManifest, syncPublishedState } from "./search-index";
import { QID_INDEX_FILE } from "./qid-index";
import { r2Get } from "./shared/r2";
import { base64ToBytes } from "./sync-docs";
import { imageCeilingRefusal } from "./image-probe";
import { DEFAULT_COHORT } from "./tenant";
import { manifestPropagationForKey } from "./upload-multipart";
import { isFolderIconName } from "./folder-icons";
/* R2 key helpers */
export function r2Draft(base: string)     { return `${base}/draft.json`; }
export function r2Pending(base: string)   { return `${base}/pending.json`; }
export function r2Published(base: string) { return `${base}/published.json`; }

/** Asset folders a pack can carry: `images/` for card/question images, `media/`
 *  for audio and video. Mirrors the manifest generator's ASSET_FOLDERS. */
export const PACK_ASSET_FOLDERS = ["images", "media"] as const;


export async function r2Put(env: Env, key: string, text: string, contentType = "application/json"): Promise<void> {
  if (!env.CONTENT) throw new Error("Content storage not configured");
  await env.CONTENT.put(key, text, { httpMetadata: { contentType } });
}

async function r2Delete(env: Env, key: string): Promise<void> {
  if (!env.CONTENT) return;
  await env.CONTENT.delete(key);
}

/** Write bundle assets into a pack's draft base (import route). Mirrors the
 *  MCP writeImportAssets reporting: per-file failures collect inline instead
 *  of failing the entry whose body already landed. Caps at 50 files / 5 MB
 *  each so one bundle cannot exhaust the invocation. */
export async function writeImportAssetsHttp(env: Env, r2Base: string, assets: unknown): Promise<{ uploaded: number; failed: { path: string; error: string }[] }> {
  const list: any[] = Array.isArray(assets) ? assets.slice(0, ROUNDTRIP_MAX_ASSETS) : [];
  const failed: { path: string; error: string }[] = [];
  let uploaded = 0;
  for (const a of list) {
    let rel = "";
    try {
      rel = assertImportAssetShape(a);
      let payload: Uint8Array | string;
      let contentType: string;
      if (typeof a?.dataUri === "string" && a.dataUri) {
        const uri: string = a.dataUri;
        const comma = uri.indexOf(",");
        const meta = uri.startsWith("data:") ? uri.slice(5, comma === -1 ? undefined : comma) : "";
        const bytes = base64ToBytes((comma === -1 ? uri : uri.slice(comma + 1)).replace(/\s+/g, ""));
        if (!bytes.length) throw new Error("Empty asset payload");
        if (bytes.length > ROUNDTRIP_ASSET_FILE_BYTES) throw new Error("Asset larger than 5 MB");
        // The same header-only pixel ceiling the admin editor's upload route
        // applies. This door stored a data URI byte-for-byte, so a bundle
        // could carry an image whose header declares gigapixels into a pack
        // every student's browser then tries to decode. Per-file, so one bad
        // asset fails alone instead of the entry whose body already landed.
        const tooLargeImage = imageCeilingRefusal(bytes);
        if (tooLargeImage) throw new Error(tooLargeImage);
        payload = bytes;
        const mime = meta.split(";")[0];
        contentType = mime && mime !== "application/octet-stream" ? mime : guessImageContentType(rel);
      } else if (typeof a?.text === "string") {
        // Same per-file cap as the dataUri leg: text assets rode the
        // 12 MB request bound alone, so one could store more than
        // twice the asset ceiling the round-trip promises.
        if (new TextEncoder().encode(a.text).length > ROUNDTRIP_ASSET_FILE_BYTES) {
          throw new Error("Asset larger than 5 MB");
        }
        payload = a.text;
        const guessed = guessImageContentType(rel);
        contentType = guessed === "application/octet-stream" ? "text/plain" : guessed;
      } else {
        throw new Error("asset needs dataUri or text");
      }
      if (!env.CONTENT) throw new Error("Content storage not configured");
      await env.CONTENT.put(`${r2Base}/${rel}`, payload, { httpMetadata: { contentType } });
      uploaded += 1;
    } catch (e: any) {
      failed.push({ path: rel || String(a?.path ?? "?"), error: String(e?.message ?? e) });
    }
  }
  if (Array.isArray(assets) && assets.length > ROUNDTRIP_MAX_ASSETS) {
    failed.push({ path: `…${assets.length - ROUNDTRIP_MAX_ASSETS} more`, error: `At most ${ROUNDTRIP_MAX_ASSETS} assets per pack` });
  }
  return { uploaded, failed };
}

/** Delete every key under a managed base (content/<type>/<uuid>/), including
 *  the doc keys (draft/pending/published) and any images/ — so a delete never
 *  leaves orphaned managed objects behind. Returns the number of keys removed. */
export async function deleteManagedBase(env: Env, base: string, log?: OpLedger): Promise<number> {
  if (!env.CONTENT) return 0;
  let deleted = 0;
  let cursor: string | undefined = undefined;
  // Budget-aware: one managed pack is normally a handful of keys, but an
  // unbounded page×delete loop can exceed the invocation cap on a pack that
  // shipped hundreds of images. Stops with the ledger when one is supplied.
  const reserve = log ? opReserve(log.cap) : 0;
  for (let page = 0; page < (log ? listingPageCap(log, reserve) : 10); page++) {
    if (log && log.used >= log.cap - reserve) break;
    if (log) log.used += 1;
    const listed: any = await env.CONTENT.list({ prefix: base + "/", limit: 1000, cursor });
    if (!listed || !listed.objects) break;
    for (const o of listed.objects) {
      await env.CONTENT.delete(o.key);
      if (log) log.used += 1;
      deleted += 1;
      if (log && log.used >= log.cap - reserve) { cursor = undefined; break; }
    }
    if (log && log.used >= log.cap - reserve) break;
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return deleted;
}

/**
 * What the last publish of each object managed to copy into its published
 * folder. The publish already succeeded (the body is live), so the honest
 * signal is this per-object record, which the HTTP response and the audit trail
 * read: a half-copied pack otherwise shows up much later as images randomly
 * 404ing in the student app.
 */
export const lastAssetCopyReports = new Map<string, AssetCopyResult>();

/**
 * Guarded registry insert for the adopt paths.
 *
 * Every caller reads the registry first, filters candidates, then writes —
 * which leaves a window where two runs (an MCP agent and a UI click, or two
 * admins) both decide the same raw pack is unadopted. `r2_key_base` is
 * UNIQUE but is derived from a freshly minted id, so it never catches that:
 * both rows land, the Content Studio shows the pack twice, and whichever
 * publishes last silently overwrites the other's student-facing copy.
 *
 * The guard moves the check into the INSERT so SQLite decides atomically —
 * `SELECT … WHERE NOT EXISTS` is part of the same statement. The extra
 * trailing bind is the key the guard matches. A losing run gets
 * `meta.changes === 0`, which callers count so `backfilled` never claims a
 * pack another run adopted.
 */
export function adoptInsertStmt(env: Env) {
  return env.DB.prepare(
    "INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, published_r2_key, origin_r2_key, created_by, created_at, updated_at, reviewed_by, reviewed_at, cohort_id) " +
    "SELECT ?, ?, ?, ?, 'en', 'published', ?, ?, ?, ?, ?, ?, ?, ? " +
    "WHERE NOT EXISTS (SELECT 1 FROM content_objects WHERE published_r2_key = ? AND cohort_id = ? AND COALESCE(semester_id, '') = '')",
  );
}

/** Rows an adopt batch actually inserted — a guarded insert reports 0 when a
 *  concurrent run won the key. */
export function countInserted(results: any[] | undefined): { inserted: number; skipped: number } {
  let inserted = 0;
  let skipped = 0;
  for (const r of results ?? []) {
    if (typeof r?.meta?.changes === "number") {
      if (r.meta.changes > 0) inserted += r.meta.changes;
      else skipped += 1;
    } else {
      inserted += 1;
    }
  }
  return { inserted, skipped };
}

/** Written inside a destination folder while a copy-prefix run is unfinished.
 *  Any manifest rebuild for that category refuses while it is there, so a
 *  half-copied tree cannot reach students through an unrelated publish. */
export const COPY_MARKER_FILE = ".copy-incomplete";

const CONTENT_TYPE_TO_CATEGORY: Record<string, string> = {
  quiz: "qbank", bank: "qbank", written: "qbank", mixed: "qbank",
  flashcard: "flashcard", osce: "osce",
  library: "library", video: "videos",
};

/** Reverse of CONTENT_TYPE_TO_CATEGORY — for a given R2 content-files/
 *  category folder, which content_types might publish into it.
 *  Used by the unified browser's /by-r2-key lookup. */
export const CATEGORY_TYPE_TO_TYPE: Record<string, string[]> = {
  qbank: ["quiz", "bank", "written", "mixed"],
  flashcard: ["flashcard"],
  osce: ["osce"],
  library: ["library"],
  videos: ["video"],
};

/** Publish-location tables live in r2-keys.ts (resolvePublishDestination). */

export async function hybridPublish(env: Env, obj: any, body: string, targetPath?: string | null, opts?: { allowMove?: boolean; force?: boolean; silent?: boolean }): Promise<{ hybridKeys: string[]; moved: boolean; previousKey: string | null; publishedKey: string; assets: AssetCopyResult }> {
  // The answer-key guard lives at the byte-writing layer, not at each
  // door: the admin HTTP publish/approve routes refused exam packs,
  // but MCP publish/approve/bulk/create-immediately and the scheduled
  // cron reach this function through publishContentObject and wrote
  // `correct` + explanations to content-files/exam/... for every
  // student. An exam body is served only through /v1/exams/* with the
  // key stripped; convert it to quiz/bank first to publish it.
  if (obj.content_type === "exam") {
    throw new Error("Exam packs are never published directly — students get them through the Exams panel with the answer key stripped. Convert the exam to a quiz/bank first.");
  }
  const category = CONTENT_TYPE_TO_CATEGORY[obj.content_type] ?? obj.content_type;
  // One resolver for derivation, guards, and the write itself — the key the
  // guards check is always the key the publish writes (see r2-keys.ts).
  const dest = resolvePublishDestination(obj, category, targetPath);
  let fileSegment = dest.fileSegment;
  const derived = dest.derived;
  let r2Key = dest.r2Key;
  // Collision hardening: derived slug may clash with an existing published pack
  // (same title). Make it unique by appending short id, then persist the
  // resolved target for future publishes so the location is stable.
  if (derived) {
    try {
      const clash = await env.DB.prepare("SELECT id FROM content_objects WHERE published_r2_key = ? AND id != ? AND cohort_id = ? AND COALESCE(semester_id, '') = ?").bind(r2Key, obj.id, cohortOf(env), env.SEMESTER ?? obj.semester_id ?? "").first<any>();
      if (clash) {
        const tail = obj.r2_key_base.split("/").pop() || "x";
        const suffix = tail.slice(0, 8).toLowerCase();
        if (obj.content_type === "library") {
          fileSegment = fileSegment.replace(/\.md$/, `-${suffix}.md`);
        } else {
          const parts = fileSegment.split("/");
          const slugPart = parts[0];
          fileSegment = `${slugPart}-${suffix}/${parts.slice(1).join("/")}`;
        }
        r2Key = `content-files/${category}/${fileSegment}`;
      }
    } catch {}
    const toStore = obj.content_type === "library" ? fileSegment : fileSegment.split("/").slice(0, -1).join("/");
    // Skip the write when the stored target already is this value: a
    // re-publish of a derived pack rewrote the same row (and its index
    // entries) on every publish for no state change.
    if ((obj as any).target_path !== toStore) {
      try {
        await env.DB.prepare("UPDATE content_objects SET target_path = ? WHERE id = ?").bind(toStore, obj.id).run();
        (obj as any).target_path = toStore;
      } catch {}
    }
  }
  if (!env.CONTENT) return { hybridKeys: [], moved: false, previousKey: obj.published_r2_key ?? null, publishedKey: obj.published_r2_key ?? "", assets: { written: [], failed: [], scanned: 0, truncated: false, skipped: [] } };
  // Move guard: publishing follows the target path, so a stale stored target
  // would silently relocate the student-facing file. Refuse unless the move
  // is explicit.
  const { moved, previousKey } = assertNoSilentMove(obj.published_r2_key, r2Key, opts?.allowMove === true);
  // Ownership guard: another live pack already serves from this key. The
  // UNIQUE index below would fail loudly anyway — this names the owner so the
  // caller knows to unpublish it first instead of debugging a constraint.
  try {
    const owner = await env.DB.prepare("SELECT id, title FROM content_objects WHERE published_r2_key = ? AND id != ? AND cohort_id = ? AND COALESCE(semester_id, '') = ?").bind(r2Key, obj.id, cohortOf(env), env.SEMESTER ?? obj.semester_id ?? "").first<any>();
    if (owner) {
      throw new Error(`Refusing to publish: "${r2Key}" already serves students from "${owner.title ?? owner.id}". Unpublish that pack first, then publish this one.`);
    }
  } catch (e: any) {
    if (e?.message?.startsWith("Refusing to publish")) throw e;
  }
  // A silent publish skips the edit-event pipeline entirely — that is the
  // resource saving for minor fixes: no old-body read (unless the divergence
  // guard needs it), no per-question hashes, no manifest lookup, no D1 write.
  // Library packs are Markdown, not question JSON, so nothing to diff there.
  // Exam packs carry the answer key and are never published to the public
  // content routes; a diff payload on the public edit-events endpoint would
  // leak question text, so they are excluded here too.
  // Only QBank questions write the progress records the client checks.
  // Flashcards/OSCE/library/video would produce events no student could match.
  const wantsEditEvents = opts?.silent !== true && category === "qbank" && !!env.CONTENT;
  let priorBody: string | null = null;
  if (wantsEditEvents || (opts?.force !== true && (obj as any).published_body_sha1)) {
    try { priorBody = await r2Get(env, r2Key); } catch { priorBody = null; }
  }
  // Live-divergence guard: a hotfix (or any out-of-band write) that landed
  // after the last publish must not be silently reverted by publishing a
  // stale draft. Rows without a recorded baseline (pre-migration, adopted)
  // only record it here. A byte-identical re-publish always passes — there
  // is nothing to lose, which is also what lets publish-after-sync through.
  if (opts?.force !== true && (obj as any).published_body_sha1) {
    const check = await checkLiveDivergence({ storedSha: (obj as any).published_body_sha1, liveBody: priorBody, newBody: body });
    if (check.diverged) throw new Error(liveDivergenceMessage(r2Key, check));
  }
  const ct = obj.content_type === "library" ? "text/markdown" : "application/json";
  await env.CONTENT.put(r2Key, body, { httpMetadata: { contentType: ct } });

  // Remember the student-facing key so the admin UI and adopt() can match
  // this object to its published file even when a custom targetPath was used
  // (the basename match only covers the default "<objectId>.json" shape).
  // Best-effort: a not-yet-migrated DB (missing the column) must not fail
  // the publish itself.
  try {
    await env.DB.prepare("UPDATE content_objects SET published_r2_key = ?, published_body_sha1 = ?, semester_id = COALESCE(?, semester_id) WHERE id = ?").bind(r2Key, await sha1Hex(body), env.SEMESTER ?? null, obj.id).run();
  } catch (e) {
    console.error("published_r2_key update failed:", e);
    let landed = false;
    try {
      await env.DB.prepare("UPDATE content_objects SET published_r2_key = ? WHERE id = ?").bind(r2Key, obj.id).run();
      landed = true;
    } catch (e2) {
      console.error("published_r2_key update failed twice:", e2);
    }
    if (!landed) {
      // Both writes failed, so the body is live at r2Key and no row claims it.
      // Two things follow from that and both are silent: the ownership guard
      // above only sees published_r2_key, so the next pack whose derived key
      // lands here is told the key is free and overwrites this body; and this
      // object's row still points at the previous key, so the admin panel and
      // the student-side resolver disagree about where the pack lives.
      // Read the row back before believing the error, then fail the publish
      // rather than answer "published" over a half-applied write.
      let recorded: any = null;
      try {
        recorded = await env.DB.prepare("SELECT published_r2_key FROM content_objects WHERE id = ?").bind(obj.id).first<any>();
      } catch (readError) {
        console.error("published_r2_key readback failed:", readError);
      }
      if (recorded?.published_r2_key !== r2Key) {
        throw new Error(
          `Publish half-applied: the body is live at "${r2Key}" but the database did not record it (row still says "${recorded?.published_r2_key ?? previousKey ?? "nothing"}"). ` +
          `The key is now unowned, so another pack may publish over it, and this pack's row points at the old location. Re-publish this pack once the database is writable.`,
        );
      }
    }
  }

  const hybridKeys: string[] = [r2Key];
  // Asset copy report for this publish: what did not reach the published
  // folder. The body is already live by the time this is known, so the honest
  // signal is a per-object record the response and the audit row can read. A
  // half-copied pack otherwise shows up much later as images randomly 404ing
  // in the student app.
  let assetReport: AssetCopyResult = { written: [], failed: [], scanned: 0, truncated: false, skipped: [] };
  // Asset listing + per-asset get/put draw from this one ledger, so a pack
  // with hundreds of images stops with headroom left for the DB writes and
  // manifest rebuild rather than dying on the invocation cap.
  const hybridLog: OpLedger = ledgerFrom(env);

  // ── Copy images (and any other asset files) from the draft's `images/`
  //    and `media/` folders to the published location so they're reachable
  //    from the student-facing article/quiz/video. The student-side resolver
  //    looks images up at `<publishedDir>/images/<name>` (see
  //    src/lib/osler/articles.ts and src/lib/osler/richtext.ts) and R2-hosted
  //    videos at `<publishedDir>/media/<name>` (see src/lib/osler/videos.ts).
  //    Drafts keep their assets at `<r2_key_base>/images/<name>` and
  //    `<r2_key_base>/media/<name>`, so we list those and copy each one to
  //    `content-files/<category>/<publishedDir>images/<name>` (resp. media/).
  //    We don't delete the draft copies — they're needed for re-publishing.
  //    The `media/` pass runs for video packs only — every list() is a billed
  //    subrequest on the free-plan cap, so plain articles/quizzes keep the
  //    original single-prefix behavior.
  //    The listing is the source of truth: whatever sits in the pack's object
  //    store ships, and anything that fails to copy is reported (see
  //    src/pack-assets.ts) instead of dropped behind a successful publish.
  {
    const publishedDir = fileSegment.includes("/")
      ? fileSegment.slice(0, fileSegment.lastIndexOf("/") + 1)
      : "";
    const dstPrefix = `content-files/${category}/${publishedDir}`;
    const assetFolders = obj.content_type === "video" ? ["images", "media"] : ["images"];
    assetReport = await copyPackAssets(env, `${obj.r2_key_base}/`, dstPrefix, assetFolders, hybridLog);
    hybridKeys.push(...assetReport.written);
    if (assetReport.truncated) {
      console.warn("asset copy truncated (invocation budget)", obj.id);
    }
    if (assetReport.failed.length) {
      // Not thrown: the body is published and a retry would rewrite it. The
      // response carries the count and the audit row the keys, so a gap is
      // visible at publish time instead of from a student's 404.
      console.error("asset copy incomplete:", obj.id, assetReport.failed.slice(0, 10));
    }
    // A body that points at an asset the copy never produced is a broken pack
    // even when every listed object copied, so fold those references into the
    // same failure list. Files already at the destination count as produced:
    // the republish path skips them, and counting them here reported a healthy
    // pack as sixteen broken images.
    const failedBefore = assetReport.failed.length;
    assetReport = withMissingReferences(assetReport, body, dstPrefix, assetFolders);
    if (assetReport.failed.length > failedBefore) {
      console.error("published body references assets that are not in the published folder:", obj.id, assetReport.failed.slice(failedBefore, failedBefore + 20));
    }
  }

  try {
    await updateManifestIncremental(env, category, [fileSegment], hybridLog);
  } catch (e) {
    try { await regenerateManifestForCategory(env, category, hybridLog); } catch (e2) { console.error("manifest regen failed:", e2); }
  }
  // Record what changed for students who solved it before this publish.
  // Runs after the manifest write so the leaf uid/title are the ones students
  // actually see, and is best-effort — a diff failure must never fail a publish.
  if (wantsEditEvents && priorBody) {
    try {
      const edits = diffPublishedBodies(priorBody, body);
      if (edits) {
        const fp = fileSegment.includes("/") ? fileSegment.slice(0, fileSegment.lastIndexOf("/")) : "";
        const version = await readContentVersion(env);
        // The client compares version stamps; an empty one would make every
        // edit permanently invisible (Number("") === 0). Skip the event —
        // the publish itself still succeeded.
        if (version) {
          const leaf = await findManifestLeaf(env, category, fp);
          await recordContentEditEvent(env, {
            packUid: leaf?.uid ?? buildUid(CATEGORY_TYPE_MAP[category] ?? obj.content_type, fp ? fp.split("/") : []),
            packTitle: leaf?.title ?? String(obj.title ?? ""),
            packId: packIdFromContentPath(fp ? `${category}/${fp}` : category),
            category,
            contentVersion: version,
            edits,
            changedTotal: edits.length,
          });
        }
      }
    } catch (e) {
      console.error("content edit event hook failed:", e);
    }
  }
  // A republish can rewrite a published body and replace images in place (the
  // copy compares etags, so a changed figure is copied again). Both must leave
  // the edge cache; `written` is exactly the assets this run rewrote.
  await purgeAssetEdges(env, [r2Key, ...assetReport.written]);
  lastAssetCopyReports.set(obj.id, assetReport);
  return { hybridKeys, moved, previousKey, publishedKey: r2Key, assets: assetReport };
}

/**
 * Claim a pack for publishing BEFORE any student byte is written.
 *
 * The guarded deciding UPDATE used to run after hybridPublish, so it
 * decided the row, not the bytes: a reject landing during the
 * snapshot read won the row and answered 409 while the refused pack
 * was already live in content-files/ and the manifest. Claiming
 * first — guarded on the status and updated_at the caller read, plus
 * the schedule stamp for the sweep — makes a transition that landed
 * first refuse before anything is written, and makes the review
 * doors lose honestly against the claim (reject/submit are guarded
 * on pending / not-published). Returns the claim stamp
 * (reviewed_at), or null when the row moved since the read.
 */
export async function claimPublish(
  env: Env,
  obj: any,
  reviewerId: string,
  opts: { scheduledPublishAt?: number } = {},
): Promise<number | null> {
  const stamp = now();
  const statusClause = obj.status == null ? "status IS NULL" : "status = ?";
  const binds: unknown[] = [reviewerId, stamp, stamp, obj.id];
  if (obj.status != null) binds.push(obj.status);
  binds.push(obj.updated_at);
  let sql = `UPDATE content_objects SET status = 'published', reviewed_by = ?, reviewed_at = ?, rejection_reason = NULL, updated_at = ? WHERE id = ? AND ${statusClause} AND updated_at = ?`;
  if (opts.scheduledPublishAt !== undefined) {
    sql += " AND scheduled_publish_at = ?";
    binds.push(opts.scheduledPublishAt);
  }
  const claimed = await env.DB.prepare(sql).bind(...binds).run();
  return (claimed.meta?.changes ?? 0) === 0 ? null : stamp;
}

/** Undo a publish claim after a refused/failed hybrid publish, so the
 *  pack returns to the status (and review fields) it was claimed
 *  from instead of sitting 'published' with no student file. Guarded
 *  on the claim stamp: a transition that landed during the copy
 *  (unpublish, delete) is newer and stands. */
export async function revertPublishClaim(env: Env, obj: any, stamp: number): Promise<void> {
  try {
    await env.DB.prepare(
      "UPDATE content_objects SET status = ?, reviewed_by = ?, reviewed_at = ?, rejection_reason = ?, updated_at = ? WHERE id = ? AND status = 'published' AND reviewed_at = ?",
    ).bind(obj.status ?? null, obj.reviewed_by ?? null, obj.reviewed_at ?? null, obj.rejection_reason ?? null, now(), obj.id, stamp).run();
  } catch (e) {
    console.error("publish claim revert failed:", e);
  }
}

/**
 * Verify the claim still owns the row after the copy. An unpublish or
 * delete landing during hybridPublish claimed the row first and
 * deleted the old key; the copy then wrote the file again under a
 * non-published row. Roll those bytes back — written keys deleted,
 * manifest refreshed, published key cleared — unless a newer publish
 * owns the key now, in which case its file must not be touched.
 * Returns the finish stamp, or null when the claim was lost.
 */
export async function finishPublishClaim(
  env: Env,
  objectId: string,
  stamp: number,
  hybridKeys: string[],
  publishedKey: string,
): Promise<number | null> {
  const finishStamp = now();
  const owned = await env.DB.prepare(
    "UPDATE content_objects SET updated_at = ? WHERE id = ? AND status = 'published' AND reviewed_at = ?",
  ).bind(finishStamp, objectId, stamp).run();
  if ((owned.meta?.changes ?? 0) > 0) return finishStamp;
  const current = await env.DB.prepare("SELECT status FROM content_objects WHERE id = ?")
    .bind(objectId).first<any>().catch(() => null);
  if (current?.status === "published") return null;
  if (env.CONTENT) {
    for (const key of hybridKeys) {
      try { await env.CONTENT.delete(key); } catch (e) { console.error("publish rollback delete failed:", e); }
    }
  }
  if (publishedKey) {
    try {
      await env.DB.prepare("UPDATE content_objects SET published_r2_key = NULL, published_body_sha1 = NULL WHERE id = ? AND status != 'published' AND published_r2_key = ?")
        .bind(objectId, publishedKey).run();
    } catch {
      try {
        await env.DB.prepare("UPDATE content_objects SET published_r2_key = NULL WHERE id = ? AND status != 'published' AND published_r2_key = ?")
          .bind(objectId, publishedKey).run();
      } catch {}
    }
    if (publishedKey.startsWith("content-files/")) {
      const rel = publishedKey.slice("content-files/".length);
      const cat = rel.split("/")[0];
      if (cat && Object.hasOwn(CATEGORY_TYPE_MAP, cat)) {
        try { await updateManifestIncremental(env, cat, [rel]); } catch { try { await regenerateManifestForCategory(env, cat); } catch {} }
      }
    }
  }
  return null;
}

/** Helper for publishing a content object from MCP or API. */
export async function publishContentObject(env: Env, objectId: string, reviewerId: string, targetPath?: string | null, opts?: { allowMove?: boolean; force?: boolean; silent?: boolean; requireStatus?: string; scheduledPublishAt?: number }): Promise<{ ok: boolean; hybridKeys: string[]; moved: boolean; previousKey: string | null; publishedKey: string; assetsCopied: number; assetsFailed: number; assetsTruncated: boolean; assetsSkipped: number; assetsFailedKeys: string[] }> {
  if (!env.CONTENT) throw new Error("Content storage not configured");
  const obj = await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(objectId).first<any>();
  // Scheduled sweep only: the row was captured at the top of the sweep,
  // before the elapsed-window batch and every earlier publish in this
  // batch. A pack submitted, decided, published, rescheduled or
  // window-closed since then carries a newer instruction than the
  // stamp the sweep claimed — publishing anyway put unreviewed or
  // refused bytes in front of students. ok:false is the sweep's
  // "nothing to do" (the unpublish sweep's contract); nothing is
  // written. A pack deleted since selection is the same nothing.
  if (opts?.scheduledPublishAt !== undefined) {
    const stillDue = obj
      && obj.status === "draft"
      && obj.scheduled_publish_at === opts.scheduledPublishAt
      && !(obj.scheduled_unpublish_at != null && obj.scheduled_unpublish_at <= now());
    if (!stillDue) {
      return { ok: false, hybridKeys: [], moved: false, previousKey: obj?.published_r2_key ?? null, publishedKey: "", assetsCopied: 0, assetsFailed: 0, assetsTruncated: false, assetsSkipped: 0, assetsFailedKeys: [] };
    }
  }
  if (!obj) throw new Error("Content object not found");
  // Refuse before the draft read and the claim flip, so a scheduled or
  // MCP publish of an exam pack leaves the row exactly as it was (the
  // hybridPublish guard below is the backstop for direct callers).
  if (obj.content_type === "exam") {
    throw new Error("Exam packs are never published directly — students get them through the Exams panel with the answer key stripped. Convert the exam to a quiz/bank first.");
  }
  // Review approval names the status it decided on; a pack decided (or
  // unpublished) since the reviewer loaded it must not publish anyway.
  if (opts?.requireStatus && obj.status !== opts.requireStatus) {
    throw new Error(`Object status is '${obj.status}', expected '${opts.requireStatus}'`);
  }
  const draft = (await r2Get(env, r2Draft(obj.r2_key_base))) ?? (await r2Get(env, r2Pending(obj.r2_key_base)));
  if (!draft) throw new Error("Draft content is empty");
  if (targetPath && obj.target_path !== targetPath) {
    try {
      await env.DB.prepare("UPDATE content_objects SET target_path = ? WHERE id = ?").bind(targetPath, objectId).run();
      obj.target_path = targetPath;
    } catch {}
  }
  // Claim the row before writing student bytes (see claimPublish):
  // a decision landing during the draft read refuses here, with
  // nothing written, instead of losing the row after the file and
  // manifest already went live.
  const claimStamp = await claimPublish(env, obj, reviewerId, { scheduledPublishAt: opts?.scheduledPublishAt });
  if (claimStamp === null) {
    throw new Error("This pack was already decided while it was publishing — check its current status before retrying");
  }
  let pub;
  try {
    pub = await hybridPublish(env, obj, draft, targetPath, opts);
  } catch (e) {
    await revertPublishClaim(env, obj, claimStamp);
    throw e;
  }
  const hybridKeys = pub.hybridKeys;
  if ((await finishPublishClaim(env, objectId, claimStamp, hybridKeys, pub.publishedKey)) === null) {
    throw new Error("This pack was already decided while it was publishing — check its current status before retrying");
  }
  // The published slot mirrors the draft only once the student file actually
  // landed — writing it before hybridPublish meant a refused publish (move
  // guard, live-divergence guard) left the slot ahead of the file, and the
  // next editor load showed bytes students never saw.
  await r2Put(env, r2Published(obj.r2_key_base), draft);
  // Queue the "new content" push event (deduplicated per object per
  // day, fanned out by the hourly cron once enabled). Best-effort.
  // The event carries the pack's own (cohort, semester) slice: a
  // semester pack announces to that semester only, a batch-wide pack
  // (semester NULL) to the whole batch. The row is the authority —
  // env.SEMESTER is only the workspace the publisher was standing in.
  if (obj.status !== "published" && !opts?.silent) await queueContentPublished(env, { objectId, title: String(obj.title || "New content"), packId: packIdFromContentPath(pub.publishedKey.replace(/^content-files\//, "")), cohortId: typeof obj.cohort_id === "string" && obj.cohort_id ? obj.cohort_id : cohortOf(env), semesterId: obj.semester_id ?? null });
  return { ok: true, hybridKeys, moved: pub.moved, previousKey: pub.previousKey, publishedKey: pub.publishedKey, assetsCopied: pub.assets.written.length, assetsFailed: pub.assets.failed.length, assetsTruncated: pub.assets.truncated, assetsSkipped: pub.assets.skipped.length, assetsFailedKeys: pub.assets.failed.map((f) => f.key) };
}

/** Helper for unpublishing a content object from MCP or API. */
export async function unpublishContentObject(
  env: Env,
  objectId: string,
  actorId: string,
  opts: { scheduledUnpublishAt?: number } = {},
): Promise<{ ok: boolean }> {
  const obj = await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(objectId).first<any>();
  if (!obj) throw new Error("Content object not found");
  // Scheduled sweep only: the row was captured at the top of the sweep,
  // before the publish batch ran. An admin who rescheduled (or cleared)
  // the unpublish in between gave a newer instruction — the stamp on
  // the row just re-read is the check, no extra statement. Manual
  // unpublish passes no stamp and ignores the schedule, as before.
  if (opts.scheduledUnpublishAt !== undefined && obj.scheduled_unpublish_at !== opts.scheduledUnpublishAt) {
    return { ok: false };
  }
  // Only a published pack can be unpublished. The sweep selects
  // published rows, but a pack manually unpublished and resubmitted
  // during the publish batch is pending by the time this runs — the
  // stamp check above cannot see that, and flipping it to draft would
  // cancel the review. ok:false is the sweep's "nothing to do"; the
  // MCP door checks the status itself and throws.
  if (obj.status !== "published") return { ok: false };
  const staleKey = obj.published_r2_key;
  // Claim the row first, guarded on published, so a transition landing
  // since the re-read wins and nothing is deleted under it.
  // published_body_sha1 may not exist on a not-yet-migrated DB — fall
  // back to the pre-migration column set rather than failing the
  // unpublish.
  let claimed;
  try {
    claimed = await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, published_body_sha1 = NULL, updated_at = ? WHERE id = ? AND status = 'published'").bind(now(), objectId).run();
  } catch {
    claimed = await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = ? WHERE id = ? AND status = 'published'").bind(now(), objectId).run();
  }
  if ((claimed.meta?.changes ?? 0) === 0) return { ok: false };
  if (staleKey && env.CONTENT) {
    try { await env.CONTENT.delete(staleKey); } catch (e) { console.error("unpublish r2 cleanup failed:", e); }
  }
  if (staleKey && staleKey.startsWith("content-files/")) {
    // Withdrawal must evict the edge copy too, before the manifest update
    // bumps the version stamp: deleting the R2 object alone left the
    // cached body answering authorized reads for its full TTL (a day for
    // assets, a year for the version-stamped JSON entry).
    await purgeAssetEdges(env, [staleKey]);
    const rel = staleKey.slice("content-files/".length);
    const cat = rel.split("/")[0];
    if (cat && Object.hasOwn(CATEGORY_TYPE_MAP, cat)) {
      try { await updateManifestIncremental(env, cat, [rel]); } catch (e) { console.error("manifest regen failed:", e); }
    }
  }
  return { ok: true };
}

/** The row a delete caller authorized against, plus the limits of that
 *  authorization. `snapshot` is the row as the caller read it; without
 *  one the helper reads it here. `ownerId` / `unpublishedOnly` /
 *  `cohortId` restate a non-publisher's limits so a snapshot that
 *  already breaks them refuses instead of deleting. */
export interface ContentDeleteClaim {
  snapshot?: any;
  ownerId?: string;
  unpublishedOnly?: boolean;
  cohortId?: string;
}

/** Helper for deleting a content object from MCP or API.
 *
 *  The row is claimed before any byte is deleted, guarded on the
 *  snapshot the caller authorized against (status / owner / cohort /
 *  managed base / published key, IS-compared so a NULL key compares).
 *  Deleting bytes first and the row unguarded let an author racing a
 *  publish delete the now-published pack, and a publisher racing a
 *  republish orphan the new student file with no row and no manifest
 *  prune. A row that moved answers ok:false and deletes nothing; a
 *  row already gone answers gone:true. Only the fields the
 *  authorization and the byte cleanup depend on are guarded, so a
 *  racing rename still lands beside the delete. */
export async function deleteContentObject(
  env: Env,
  objectId: string,
  actorId: string,
  claim?: ContentDeleteClaim,
): Promise<{ ok: boolean; gone?: boolean }> {
  void actorId;
  const obj = claim?.snapshot
    ?? await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(objectId).first<any>();
  if (!obj) return { ok: false, gone: true };
  const rowCohort = typeof obj.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : DEFAULT_COHORT;
  if (
    (claim?.ownerId !== undefined && obj.created_by !== claim.ownerId)
    || (claim?.unpublishedOnly && obj.status === "published")
    || (claim?.cohortId !== undefined && rowCohort !== claim.cohortId)
  ) {
    return { ok: false };
  }
  const claimed = await env.DB.prepare(
    `DELETE FROM content_objects
      WHERE id = ? AND status IS ? AND created_by IS ? AND cohort_id IS ?
        AND r2_key_base IS ? AND published_r2_key IS ?`,
  ).bind(
    objectId,
    obj.status ?? null,
    obj.created_by ?? null,
    obj.cohort_id ?? null,
    obj.r2_key_base ?? null,
    obj.published_r2_key ?? null,
  ).run();
  if (Number((claimed as any)?.meta?.changes ?? 0) === 0) {
    const current = await env.DB.prepare("SELECT id FROM content_objects WHERE id = ?")
      .bind(objectId).first().catch(() => null);
    return current ? { ok: false } : { ok: false, gone: true };
  }
  const pubKey = obj.published_r2_key;
  // The row is already claimed, so a managed-base failure must not
  // strand the student file and manifest prune behind it.
  if (obj.r2_key_base) {
    try { await deleteManagedBase(env, obj.r2_key_base); } catch (e) { console.error("delete managed base failed:", e); }
  }
  if (pubKey && env.CONTENT) {
    try { await env.CONTENT.delete(pubKey); } catch (e) { console.error("delete r2 cleanup failed:", e); }
  }
  if (pubKey && pubKey.startsWith("content-files/")) {
    // Same withdrawal eviction as unpublish, before the manifest prune
    // bumps the stamp (see unpublishContentObject).
    await purgeAssetEdges(env, [pubKey]);
    const rel = pubKey.slice("content-files/".length);
    const cat = rel.split("/")[0];
    if (cat && Object.hasOwn(CATEGORY_TYPE_MAP, cat)) {
      // The HTTP door's fallback, kept when the doors unified here: a
      // failed incremental prune regenerates rather than leaving the
      // manifest pointing at the deleted student file.
      try { await updateManifestIncremental(env, cat, [rel]); } catch (e) {
        try { await regenerateManifestForCategory(env, cat); } catch { console.error("manifest regen failed:", e); }
      }
    }
  }
  return { ok: true };
}


const ASSET_FOLDERS = new Set(["images", "assets", "media"]);
// CATEGORY_TYPE_MAP now lives in r2-keys.ts (the single category table).
const FILE_TYPE_KEYS: Record<string, string> = { questions: "quiz", passages: "bank", prompts: "written", cards: "flashcard", videos: "video", stations: "osce" };

function inferTypeFromFileName(files: string[]): string | null {
  for (const f of files) {
    const base = f.replace(/\.[^.]+$/, "");
    if (FILE_TYPE_KEYS[base]) return FILE_TYPE_KEYS[base];
  }
  return null;
}

async function inferTypeFromContent(env: Env, category: string, folderPath: string, files: string[]): Promise<string | null> {
  for (const f of files.filter((n) => n.endsWith(".json"))) {
    try {
      const obj = await env.CONTENT!.get(`content-files/${category}/${folderPath ? `${folderPath}/` : ""}${f}`);
      if (!obj) continue;
      const data = JSON.parse(await obj.text()) as Record<string, any>;
      const hasMcq = (Array.isArray(data.questions) && data.questions.length > 0) ||
        (Array.isArray(data.passages) && data.passages.length > 0) ||
        (Array.isArray(data.emqs) && data.emqs.length > 0);
      const hasWritten = Array.isArray(data.prompts) && data.prompts.length > 0;
      if (hasMcq && hasWritten) return "mixed";
      if (Array.isArray(data.questions) && data.questions.length) return "quiz";
      if (Array.isArray(data.passages) && data.passages.length) return "bank";
      if (Array.isArray(data.emqs) && data.emqs.length) return "quiz";
      if (Array.isArray(data.prompts) && data.prompts.length) return "written";
      if (Array.isArray(data.cards) && data.cards.length) return "flashcard";
      if (Array.isArray(data.stations) && data.stations.length) return "osce";
      if (Array.isArray(data.videos) && data.videos.length) return "video";
    } catch {}
  }
  return null;
}

function sanitizeSeg(s: string): string { return s.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase() || s; }
function buildUid(type: string, segments: string[]): string { return [type, ...segments.map(sanitizeSeg)].filter(Boolean).join("-"); }

/**
 * Resolve the exact manifest leaf a published file belongs to. Reading the
 * manifest (rather than re-deriving the uid) guarantees the edit event uses
 * the same uid the student's progress record was keyed by — qbank node types
 * are inferred from content, so deriving it locally could pick a different
 * prefix. One extra R2 read per non-silent publish.
 */
async function findManifestLeaf(env: Env, category: string, fp: string): Promise<{ uid: string; title: string } | null> {
  if (!env.CONTENT) return null;
  try {
    const obj = await env.CONTENT.get(`content-manifests/${category}/manifest.json`);
    if (!obj) return null;
    const doc = JSON.parse(await obj.text()) as { items?: any[] };
    const target = fp.replace(/\/+$/, "");
    let found: { uid: string; title: string } | null = null;
    const walk = (nodes: any[]) => {
      for (const node of nodes ?? []) {
        const path = typeof node?.path === "string" ? node.path.replace(/\/+$/, "") : "";
        if (path === target && node.uid && Array.isArray(node.items) && node.items.length === 0) {
          found = { uid: String(node.uid), title: String(node.title ?? "") };
          return;
        }
        if (Array.isArray(node?.items)) {
          walk(node.items);
          if (found) return;
        }
      }
    };
    walk(Array.isArray(doc?.items) ? doc.items : []);
    return found;
  } catch {
    return null;
  }
}

/* ── Content versioning ──
 * Every manifest write bumps a tiny version document. Students poll
 * GET /v1/content-version (served no-store, ~40 bytes) and cache-bust their
 * manifest requests with ?v=<version>, so a publish is picked up on the next
 * hub load instead of whenever the old max-age expires. Monotonic per-isolate
 * epoch ms — two writes in the same millisecond collapse to one version,
 * which is harmless because they'd ship near-identical manifests. */
const CONTENT_VERSION_KEY = "content-manifests/version.json";
/** Must match the second expression in wrangler.toml [triggers].crons. */
export const DAILY_ROLLUP_CRON = "17 3 * * *";
/** The admin-published broadcast file. Kept in sync with ANNOUNCEMENTS_R2_KEY in
 *  src/lib/osler/notifications.ts — it is the storage key, not a URL. */
export const ANNOUNCEMENTS_R2_KEY = "content-files/notifications/announcements.json";

/**
 * The audience one announcement entry names.
 *
 * Absent, null and blank are the broadcast spelling (the panel omits
 * the field; older files carry a blank). A present value of any
 * other shape — the array a JSON-importing client sends, a number,
 * an object — is a targeted announcement whose audience cannot be
 * read, and it must never fall through to broadcast: that served a
 * message meant for one student to every reader, and queued its
 * push the same way. An over-long name refuses too, rather than
 * clipping onto the account whose username is its prefix.
 * One parser for the file filter below and the push route
 * (admin.ts), so the two doors cannot disagree about the audience.
 */
export function parseAnnouncementTarget(
  raw: unknown,
): { ok: true; target: string | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, target: null };
  if (typeof raw !== "string") return { ok: false };
  const target = raw.trim();
  if (!target) return { ok: true, target: null };
  if (target.length > 80) return { ok: false };
  return { ok: true, target };
}

/**
 * The announcements file as one reader may see it.
 *
 * The file mixes broadcasts with single-user entries (`targetUsername`, the
 * admin panel's "just for you" announcement), and every student/guest polls
 * the same URL. Filtering on the device only decided what ALERTED — the raw
 * file, targeted bodies included, was readable by anyone holding a guest
 * credential. So the worker answers per reader: broadcasts for everyone, a
 * targeted entry only for the named account (case-insensitive, as the
 * client matched), nothing targeted for a guest. A file that does not parse
 * answers empty rather than raw: serving bytes we could not inspect is how
 * the targeted entries leaked in the first place, and the client already
 * reads a malformed file as no announcements.
 */
export function announcementsForReader(fileText: string, username: string | null): string {
  let doc: unknown;
  try {
    doc = JSON.parse(fileText);
  } catch {
    return JSON.stringify({ announcements: [] });
  }
  const entries = (doc as { announcements?: unknown })?.announcements;
  if (!Array.isArray(entries)) return JSON.stringify({ announcements: [] });
  const me = username?.trim().toLowerCase() ?? "";
  const visible = entries.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const audience = parseAnnouncementTarget(
      (entry as { targetUsername?: unknown }).targetUsername,
    );
    // An unreadable audience is dropped for every reader, the named
    // one included: guessing who it meant is how it leaked.
    if (!audience.ok) return false;
    if (!audience.target) return true;
    return me !== "" && audience.target.toLowerCase() === me;
  });
  return JSON.stringify({ announcements: visible });
}

/** How long the raw announcements object is memoised per isolate. The client
 *  polls at most once a minute, so 60s turns a cohort's polls into at most
 *  one R2 read per isolate per minute; an admin edit surfaces within the
 *  same window the old edge TTL already allowed. */
export const ANNOUNCEMENTS_MEMO_TTL_MS = 60_000;
const announcementsMemo = new Map<string, { text: string | null; expires: number }>();

/** The raw announcements file text, memoised + coalesced per scope.
 *
 *  The memo holds the RAW object, never a reader's filtered answer: the
 *  per-reader filter runs on every request, so a targeted entry cannot leak
 *  through the memo, and two readers in one isolate share the one R2 read.
 *  Keyed by cohort/semester scope (the file lives under that prefix); a
 *  missing file is memoised too, so an instance that never configured
 *  announcements stops billing an R2 read per poll. A failed read rejects
 *  and is not memoised — the next poll retries. */
export async function readAnnouncementsRaw(
  env: { CONTENT?: R2Bucket; COHORT?: string; SEMESTER?: string | null },
): Promise<{ text: string; memoHit: boolean } | null> {
  const scope = memoScopeId(env);
  const hit = announcementsMemo.get(scope);
  if (hit && Date.now() < hit.expires) {
    return hit.text === null ? null : { text: hit.text, memoHit: true };
  }
  const text = await coalesceScoped(env, "announcements-raw", async (): Promise<string | null> => {
    const filled = announcementsMemo.get(scope);
    if (filled && Date.now() < filled.expires) return filled.text;
    const obj = await env.CONTENT?.get(ANNOUNCEMENTS_R2_KEY);
    const raw = obj ? await obj.text() : null;
    if (announcementsMemo.size > 64) announcementsMemo.clear();
    announcementsMemo.set(scope, { text: raw, expires: Date.now() + ANNOUNCEMENTS_MEMO_TTL_MS });
    return raw;
  });
  return text === null ? null : { text, memoHit: false };
}

/** The validator for one reader's announcements answer.
 *
 *  Reader-scoped on purpose: the body is filtered per reader, so a shared
 *  ETag would let one reader's If-None-Match 304 against another reader's
 *  copy on a shared device (the client stores the tag and replays it). The
 *  username is folded into the hash, so two readers get different tags even
 *  when their visible bodies happen to be identical, and a tag only ever
 *  matches the reader it was issued to. Guests share the broadcast tag —
 *  their body is the same for every guest. */
export function announcementsEtag(body: string, username: string | null): string {
  const reader = username?.trim().toLowerCase() ?? "";
  return weakEtagFor(body, reader ? `reader:${reader}` : "reader:guest");
}
/** How long the edge may serve a content-version stamp without re-reading R2.
 *  Deliberately short: the poll cadence is 180s at best (see
 *  content-version.ts), and a publish evicts the entry outright, so this only
 *  has to outlast a burst of polls, never a real staleness window. */
export const CONTENT_VERSION_EDGE_TTL_MS = 30_000;
/** Edge TTL for unversioned pack JSON/md (no `?v=`). Fresh boots fetch these
 *  before the version poll resolves, so an exam-start herd is N students of
 *  uncached R2 reads. 60s of staleness is invisible (versioned clients are
 *  unaffected) and turns the herd into one R2 read per URL per PoP per minute. */
export const UNVERSIONED_JSON_EDGE_TTL_MS = 60_000;
/** Edge TTL for unversioned manifests (same boot-window story, shorter: a
 *  publish must surface quickly on the next hub load). */
export const MANIFEST_UNVERSIONED_EDGE_TTL_MS = 30_000;
/** Negative-cache TTL for content/manifest 404s. Cache-busting junk paths
 *  currently bill one R2 read per request; a short edge-held 404 caps that
 *  to one read per URL per PoP per window while staying invisible after a
 *  real publish lands (worst case 30s of stale 404 on a brand-new file). */
export const CONTENT_NOT_FOUND_EDGE_TTL_S = 30;
/** Upper bound on a 206 slice the range path will hold in the edge cache.
 *  Players fetch video in small chunks (typically 1–8 MB per MSE append), so
 *  32 MB covers every legitimate seek-slice while an open-ended `bytes=0-`
 *  against a multi-GB lecture — which parseHttpRange legitimately resolves to
 *  the whole object — can never become one cache entry. Oversized slices are
 *  still SERVED (from R2); they just aren't stored. */
export const RANGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/** Per-scope memo, one entry per cohort/semester (or per bucket when
 *  unscoped): the stamp lives under the scope's own prefix, so one slot per
 *  isolate would hand 2027 the version 2026 just published — and two scopes
 *  alternating polls evicted each other from that single slot on every
 *  poll, billing an R2 get each time. Coalesced per scope too, so a burst
 *  of polls on a cold isolate shares the one get. The generation is bumped
 *  on publish so a read that started before the bump can neither be joined
 *  by post-publish pollers nor overwrite the fresh stamp it raced. */
const memoryCachedContentVersion = new Map<string, { version: string | null; cachedAt: number }>();
let contentVersionGeneration = 0;
const CONTENT_VERSION_MEMO_TTL_MS = 10_000;

export async function readContentVersion(env: Env): Promise<string | null> {
  if (!env.CONTENT) return null;
  const scope = memoScopeId(env);
  const hit = memoryCachedContentVersion.get(scope);
  if (hit && Date.now() - hit.cachedAt < CONTENT_VERSION_MEMO_TTL_MS) return hit.version;
  const generation = contentVersionGeneration;
  return coalesceScoped(env, `content-version|g${generation}`, async (): Promise<string | null> => {
    const filled = memoryCachedContentVersion.get(scope);
    if (filled && Date.now() - filled.cachedAt < CONTENT_VERSION_MEMO_TTL_MS) return filled.version;
    try {
      const obj = await env.CONTENT!.get(CONTENT_VERSION_KEY);
      let ver: string | null = null;
      if (obj) {
        const parsed = JSON.parse(await obj.text()) as { version?: unknown };
        ver = typeof parsed.version === "string" ? parsed.version : null;
      }
      if (generation === contentVersionGeneration) {
        if (memoryCachedContentVersion.size > 64) memoryCachedContentVersion.clear();
        memoryCachedContentVersion.set(scope, { version: ver, cachedAt: Date.now() });
      }
      return ver;
    } catch {
      // A failed read is not memoised — the next poll retries, as before.
      return null;
    }
  });
}

/** Writes a fresh version stamp and returns it; best-effort, never throws.
 *
 *  Edge keys use a fixed canonical origin (see caching.ts), so the version
 *  stamp and category manifests are evicted here instead of waiting out their
 *  short TTLs. Connected devices also get a realtime poke. TTLs remain as the
 *  safety net when either mechanism is unavailable. */
async function bumpContentVersion(env: Env): Promise<string> {
  const version = `${Date.now()}`;
  contentVersionGeneration += 1;
  memoryCachedContentVersion.set(memoScopeId(env), { version, cachedAt: Date.now() });
  if (!env.CONTENT) return version;
  try {
    await env.CONTENT.put(CONTENT_VERSION_KEY, JSON.stringify({ version, updatedAt: Date.now() }), {
      httpMetadata: { contentType: "application/json", cacheControl: "no-store" },
    });
  } catch (e) {
    console.error("content version bump failed:", e);
  }
  return version;
}

/**
 * Propagate a newly written version stamp: evict canonical edge entries and
 * poke connected devices. MUST be called after the new manifest object is in
 * R2 — otherwise poked clients request ?v=<new> while it is still missing and
 * negative-cache the 404 under an immutable key for 30s.
 */
async function propagateContentVersion(env: Env, version: string, opts?: { poke?: boolean }): Promise<void> {
  try {
    const flags = await getCacheFlags(env);
    if (flags.purgeOnPublish) await purgePublishedCache(Object.keys(CATEGORY_TYPE_MAP), env.COHORT, env.COHORT_DEFAULT, env.SEMESTER);
    if (flags.realtimePoke && opts?.poke !== false) await pokeContentVersion(env, version);
  } catch (e) {
    console.warn("content version propagation failed:", e);
  }
}

/** Tell connected devices a new content version is live. Best-effort: guests
 *  have no socket and fall back to the normal 180s version poll. */
async function pokeContentVersion(env: Env, version: string): Promise<void> {
  if (!env.USER_SYNC_HUB || !env.DB) return;
  try {
    // Membership, not home batch: a student active in a group cohort
    // whose account lives in batch 61 must still hear that the group's
    // content moved. The legacy home-cohort clause stays only for
    // accounts with no membership row in that cohort — a left row is a
    // removal, and poking them would announce another batch's content.
    const active = await env.DB.prepare(
      `SELECT DISTINCT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.revoked_at IS NULL AND s.expires_at > ?
          AND ((u.cohort_id = ? AND NOT EXISTS (
            SELECT 1 FROM user_cohorts uc WHERE uc.user_id = u.id AND uc.cohort_id = ?))
            OR EXISTS (
            SELECT 1 FROM user_cohorts uc WHERE uc.user_id = u.id AND uc.cohort_id = ? AND uc.left_at IS NULL))
        LIMIT ?`,
    ).bind(Date.now(), cohortOf(env), cohortOf(env), cohortOf(env), MAX_REALTIME_POKE_FANOUT).all<{ user_id: string }>()
      .catch(() => env.DB.prepare(
        "SELECT DISTINCT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.revoked_at IS NULL AND s.expires_at > ? AND u.cohort_id = ? LIMIT ?",
      ).bind(Date.now(), cohortOf(env), MAX_REALTIME_POKE_FANOUT).all<{ user_id: string }>());
    const ids = (active.results ?? []).map((row) => row.user_id).filter(Boolean);
    // Bound each stub RPC: allSettled waits for the slowest, so without a
    // timeout one hung Durable Object would stall an admin publish response.
    const timeout = (p: Promise<unknown>) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error("poke timeout")), 1500))]);
    await Promise.allSettled(ids.map((id) => timeout(env.USER_SYNC_HUB!.getByName(id).notifyContent(version))));
  } catch (e) {
    // A poke is a latency optimisation, not a correctness requirement.
    console.warn("content version poke failed:", e);
  }
}

export function staleManifestFolders(manifest: any): string[] {
  const stale: string[] = [];
  const visit = (nodes: any[]) => {
    for (const node of nodes) {
      if (node?.countsStale) stale.push(typeof node.path === "string" ? node.path.replace(/\/$/, "") : "");
      if (Array.isArray(node?.items)) visit(node.items);
    }
  };
  if (Array.isArray(manifest?.items)) visit(manifest.items);
  return stale;
}

/** One canonical key shape for every builder and the admin writer: the
 *  category root is `<category>`, not `<category>/`. */
function contentOrderKey(category: string, fp: string): string {
  return fp ? `${category}/${fp}` : category;
}

/**
 * How content nodes are presented beyond their files: sibling order and
 * folder icon, both keyed by `<category>/<relative path>`. One config read
 * serves both — the studio writes them in the same action and the manifest
 * pass consumes them together.
 */
export interface ContentPresentation {
  order: Record<string, number>;
  icons: Record<string, string>;
}

/**
 * Manual display order and folder icons for content folders/packs, stored in
 * the shared admin config so the Content Studio's reorder and icon controls
 * survive a manifest rebuild. Returns null only when the READ itself failed —
 * distinct from "nothing configured" (empty maps). An incremental writer must
 * preserve existing node.order/node.icon fields in the former case, or one
 * transient R2 error would silently wipe every admin's presentation choices.
 */
async function readContentPresentation(env: Env): Promise<ContentPresentation | null> {
  try {
    if (!env.CONTENT) return { order: {}, icons: {} };
    // Fresh from R2, never the memo/KV snapshot: the writers persist what
    // this returns into the manifest, and a config write only invalidates
    // the isolate that served it — a rebuild on another isolate must not
    // stamp a just-cleared icon (or order) back in. See readWorkerConfig.
    const cfg = await readWorkerConfig<{ contentOrder?: unknown; folderIcons?: unknown }>(env, { useKv: false, fresh: true });
    if (!cfg) return { order: {}, icons: {} };
    const order = cfg?.contentOrder;
    const icons = cfg?.folderIcons;
    return {
      order: order && typeof order === "object" && !Array.isArray(order)
        ? Object.fromEntries(
          Object.entries(order).filter(([, rank]) => typeof rank === "number" && Number.isFinite(rank)),
        ) as Record<string, number>
        : {},
      // Only curated ids survive the read: a hand-edited config cannot push an
      // arbitrary string onto a student's manifest node.
      icons: icons && typeof icons === "object" && !Array.isArray(icons)
        ? Object.fromEntries(
          Object.entries(icons).filter(([key, name]) => key.length <= 200 && isFolderIconName(name)),
        ) as Record<string, string>
        : {},
    };
  } catch {
    return null;
  }
}

/** Sibling comparator: an explicit rank wins, alphabetical is the tie-breaker
 *  and is also where unranked nodes land (after every ranked node). */
function compareManifestNodes(a: any, b: any): number {
  // Root-level packs represent the category itself — keep them first in
  // both generators so students see the same order from either source.
  const aRoot = !a?.path || a.path === "/";
  const bRoot = !b?.path || b.path === "/";
  if (aRoot !== bRoot) return aRoot ? -1 : 1;
  const ao = typeof a?.order === "number" ? a.order : undefined;
  const bo = typeof b?.order === "number" ? b.order : undefined;
  if (ao !== undefined && bo !== undefined && ao !== bo) return ao - bo;
  if (ao !== undefined && bo === undefined) return -1;
  if (ao === undefined && bo !== undefined) return 1;
  return String(a?.title ?? "").localeCompare(String(b?.title ?? ""));
}

/**
 * Add the batch-wide objects to a semester's listing.
 *
 * The read clause is "this semester OR the whole batch", and the manifest is
 * what the client browses — so a semester's manifest has to list the batch-wide
 * objects too, or material that a reader is allowed to see is invisible to
 * them. Two listings rather than one because a single `list()` cannot see two
 * prefixes, and merging cursors from two keyspaces is how a page gets dropped.
 *
 * The semester's entry wins on a shared path: it is the more specific object,
 * and it is the one the request was scoped to.
 *
 * Returns true when the batch-wide listing was cut short, so the caller marks
 * the manifest partial and does not prune from it.
 */
async function mergeBatchWideObjects(
  env: Env,
  prefix: string,
  objects: any[],
  log: OpLedger,
  reserve: number,
): Promise<boolean> {
  if (!env.SEMESTER || !env.CONTENT_SHARED) return false;
  const seen = new Set(objects.map((o: any) => o?.key));
  let cursor: string | undefined = undefined;
  for (let page = 0, pageCap = listingPageCap(log, reserve); page < pageCap; page++) {
    if (log.used >= log.cap - reserve) return true;
    log.used += 1;
    const listed: any = await env.CONTENT_SHARED.list({ prefix, limit: 1000, cursor });
    if (!listed || !Array.isArray(listed.objects)) return true;
    for (const obj of listed.objects) {
      if (!obj || typeof obj.key !== "string" || seen.has(obj.key)) continue;
      seen.add(obj.key);
      objects.push(obj);
    }
    if (!listed.truncated) return false;
    if (typeof listed.cursor !== "string" || !listed.cursor || listed.cursor === cursor) return true;
    cursor = listed.cursor;
  }
  return true;
}

/**
 * Resolve folder review weights over an assembled manifest tree.
 *
 * A folder's weight lives in a `folder.json` beside its packs (written by
 * the admin studio's review-weight control). That file is not a pack: it
 * must not appear in `files`, and its number is the folder's own
 * (`folderWeight`, for the admin UI) — while every pack under it that
 * carries no weight of its own inherits it as its effective
 * `reviewWeight`, which is the only field the student's review list reads.
 * Without this pass the weight landed on the folder node alone and no
 * question ever entered the weighted tier.
 *
 * Idempotent and removal-safe: a pack's own weight is re-derived from its
 * per-file metadata on every pass, so clearing a folder weight (an empty
 * `folder.json`, or deleting it) also clears the inherited copies instead
 * of leaving them pinned in the manifest.
 */
export function applyFolderWeights(roots: any[]): void {
  const ownWeight = (node: any): number => {
    let weight = 0;
    const metas = node?.fileMeta && typeof node.fileMeta === "object" ? node.fileMeta : {};
    for (const [name, entry] of Object.entries<any>(metas)) {
      if (name === "folder.json") continue;
      const w = entry?.meta?.reviewWeight;
      if (typeof w === "number" && Number.isFinite(w) && w > weight) weight = w;
    }
    return weight;
  };
  const walk = (node: any, inherited: number) => {
    if (!node || typeof node !== "object") return;
    const metas = node.fileMeta && typeof node.fileMeta === "object" ? node.fileMeta : {};
    const fromFile = metas["folder.json"]?.meta?.reviewWeight;
    const folderWeight =
      typeof fromFile === "number" && Number.isFinite(fromFile) && fromFile > 0
        ? Math.min(100, Math.round(fromFile))
        : typeof node.folderWeight === "number" && node.folderWeight > 0 && !("folder.json" in metas)
          ? Math.min(100, Math.round(node.folderWeight))
          : 0;
    if (folderWeight > 0) node.folderWeight = folderWeight;
    else delete node.folderWeight;
    if (Array.isArray(node.files)) node.files = node.files.filter((f: string) => f !== "folder.json");
    const effective = folderWeight > 0 ? folderWeight : inherited;
    const children = Array.isArray(node.items) ? node.items : [];
    const isPack = children.length === 0 && Array.isArray(node.files) && node.files.length > 0;
    if (isPack) {
      const own = ownWeight(node);
      const resolved = own > 0 ? own : effective;
      if (resolved > 0) node.reviewWeight = resolved;
      else delete node.reviewWeight;
    } else if (ownWeight(node) === 0) {
      // A branch node is not a pack; a reviewWeight here could only be the
      // folder.json aggregate leaking through mergeFileMetas.
      delete node.reviewWeight;
    }
    for (const child of children) walk(child, effective);
  };
  for (const root of roots) walk(root, 0);
}

/**
 * A batch-wide manifest write fans out to the cohort's semesters.
 *
 * A semester manifest merges the batch-wide objects when IT regenerates,
 * but a batch-wide publish/withdraw only regenerated the batch manifest:
 * semester readers kept a stale tree — a new batch pack invisible, a
 * withdrawn one still listed (its bytes gone, its title present). Each
 * semester's category is regenerated from the batch bucket view: writes
 * and listings land under `s/<semester>/`, reads fall back to batch-wide,
 * exactly the env a semester-scoped request would have carried. Bounded
 * by the cohort's semester count (a handful); a semester that fails is
 * logged and skipped, never failing the publish that already landed.
 * The semester env prevents recursion (SEMESTER is set).
 */
async function fanOutManifestToSemesters(env: Env, category: string, ledger?: OpLedger): Promise<{ skipped: string[] }> {
  const skipped: string[] = [];
  if (env.SEMESTER || !env.COHORT || !env.CONTENT || !env.DB) return { skipped };
  let semesters: string[] = [];
  try {
    const rows = await env.DB.prepare("SELECT id FROM semesters WHERE cohort_id = ? ORDER BY sort_order, id")
      .bind(env.COHORT).all<{ id: string }>();
    semesters = (rows.results ?? []).map((row) => row.id).filter(Boolean);
  } catch {
    return { skipped }; // no registry (pre-cohort instance): nothing to fan out to
  }
  // One shared ledger across semesters (caller's when given): a fresh
  // cap-40 budget per semester let S=2 break the free 50-subrequest wall
  // mid-publish. Semesters that cannot start within the reserve are
  // reported skipped instead of swallowed.
  // Fan-out gets the invocation's remaining subrequest wall (free ~50),
  // not the caller's op budget: an ordinary publish legitimately spends
  // most of cap 40 before fan-out, and sharing that ledger skipped every
  // semester. Bounded by the wall, charged back to the caller after.
  const wall = ledger && ledger.cap > 40 ? ledger.cap : 50;
  const log: OpLedger = { used: 0, cap: Math.max(0, Math.min(ledger?.cap ?? 40, wall - (ledger?.used ?? 0) - 10)) }; // -10: caller tail (bump/put/propagate/sync/audit)
  const reserve = opReserve(log.cap);
  log.used += 1; // semesters query
  // Rotate the starting semester hourly so a tight budget does not
  // starve the same tail semesters every publish.
  if (semesters.length > 1) {
    const start = Math.floor(Date.now() / 3600000) % semesters.length;
    semesters = [...semesters.slice(start), ...semesters.slice(0, start)];
  }
  for (const semesterId of semesters) {
    try {
      // Only a semester that HAS a manifest can be stale: without one,
      // its readers fall back to the batch manifest this write just
      // updated. The head check keeps a batch publish from paying a
      // full category listing per semester on cohorts that never
      // publish semester content.
      if (log.used + reserve + 3 > log.cap) { skipped.push(semesterId); continue; }
      log.used += 1;
      const existing = await env.CONTENT.head(`s/${semesterId}/content-manifests/${category}/manifest.json`);
      if (!existing) continue;
      const semesterEnv: Env = {
        ...env,
        SEMESTER: semesterId,
        CONTENT: semesterScopedBucket(env.CONTENT, "", `s/${semesterId}/`),
        CONTENT_SHARED: env.CONTENT,
      };
      await regenerateManifestForCategory(semesterEnv, category, log, { poke: false });
    } catch (e) {
      skipped.push(semesterId);
      console.error(`semester manifest fanout failed (${env.COHORT}/${semesterId}/${category}):`, e);
    }
  }
  if (ledger) ledger.used += log.used;
  if (skipped.length) console.warn(`semester manifest fanout skipped (${env.COHORT}/${category}): ${skipped.join(", ")}`);
  return { skipped };
}

/**
 * Drop nodes that cannot be opened as content: a folder holding only
 * `images/` (an orphan left by a rename, or a pack whose last data file was
 * deleted) is not a pack. Both writers used to emit it as a leaf with
 * `files: []`, so the hub listed it and tapping it failed behind a toast
 * blaming the connection (TEST, 2026-12-27: 19 such ENT packs). A branch
 * may still carry images without files of its own — it is kept while any
 * descendant survives, and goes when its last real pack does. The category
 * root ("") always stays: it is the tree's shape, not a pack.
 */
function pruneEmptyLeafNodes(nodes: Map<string, any>): void {
  let changed = true;
  while (changed) {
    changed = false;
    const parents = new Set<string>();
    for (const fp of nodes.keys()) {
      const slash = fp.lastIndexOf("/");
      if (slash > 0) parents.add(fp.slice(0, slash));
    }
    for (const [fp, node] of [...nodes.entries()]) {
      if (!fp || parents.has(fp)) continue;
      if (Array.isArray(node?.files) && node.files.length > 0) continue;
      nodes.delete(fp);
      changed = true;
    }
  }
}

export async function regenerateManifestForCategory(env: Env, category: string, ledger?: OpLedger, opts?: { poke?: boolean; report?: { listingTruncated?: boolean } }): Promise<any> {
  const log = ledger ?? ledgerFrom(env);
  const reserve = opReserve(log.cap);
  if (!env.CONTENT) return null;
  // Fresh nodes have no order/icon fields, so a failed read (null) is harmless here.
  const presentation = await readContentPresentation(env);
  const contentOrder = presentation?.order ?? null;
  const folderIcons = presentation?.icons ?? null;
  log.used += 1; // the config read is a real R2 subrequest
  const prefix = `content-files/${category}/`;
  const objects: any[] = [];
  // list() returns at most 1000 keys per page — a category with more files
  // than that would silently drop entries from the manifest if we only
  // fetched the first page. Page through the keyspace; each page spends from
  // the shared ledger, so a free plan stops listing early (and reports what
  // it saw) instead of dying on the cap.
  let cursor: string | undefined = undefined;
  let listingComplete = false;
  // A truncated listing must NEVER rewrite the tree from a partial scan:
  // folders past the cap are unseen, not deleted (merge mode below).
  let listingTruncated = false;
  for (let page = 0, pageCap = listingPageCap(log, reserve); page < pageCap; page++) {
    if (log.used >= log.cap - reserve) { listingTruncated = true; break; }
    log.used += 1;
    const listed: any = await env.CONTENT.list({ prefix, limit: 1000, cursor });
    if (!listed || !Array.isArray(listed.objects)) return null;
    objects.push(...listed.objects);
    if (!listed.truncated) { listingComplete = true; break; }
    if (typeof listed.cursor !== "string" || !listed.cursor || listed.cursor === cursor) {
      listingTruncated = true;
      break;
    }
    cursor = listed.cursor;
    // Deliberately NOT setting listingTruncated here. R2 reporting `truncated`
    // only means "there is a next page" — a scope of 1,001 keys is reported that
    // way on its first page. Setting it made every multi-page scope look
    // incomplete, which switched the merge into upsert-only mode: the stale-node
    // drop never ran, so a renamed or removed folder stayed in the manifest
    // forever and its old title survived every regeneration. It is now set only
    // when we actually STOPPED before the end (page cap, or ledger exhausted).
  }
  if (!listingComplete) listingTruncated = true;
  // A reader in a semester also sees the batch-wide objects, so the semester's
  // manifest lists them too. Semester entries win on a shared path.
  if (await mergeBatchWideObjects(env, prefix, objects, log, reserve)) listingTruncated = true;
  if (opts?.report) opts.report.listingTruncated = listingTruncated;
  const folders = new Map<string, { files: string[]; images: string[]; sizes: Record<string, number>; etags: Record<string, string> }>();
  // An unfinished folder copy leaves a marker in the destination. Rebuilding
  // from that tree would publish a half-copied set of files to students, and a
  // copy that stopped halfway is invisible otherwise - the copy only rebuilds
  // the manifest when it completes, but any publish in this category rebuilds
  // it too. Refuse instead, and say which folder has to be finished.
  const unfinishedCopies: string[] = [];
  for (const obj of objects) {
    const fullKey: string = obj.key;
    const rel = fullKey.slice(prefix.length);
    if (!rel) continue;
    const parts = rel.split("/");
    const file = parts.pop();
    const folderPath = parts.join("/");
    if (file === COPY_MARKER_FILE) { unfinishedCopies.push(folderPath || "."); continue; }
    // The category's question-reference index (qid-index.ts) sits beside the
    // packs, not inside one: the search-index rebuild writes it there so the
    // client can fetch it through the same content route as a pack file. It is
    // generated, never authored, and must not make the category root look like
    // a pack whose only data file is the index.
    if (file === QID_INDEX_FILE) continue;
    if (!folders.has(folderPath)) folders.set(folderPath, { files: [], images: [], sizes: {}, etags: {} });
    const f = folders.get(folderPath)!;
    if (file) {
      if (isArticleMetaFileName(file)) {
        // Library article sidecar metadata — merged client-side over
        // frontmatter, never listed as a content data file.
      } else if (file.toLowerCase().endsWith(".json") || file.toLowerCase().endsWith(".md") || file.toLowerCase().endsWith(".html") || file.toLowerCase().endsWith(".pdf") || file.toLowerCase().endsWith(".epub")) {
        f.files.push(file);
        if (typeof obj.size === "number") f.sizes[file] = obj.size;
        if (typeof obj.etag === "string") f.etags[file] = obj.etag;
      } else if (file.match(/\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i)) {
        f.images.push(file);
      }
    }
  }
  if (unfinishedCopies.length) {
    throw new Error(
      `Refusing to rebuild the ${category} manifest: a folder copy into ${unfinishedCopies.map((f) => `content-files/${category}/${f === "." ? "" : `${f}/`}`).join(", ")} is unfinished. ` +
      `Rebuilding now would publish a half-copied tree to students. Finish the copy (re-run copy-prefix with the same from/to until complete:true), or abandon it with abandon:true, then rebuild.`,
    );
  }
  for (const path of [...folders.keys()]) {
    const seg = path.split("/").pop();
    if (!seg || !ASSET_FOLDERS.has(seg)) continue;
    // Roll the asset folder's files up into its parent pack so the manifest
    // keeps `images` for packs that ship an `images/` subfolder (mirrors the
    // local generator in scripts/generate-content-manifests.js). Without this,
    // admin-published packs lose their precache URLs. Entries from a `media/`
    // subfolder (uploaded video files) keep their `media/` prefix so the
    // client's precache-URL builder can resolve them against the pack folder
    // instead of `images/`.
    const info = folders.get(path)!;
    const parentPath = path.slice(0, path.length - seg.length - 1);
    const rolled = info.images.map((n) => (seg === "media" ? `media/${n}` : n));
    const parent = folders.get(parentPath);
    if (parent) {
      parent.images.push(...rolled);
    } else if (rolled.length) {
      // The parent holds no data files of its own, so the listing never
      // created it - but its asset folder still has to land somewhere. Create
      // the parent and let the node builder below give it a node: a branch
      // folder keeps its images this way, matching the incremental writer.
      // If nothing real sits under it, pruneEmptyLeafNodes removes the leaf
      // again before the manifest is written.
      folders.set(parentPath, { files: [], images: [...rolled], sizes: {}, etags: {} });
    }
    folders.delete(path);
  }
  const parentType = CATEGORY_TYPE_MAP[category] || null;
  // Reuse the previous manifest's per-file metadata cache when present: an
  // unchanged 1000-file category then rebuilds with zero body downloads
  // (listing only), while new/edited files draw from a bounded budget and
  // flag their nodes stale for the next pass.
  const oldNodes = new Map<string, any>();
  try {
    const prev = await env.CONTENT.get(`content-manifests/${category}/manifest.json`);
    log.used += 1;
    if (prev) {
      const parsed = JSON.parse(await prev.text());
      if (parsed && Array.isArray(parsed.items)) {
        const collect = (nodeList: any[]) => {
          for (const n of nodeList) {
            const p = n.path ? n.path.replace(/\/$/, "") : "";
            oldNodes.set(p, n);
            if (Array.isArray(n.items)) collect(n.items);
          }
        };
        collect(parsed.items);
      }
    }
  } catch {}
  const metaBudget: MetaBudget = { used: 0, cap: Math.min(200, Math.max(0, log.cap - log.used - reserve)) };
  const nodes = new Map<string, any>();
  const needsMetadata = (path: string) => {
    const oldNode = oldNodes.get(path);
    return oldNode?.countsStale === true || folders.get(path)!.files.some((file) =>
      file.toLowerCase().endsWith(".json") && !oldNode?.fileMeta?.[file],
    );
  };
  const folderPaths = [...folders.keys()].sort((a, b) => {
    const aStale = needsMetadata(a);
    const bStale = needsMetadata(b);
    return Number(bStale) - Number(aStale) || a.localeCompare(b);
  });
  for (const fp of folderPaths) {
    const info = folders.get(fp)!;
    // Uid = <type>-<segments> (no category prefix) — must match the local
    // manifest generator (scripts/generate-content-manifests.js) and its Rust
    // port (in the Tauri app's `tauri-admin/src/manifest.rs`, removed in 0.6.0) so progress/cache keys stay stable
    // across sources. buildFolderNode derives it from the resolved type.
    const built = await buildFolderNode(env, category, fp, info, { oldNode: oldNodes.get(fp), metaBudget });
    const rank = contentOrder?.[contentOrderKey(category, fp)];
    if (rank !== undefined) built.node.order = rank;
    nodes.set(fp, built.node);
  }
  // Charged ONCE here, for both paths below. This line used to be duplicated
  // after the truncated-merge branch, which double-charged whenever the listing
  // was truncated AND there was no previous manifest to merge into — a first
  // build of a category too large for one listing pass. It only wasted budget,
  // but the duplicated charge was a trap for any later edit that gated work on
  // the ledger.
  log.used += metaBudget.used;
  // Image-only folders are not packs (see pruneEmptyLeafNodes). Prune before
  // branch synthesis so a grouping folder over nothing but orphans is never
  // created; the truncated path merges into the old tree and persist prunes
  // there as well.
  pruneEmptyLeafNodes(nodes);
  if (listingTruncated && oldNodes.size > 0) {
    // Partial scan: merge what was seen into the previous tree instead of
    // rewriting from it. Unseen folders stay exactly as they were (possibly
    // stale — they converge on later passes) rather than being deleted.
    for (const [fp, node] of nodes.entries()) oldNodes.set(fp, node);
    for (const fp of [...oldNodes.keys()]) {
      if (!fp) continue;
      const parts = fp.split("/");
      for (let depth = 1; depth < parts.length; depth++) {
        const branchPath = parts.slice(0, depth).join("/");
        if (oldNodes.has(branchPath)) continue;
        oldNodes.set(branchPath, {
          uid: buildUid(parentType || "quiz", parts.slice(0, depth)),
          title: folderNodeTitle(category, branchPath, parts[depth - 1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
          type: parentType || "quiz",
          path: `${branchPath}/`,
          ...(contentOrder?.[contentOrderKey(category, branchPath)] !== undefined
            ? { order: contentOrder?.[contentOrderKey(category, branchPath)] }
            : {}),
          files: [],
          images: [],
          items: [],
        });
      }
    }
    return persistManifestTree(env, category, oldNodes, log, presentation, opts);
  }
  if (listingTruncated) return null;
  // Synthesize branch nodes for pure grouping folders. `folders` only records
  // paths that directly contain data files, so an intermediate folder like
  // "medical-board-review" (subfolders only, no direct JSON) would otherwise
  // have no node and its children would flatten to the category root. The
  // local generator (scripts/generate-content-manifests.js) and its Rust port
  // (in the Tauri app's `tauri-admin/src/manifest.rs`, removed in 0.6.0) both emit branch nodes whenever a folder has
  // subfolders — mirror that here so an R2 upload of a nested pack preserves
  // the parent deck.
  for (const fp of [...nodes.keys()]) {
    const parts = fp.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const branchPath = parts.slice(0, depth).join("/");
      if (nodes.has(branchPath)) continue;
      const branchType = parentType || inferTypeFromFileName(folders.get(branchPath)?.files || []) || "quiz";
      nodes.set(branchPath, {
        uid: buildUid(branchType, parts.slice(0, depth)),
        title: folderNodeTitle(category, branchPath, parts[depth - 1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
        type: branchType,
        path: `${branchPath}/`,
        ...(contentOrder?.[contentOrderKey(category, branchPath)] !== undefined
          ? { order: contentOrder?.[contentOrderKey(category, branchPath)] }
          : {}),
        files: [],
        images: [],
        items: [],
      });
    }
  }
  // Full-regeneration path: buildFolderNode carries the previous rank so a
  // failed config read can preserve it. On a SUCCESSFUL read we must also
  // delete ranks the admin removed — otherwise the carried value is written
  // straight back. (The truncated path does this inside persistManifestTree.)
  if (contentOrder) {
    for (const [fp, node] of nodes.entries()) {
      const rank = contentOrder[contentOrderKey(category, fp)];
      if (rank !== undefined) node.order = rank;
      else delete node.order;
    }
  }
  // Icons ride the same map shape as order, with the same delete-on-removal
  // rule: an icon cleared in the studio must disappear from the node, not be
  // carried over by the freshly built node's absence of the field.
  if (folderIcons) {
    for (const [fp, node] of nodes.entries()) {
      const icon = folderIcons[contentOrderKey(category, fp)];
      if (icon) node.icon = icon;
      else delete node.icon;
    }
  }
  const roots: any[] = [];
  for (const [fp, node] of nodes.entries()) {
    if (!fp) { roots.push(node); continue; }
    const parent = fp.includes("/") ? fp.slice(0, fp.lastIndexOf("/")) : "";
    if (nodes.has(parent)) {
      nodes.get(parent)!.items.push(node);
    } else {
      roots.push(node);
    }
  }
  const summarizeNode = (node: any): { questionCount: number; itemCount: number; packCount: number } => {
    node.items.sort(compareManifestNodes);
    if (node.items.length === 0) return node;
    // Roll up OSCE station-summary fields so a branch folder (e.g. a
    // specialty with multiple OSCE sub-packs) can render a card from the
    // manifest alone — mirrors scripts/generate-content-manifests.js.
    const summary = node.items.reduce(
      (total: { questionCount: number; itemCount: number; packCount: number; stationSummary: any[]; stationSpecialties: Set<string>; stationDifficulties: Set<string>; stationTypes: Set<string>; stationTimeMax: number }, child: any) => {
        const childSummary = summarizeNode(child);
        return {
          questionCount: total.questionCount + childSummary.questionCount,
          itemCount: total.itemCount + childSummary.itemCount,
          packCount: total.packCount + childSummary.packCount,
          stationSummary: total.stationSummary.concat(Array.isArray(child.stationSummary) ? child.stationSummary : []),
          stationSpecialties: new Set([...total.stationSpecialties, ...(child.stationSpecialties ?? [])]),
          stationDifficulties: new Set([...total.stationDifficulties, ...(child.stationDifficulties ?? [])]),
          stationTypes: new Set([...total.stationTypes, ...(child.stationTypes ?? [])]),
          stationTimeMax: Math.max(total.stationTimeMax, child.stationTimeMax ?? 0),
        };
      },
      { questionCount: 0, itemCount: 0, packCount: 0, stationSummary: [], stationSpecialties: new Set<string>(), stationDifficulties: new Set<string>(), stationTypes: new Set<string>(), stationTimeMax: 0 },
    );
    Object.assign(node, summary);
    if (summary.stationSummary.length > 0) {
      node.stationSummary = summary.stationSummary;
      node.stationSpecialties = [...summary.stationSpecialties].sort();
      node.stationDifficulties = [...summary.stationDifficulties].sort();
      node.stationTypes = [...summary.stationTypes].sort();
      if (summary.stationTimeMax > 0) node.stationTimeMax = summary.stationTimeMax;
    }
    return summary;
  };
  applyFolderWeights(roots);
  for (const root of roots) summarizeNode(root);
  const manifest = {
    type: parentType || (roots.length > 0 ? roots[0].type : "quiz"),
    items: roots.sort(compareManifestNodes),
    version: await bumpContentVersion(env),
  };
  await env.CONTENT.put(`content-manifests/${category}/manifest.json`, JSON.stringify(manifest), {
    httpMetadata: { contentType: "application/json" },
  });
  await fanOutManifestToSemesters(env, category, log);
  // New manifest is durable — now it is safe to evict old entries and poke.
  await propagateContentVersion(env, manifest.version, opts);
  // Hand the new tree to the search index, exactly as persistManifestTree
  // does for the incremental paths. This full-regeneration path wrote the
  // manifest directly and skipped that hand-off, so the FIRST publish in a
  // category (no manifest yet, so the incremental updater escalates here)
  // never marked the category dirty: the hourly cron had nothing to
  // refresh, and the pack stayed unsearchable — its question numbers
  // unresolvable — until some later publish happened to take the
  // incremental path. Withdrawals through a full regen likewise left
  // their documents indexed.
  const publishedUids: string[] = [];
  for (const node of nodes.values()) {
    if (Array.isArray(node?.files) && node.files.length && node?.uid) publishedUids.push(String(node.uid));
  }
  await syncPublishedState(env, category, publishedUids, String(manifest.version ?? ""), now()).catch(() => {});
  log.used += 6; // bump put + manifest put + propagate flags/poke + sync state
  return manifest;
}

/**
 * Smart incremental manifest updater: updates or prunes specific folder nodes in
 * the category manifest without full keyspace re-scanning.
 * Automatically runs after any content mutation so admins never need to manually rebuild.
 */
/** Resolve a touched R2 path to the manifest folder that owns it.
 *  A path with a file in it collapses to its parent; a bare folder path is
 *  already the folder. Strips both keyspaces so a staged key addresses the
 *  same node it will occupy once published. */
export function manifestFolderFor(category: string, raw: string): string {
  let clean = raw.trim().replace(/^\/+|\/+$/g, "");
  for (const p of [`content-files/${category}/`, `content-staging/${category}/`]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  for (const p of ["content-files/", "content-staging/"]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  if (clean.startsWith(`${category}/`)) clean = clean.slice(`${category}/`.length);
  // Asset touches belong to the pack folder, not to a phantom
  // "<pack>/images" node: the incremental scan only records images on the
  // pack folder itself. Without this, renaming an image always escalated to
  // a full category rebuild.
  for (const seg of ["/images/", "/assets/", "/media/"]) {
    const idx = clean.indexOf(seg);
    if (idx >= 0) { clean = clean.slice(0, idx); break; }
  }
  if (clean.startsWith("images/") || clean.startsWith("assets/") || clean.startsWith("media/")) {
    clean = "";
  }
  if (clean.includes(".")) {
    const slash = clean.lastIndexOf("/");
    clean = slash >= 0 ? clean.slice(0, slash) : "";
  }
  return clean;
}

/** The file name a touched path contributes, or null for folder-only paths. */
export function manifestFileNameFor(raw: string): string | null {
  let clean = raw.trim().replace(/^\/+|\/+$/g, "");
  for (const p of ["content-files/", "content-staging/"]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  const name = clean.split("/").pop();
  if (!name || !name.includes(".")) return null;
  return name;
}

/**
 * Which folder must be rebuilt for a touched path, or null when the
 * incremental result already represents it.
 *
 * Pure on purpose: the only non-pure part is the R2 probe, injected as
 * `existsInR2`. That is what lets the decision be tested against the shipped
 * function rather than a copy of it — the previous tests re-implemented this
 * rule, and the two copies had already drifted apart (one still lacked the
 * asset-folder handling the real one grew).
 *
 * The rule: a touched file that its node does not list is only a miss if the
 * object is still in R2. Gone from R2 means the incremental pass is already
 * correct — that is what a delete looks like.
 */
export type ManifestEscalation = { escalate: false } | { escalate: true; folder: string };

export async function manifestEscalationFolder(
  category: string,
  raw: string,
  nodes: Map<string, { files?: string[]; images?: string[] }>,
  existsInR2: (key: string) => Promise<boolean>,
): Promise<ManifestEscalation> {
  const name = manifestFileNameFor(raw);
  // folder.json carries the folder's review weight, not pack content:
  // applyFolderWeights folds it into `folderWeight` and keeps it out of
  // `files`, so its absence there is represented, not missing.
  if (!name || name === "folder.json" || isArticleMetaFileName(name)) return { escalate: false };
  const folder = manifestFolderFor(category, raw);
  const node = nodes.get(folder);
  // Represented: correct, and the happy path pays no R2 subrequest.
  if (node && ((node.files || []).includes(name) || (node.images || []).includes(name))) return { escalate: false };
  const onDisk = await existsInR2(`content-files/${category}/${folder ? `${folder}/` : ""}${name}`);
  return onDisk ? { escalate: true, folder } : { escalate: false };
}

/** Per-run R2 metadata budget shared across folders (one GET per file). */
export interface MetaBudget { used: number; cap: number; }

export interface FolderNodeBuild {
  node: any;
  /** True when some listed file has no metadata yet — the caller marks the
   *  manifest partial and the client re-runs to converge. */
  stale: boolean;
}

/**
 * Build one manifest folder node with bounded R2 cost — the 1000-file
 * enabler. Metadata comes from (in order): preloaded bodies (free, e.g.
 * files adopted earlier in the same adopt-folder run), the previous node's
 * persisted `fileCounts` cache (free, converges across runs), or a budgeted
 * download. Whatever cannot be accounted this run is left out of the counts
 * and the node is flagged `countsStale` — counts never silently pretend to
 * be complete, and the next run resumes where this one stopped because the
 * cache persists in the manifest itself.
 */
async function buildFolderNode(
  env: Env,
  category: string,
  /** Category-relative folder path, e.g. `cardio` (no leading/trailing slash). */
  fp: string,
  info: { files: string[]; images: string[]; sizes?: Record<string, number>; etags?: Record<string, string> },
  opts: {
    oldNode?: any;
    /** fullKey → body text for files already read this run (adopt bodies). */
    preloaded?: Map<string, string>;
    metaBudget?: MetaBudget;
  } = {},
): Promise<FolderNodeBuild> {
  const files = [...info.files].sort();
  const images = [...info.images].sort();
  const parentType = CATEGORY_TYPE_MAP[category] || null;
  const fullKeyOf = (f: string) => `content-files/${category}/${fp ? `${fp}/` : ""}${f}`;
  // Per-file metadata cache persisted in the manifest node itself. Each
  // file's full contribution ({q, i} counts plus tags/description/stations)
  // is stored alongside the R2 size/etag it was computed from, so the folder
  // aggregate is ALWAYS an exact merge of per-file data — never a guess.
  // A content edit changes size/etag and invalidates just that file, which
  // is recomputed (preload/budget) or deferred (stale) below.
  const oldMetas: Record<string, { meta: FileMeta; size?: number; etag?: string }> =
    opts.oldNode && typeof opts.oldNode.fileMeta === "object" && opts.oldNode.fileMeta !== null
      ? opts.oldNode.fileMeta
      : {};
  // Legacy nodes predate fileMeta: they may carry fileCounts ({q,i} only).
  // Honor those counts so the first cached run never regresses numbers it
  // cannot yet recompute exactly.
  const legacyCounts: Record<string, { q: number; i: number }> =
    opts.oldNode && typeof opts.oldNode.fileCounts === "object" && opts.oldNode.fileCounts !== null
      ? opts.oldNode.fileCounts
      : {};
  const freshMetas: Record<string, { meta: FileMeta; size?: number; etag?: string }> = {};
  let stale = false;

  // Type: filename first (free), then preloaded bodies, then the previous
  // node, then a budgeted content sniff — never an unbounded scan.
  let inferredType: string | null = parentType || inferTypeFromFileName(files);
  if (!inferredType && category === "qbank") {
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const pre = opts.preloaded?.get(fullKeyOf(f));
      if (pre === undefined) continue;
      try {
        const j = JSON.parse(pre) as Record<string, any>;
        const hasMcq = (Array.isArray(j.questions) && j.questions.length > 0) ||
          (Array.isArray(j.passages) && j.passages.length > 0) ||
          (Array.isArray(j.emqs) && j.emqs.length > 0);
        const hasWritten = Array.isArray(j.prompts) && j.prompts.length > 0;
        if (hasMcq && hasWritten) { inferredType = "mixed"; break; }
        if (Array.isArray(j.questions) && j.questions.length) { inferredType = "quiz"; break; }
        if (Array.isArray(j.passages) && j.passages.length) { inferredType = "bank"; break; }
        if (Array.isArray(j.emqs) && j.emqs.length) { inferredType = "quiz"; break; }
        if (Array.isArray(j.prompts) && j.prompts.length) { inferredType = "written"; break; }
      } catch {}
    }
  }
  if (!inferredType && typeof opts.oldNode?.type === "string") inferredType = opts.oldNode.type;
  if (!inferredType && category === "qbank" && opts.metaBudget && opts.metaBudget.used < opts.metaBudget.cap) {
    const byContent = await inferTypeFromContent(env, category, fp, files);
    if (byContent) {
      inferredType = byContent;
      opts.metaBudget.used += 1;
    }
  }
  if (!inferredType) { inferredType = "quiz"; stale = files.some((f) => f.endsWith(".json")); }
  const segments = fp ? fp.split("/") : [];
  const uid = buildUid(inferredType, segments);

  for (const f of files) {
    const size = info.sizes?.[f];
    const etag = info.etags?.[f];
    const fingerprint = {
      ...(size !== undefined ? { size } : {}),
      ...(etag !== undefined ? { etag } : {}),
    };
    const pre = opts.preloaded?.get(fullKeyOf(f));
    if (pre !== undefined) {
      const m = metadataForDataFile(f, pre);
      if (m) {
        freshMetas[f] = { meta: m, ...fingerprint };
      } else {
        stale = true;
      }
      continue;
    }
    const cached = oldMetas[f];
    // Cache hit only when the bytes are provably unchanged: the R2 size (and
    // etag when known on both sides) from the listing must match the cached
    // fingerprint. A content edit changes both and invalidates just that
    // file, which is recomputed or deferred below — never stuck.
    if (cached && (size === undefined || cached.size === undefined || cached.size === size) &&
        (etag === undefined || cached.etag === undefined || cached.etag === etag)) {
      freshMetas[f] = cached;
      continue;
    }
    // No usable cache (legacy fileCounts-only nodes carry counts but no
    // per-file metadata): fall through to recompute-or-defer. The bridge
    // below keeps the transition from ever regressing displayed counts.
    if (!f.endsWith(".json")) {
      // Non-JSON data files need no body — always exactly computable.
      const m = metadataForDataFile(f, "");
      if (m) freshMetas[f] = { meta: m, ...fingerprint };
      continue;
    }
    if (opts.metaBudget && opts.metaBudget.used < opts.metaBudget.cap) {
      try {
        opts.metaBudget.used += 1;
        const obj = await env.CONTENT!.get(fullKeyOf(f));
        const m = metadataForDataFile(f, obj ? await obj.text() : null);
        if (m) {
          freshMetas[f] = { meta: m, ...fingerprint };
        } else {
          stale = true;
        }
      } catch {
        stale = true;
      }
      continue;
    }
    stale = true;
  }

  // Aggregate is ALWAYS an exact merge of per-file contributions in sorted
  // file order (first-wins description/lang deterministic). Files with no
  // metadata yet are simply absent: counts undercount and `countsStale`
  // tells the client to run again. Legacy counts bridge the transition —
  // they are replaced file by file as bodies become available, never wiped.
  const orderedMetas = Object.keys(freshMetas).sort().map((f) => freshMetas[f].meta);
  const aggregate = mergeFileMetas(orderedMetas);
  if (stale) {
    let legacyQ = 0;
    let legacyI = 0;
    let legacyFiles = 0;
    for (const f of files) {
      if (!freshMetas[f] && legacyCounts[f]) {
        legacyQ += legacyCounts[f].q;
        legacyI += legacyCounts[f].i;
        legacyFiles += 1;
      }
    }
    if (legacyFiles > 0) {
      // Files we have neither fresh nor carried-over data for would
      // otherwise vanish from the counts mid-migration: bridge with the
      // legacy aggregate instead of showing a regressed number. Converges
      // away as each file's body becomes available.
      aggregate.questionCount += legacyQ;
      aggregate.itemCount += legacyI;
    }
  }
  const node: any = {
    uid,
    title: fp ? folderNodeTitle(category, fp, fp.split("/").pop()!.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())) : category,
    type: inferredType,
    path: fp ? `${fp}/` : "",
    files,
    images,
    items: [],
    packCount: 1,
    // An empty cache map is noise in a document that ships to every client;
    // omit it so a node with no files is byte-identical whichever writer
    // produced it (the incremental pass drops the map when it empties).
    ...(Object.keys(freshMetas).length ? { fileMeta: freshMetas } : {}),
    ...aggregate,
  };
  if (stale) node.countsStale = true;
  if (typeof opts.oldNode?.order === "number") node.order = opts.oldNode.order;
  return { node, stale };
}

export async function updateManifestIncremental(env: Env, category: string, touchedPaths?: string[], ledger?: OpLedger): Promise<any> {
  const log = ledger ?? ledgerFrom(env);
  const reserve = opReserve(log.cap);
  if (!env.CONTENT) return null;
  if (!touchedPaths || touchedPaths.length === 0) {
    return regenerateManifestForCategory(env, category, log);
  }
  const manifestKey = `content-manifests/${category}/manifest.json`;
  const existingObj = await env.CONTENT.get(manifestKey);
  log.used += 1;
  if (!existingObj) return regenerateManifestForCategory(env, category, log);
  let manifest: any;
  try {
    manifest = JSON.parse(await existingObj.text());
  } catch {
    return regenerateManifestForCategory(env, category, log);
  }
  if (!manifest || !Array.isArray(manifest.items)) return regenerateManifestForCategory(env, category, log);

  const parentType = CATEGORY_TYPE_MAP[category] || null;

  // Flatten existing tree into a map of path -> node
  const flatNodes = new Map<string, any>();
  const collectNodes = (nodeList: any[]) => {
    for (const n of nodeList) {
      const p = n.path ? n.path.replace(/\/$/, "") : "";
      flatNodes.set(p, n);
      if (Array.isArray(n.items)) collectNodes(n.items);
    }
  };
  collectNodes(manifest.items);

  // Normalize touched folder paths
  const targetFolders = new Set<string>();
  for (const raw of touchedPaths) {
    targetFolders.add(manifestFolderFor(category, raw));
  }

  // One shared metadata budget for the whole incremental pass, sized from
  // the ledger: each touched folder draws from it, so a multi-folder touch
  // cannot blow the cap the way the old per-folder unbounded metadata scan
  // did. Listing pages spend into the shared ledger directly.
  const metaBudget: MetaBudget = { used: 0, cap: Math.min(60, Math.max(0, log.cap - log.used - reserve)) };
  for (const fp of targetFolders) {
    const prefix = fp ? `content-files/${category}/${fp}/` : `content-files/${category}/`;
    // Paginated: a single flat folder can hold 1000+ packs, and a one-page
    // list would rebuild the node from a partial file set.
    const objects: any[] = [];
    let listingComplete = false;
    {
      let cursor: string | undefined = undefined;
      const pageCap = listingPageCap(log, reserve);
      for (let page = 0; page < pageCap; page++) {
        if (log.used >= log.cap - reserve) break;
        log.used += 1;
        const listed: any = await env.CONTENT.list({ prefix, limit: 1000, cursor });
        if (!listed || !listed.objects) break;
        objects.push(...listed.objects);
        if (!listed.truncated) { listingComplete = true; break; }
        if (typeof listed.cursor !== "string" || listed.cursor === cursor) break;
        cursor = listed.cursor;
      }
    }
    if (!listingComplete) {
      // A partial listing must never rebuild (or delete) the node: the
      // tail files would vanish from the manifest and search docs.
      // Keep the existing node, flag it stale for a later pass; a
      // missing node escalates via the self-check below.
      const existing = flatNodes.get(fp);
      if (existing) flatNodes.set(fp, { ...existing, countsStale: true });
      continue;
    }
    metaBudget.cap = Math.min(metaBudget.cap, Math.max(0, log.cap - reserve - log.used) + metaBudget.used);

    const directFiles: string[] = [];
    const directImages: string[] = [];
    const sizes: Record<string, number> = {};
    const etags: Record<string, string> = {};
    for (const o of objects) {
      const k: string = o.key;
      const rel = k.slice(prefix.length);
      if (!rel) continue;
      if (rel.startsWith("images/") || rel.startsWith("assets/")) {
        const imgName = rel.split("/").pop();
        if (imgName) directImages.push(imgName);
      } else if (rel.startsWith("media/")) {
        // Uploaded video files keep their `media/` prefix (mirrors the full
        // regen roll-up above) so precache URLs resolve against the pack
        // folder instead of `images/`.
        directImages.push(rel);
      } else if (!rel.includes("/")) {
        if (!isArticleMetaFileName(rel) && rel !== QID_INDEX_FILE && rel !== COPY_MARKER_FILE) {
          if (rel.match(/\.(json|md|html|htm|pdf|epub)$/i)) {
            directFiles.push(rel);
            if (typeof o.size === "number") sizes[rel] = o.size;
            if (typeof o.etag === "string") etags[rel] = o.etag;
          }
          else if (rel.match(/\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i)) directImages.push(rel);
        }
      }
    }

    if (directFiles.length > 0) {
      // Bounded node build: cached per-file metadata makes the common
      // re-touch free; new/edited files draw from the shared budget and the
      // node is flagged stale when the budget runs out.
      const built = await buildFolderNode(env, category, fp, { files: directFiles, images: directImages, sizes, etags }, { oldNode: flatNodes.get(fp), metaBudget });
      flatNodes.set(fp, built.node);
    } else {
      // The folder was just listed and holds no data files. That is not the
      // same as "nothing changed": if it is kept as it was, its `files` array
      // keeps advertising the file that was just deleted, the post-condition
      // below then reads that name as represented, and the manifest serves a
      // 404 forever. Re-derive the folder's own lists from the listing.
      const existing = flatNodes.get(fp);
      if (existing) {
        const images = [...directImages].sort();
        const kept: any = { ...existing, files: [], images };
        if (kept.fileMeta && typeof kept.fileMeta === "object") {
          // Cached per-file metadata is keyed by file name: drop the entries
          // for files that are gone, keep the rest (a re-add of the same name
          // would otherwise have to re-download it).
          const present = new Set([...directFiles, ...images]);
          const trimmed = Object.fromEntries(Object.entries(kept.fileMeta).filter(([name]) => present.has(name)));
          if (Object.keys(trimmed).length) kept.fileMeta = trimmed;
          else delete kept.fileMeta;
        }
        const hasChildren = Array.isArray(kept.items) && kept.items.length > 0;
        if (hasChildren || images.length > 0) flatNodes.set(fp, kept);
        else flatNodes.delete(fp);
      }
    }
  }

  // Self-check: every touched file must end up represented somewhere in the
  // rebuilt tree. The incremental pass only rescans a folder's DIRECT
  // children, so it can silently drop a change it has no shape for. The
  // canonical case is a root-level library article: `my-article.md` normalizes
  // to folder "", and if every other article lives in a subfolder the folder
  // has no direct files, `flatNodes.get("")` is undefined, and nothing is
  // written at all -- no throw, so the caller's full-regen fallback never
  // fires. The article sits in R2 and in no manifest, forever.
  //
  // Rather than special-case shapes, verify the invariant against R2 and
  // escalate only on a genuine miss.
  //
  // Escalate ONLY when the object is still in R2.
  //
  // A file that is missing from its node is ambiguous on its own: that is
  // exactly what a successful DELETE looks like, because the file is gone and
  // the node correctly stopped listing it. Treating "unrepresented" as failure
  // therefore fired on every delete, turning an O(folder) incremental update
  // into a full O(category) rebuild - and past roughly 48 JSON files in a
  // category that rebuild exceeds the Workers free-tier subrequest cap, where
  // the handler's fallback re-runs the same doomed rebuild and swallows the
  // error, returning ok with a stale manifest.
  //
  // The distinction is only available from R2: escalate when the file still
  // exists on disk but is absent from the manifest. That is the real failure
  // this check exists for. The HEAD costs nothing on the happy path, because
  // a represented file returns before any R2 call is made.
  if (!env.CONTENT) return null;
  const content = env.CONTENT;
  for (const raw of touchedPaths) {
    // One implementation of the rule, shared with its tests: the decision is
    // manifestEscalationFolder, and this loop only acts on its answer. The
    // result is a discriminated object rather than a folder-or-null so the
    // category root (folder "") cannot be mistaken for "no escalation".
    const verdict = await manifestEscalationFolder(category, raw, flatNodes, (key) => content.head(key).then((obj) => !!obj));
    if (!verdict.escalate) continue;
    console.warn(
      `updateManifestIncremental: ${raw} exists in R2 but is absent from the ${category} manifest ` +
        `after the incremental pass; rebuilding its folder subtree`,
    );
    log.used += metaBudget.used;
    const scoped = await regenerateManifestForScope(env, category, verdict.folder, undefined, log);
    return scoped?.manifest ?? null;
  }

  // Ensure intermediate branch folders exist for all paths
  for (const fp of [...flatNodes.keys()]) {
    if (!fp) continue;
    const parts = fp.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const branchPath = parts.slice(0, depth).join("/");
      if (flatNodes.has(branchPath)) continue;
      const branchType = parentType || "quiz";
      flatNodes.set(branchPath, {
        uid: buildUid(branchType, parts.slice(0, depth)),
        title: folderNodeTitle(category, branchPath, parts[depth - 1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
        type: branchType,
        path: `${branchPath}/`,
        files: [],
        images: [],
        items: [],
      });
    }
  }

  log.used += metaBudget.used;
  return persistManifestTree(env, category, flatNodes, log);
}

/** Rebuild the manifest tree from a flattened path→node map and persist it.
 *  Shared finalize for the incremental updater and the scoped rebuilder: reset
 *  child lists, reattach parents, roll up counts, bump the content version. */
export async function persistManifestTree(env: Env, category: string, flatNodes: Map<string, any>, ledger?: OpLedger, presentationOverride?: ContentPresentation | null, opts?: { poke?: boolean }): Promise<any> {
  if (!env.CONTENT) return null;
  const manifestKey = `content-manifests/${category}/manifest.json`;
  const parentType = CATEGORY_TYPE_MAP[category] || null;
  // A full regen has already read the config — reuse it instead of charging a
  // second R2 subrequest for the same map in the same invocation.
  const presentation = presentationOverride !== undefined ? presentationOverride : await readContentPresentation(env);
  if (presentationOverride === undefined && ledger) ledger.used += 1;
  const contentOrder = presentation?.order ?? null;
  const folderIcons = presentation?.icons ?? null;
  // Nodes can arrive here from a full scan, an incremental update or a
  // partial merge. Incremental nodes are the SAME objects parsed out of the
  // previous manifest, so a rank REMOVED from config must be deleted
  // explicitly — stamping only when a rank exists would pin stale order.
  // But a failed config read returns null: never wipe ranks in that case.
  if (contentOrder) {
    for (const [fp, node] of flatNodes.entries()) {
      const rank = contentOrder[contentOrderKey(category, fp)];
      if (rank !== undefined) node.order = rank;
      else delete node.order;
    }
  }
  // Icons follow the same rule as order: an icon cleared in the studio is
  // deleted here, and a failed read leaves the previous one in place.
  if (folderIcons) {
    for (const [fp, node] of flatNodes.entries()) {
      const icon = folderIcons[contentOrderKey(category, fp)];
      if (icon) node.icon = icon;
      else delete node.icon;
    }
  }
  // Image-only folders are not packs (see pruneEmptyLeafNodes): the
  // incremental writer keeps such a node while rebuilding its folder, and
  // this shared finalize is where it stops reaching students.
  pruneEmptyLeafNodes(flatNodes);
  // Rebuild tree
  for (const n of flatNodes.values()) n.items = [];
  const roots: any[] = [];
  for (const [fp, node] of flatNodes.entries()) {
    if (!fp) { roots.push(node); continue; }
    const parent = fp.includes("/") ? fp.slice(0, fp.lastIndexOf("/")) : "";
    if (flatNodes.has(parent)) {
      flatNodes.get(parent)!.items.push(node);
    } else {
      roots.push(node);
    }
  }

  const summarizeNode = (node: any): { questionCount: number; itemCount: number; packCount: number } => {
    node.items.sort(compareManifestNodes);
    if (node.items.length === 0) return node;
    const summary = node.items.reduce(
      (total: any, child: any) => {
        const childSummary = summarizeNode(child);
        return {
          questionCount: total.questionCount + (childSummary.questionCount || 0),
          itemCount: total.itemCount + (childSummary.itemCount || 0),
          packCount: total.packCount + (childSummary.packCount || 0),
          stationSummary: total.stationSummary.concat(Array.isArray(child.stationSummary) ? child.stationSummary : []),
          stationSpecialties: new Set([...total.stationSpecialties, ...(child.stationSpecialties ?? [])]),
          stationDifficulties: new Set([...total.stationDifficulties, ...(child.stationDifficulties ?? [])]),
          stationTypes: new Set([...total.stationTypes, ...(child.stationTypes ?? [])]),
          stationTimeMax: Math.max(total.stationTimeMax, child.stationTimeMax ?? 0),
        };
      },
      { questionCount: 0, itemCount: 0, packCount: 0, stationSummary: [], stationSpecialties: new Set<string>(), stationDifficulties: new Set<string>(), stationTypes: new Set<string>(), stationTimeMax: 0 }
    );
    Object.assign(node, summary);
    if (summary.stationSummary.length > 0) {
      node.stationSummary = summary.stationSummary;
      node.stationSpecialties = [...summary.stationSpecialties].sort();
      node.stationDifficulties = [...summary.stationDifficulties].sort();
      node.stationTypes = [...summary.stationTypes].sort();
      if (summary.stationTimeMax > 0) node.stationTimeMax = summary.stationTimeMax;
    }
    return summary;
  };

  applyFolderWeights(roots);
  for (const root of roots) summarizeNode(root);
  const updatedManifest = {
    type: parentType || (roots.length > 0 ? roots[0].type : "quiz"),
    items: roots.sort(compareManifestNodes),
    version: await bumpContentVersion(env),
  };
  await env.CONTENT.put(manifestKey, JSON.stringify(updatedManifest), {
    httpMetadata: { contentType: "application/json" },
  });
  await fanOutManifestToSemesters(env, category, ledger);
  await propagateContentVersion(env, updatedManifest.version, opts);
  // Any manifest change is a content change, and this is the one place every
  // publish, unpublish, rename, delete, adopt and backfill passes through.
  //
  // The tree that was just written is the authoritative answer to "what is
  // published", so it is handed to the search index here: packs the new tree no
  // longer lists have their documents deleted NOW (a withdrawn stem and snippet
  // must stop being searchable immediately), while what was ADDED only marks
  // the category stale and is indexed out of band by the hourly cron. A publish
  // therefore never waits on search and can never be failed by it - the call
  // swallows its own errors, and the version it records is what the query path
  // re-checks before serving anything.
  const publishedUids: string[] = [];
  for (const node of flatNodes.values()) {
    if (Array.isArray(node?.files) && node.files.length && node?.uid) publishedUids.push(String(node.uid));
  }
  await syncPublishedState(env, category, publishedUids, String(updatedManifest.version ?? ""), now()).catch(() => {});
  // Manifest put + version read/write: count the write-side ops so callers
  // sharing this ledger keep an honest wall.
  if (ledger) ledger.used += 6;
  return updatedManifest;
}

/**
 * Scoped subtree rebuild for the rclone-first workflow: rescan ONE folder
 * (including nested subpacks) and merge the result into the existing category
 * manifest. Unlike updateManifestIncremental — which only rescans a folder's
 * DIRECT children and silently misses nested packs — this walks the whole
 * subtree like the full rebuild, but leaves every other branch untouched.
 * Falls back to a full rebuild when no usable manifest exists yet.
 */
export async function regenerateManifestForScope(
  env: Env,
  category: string,
  scopeFolder: string,
  /** fullKey → body text for files already read this run (adopt bodies —
   *  metadata for these costs zero R2). */
  preloaded?: Map<string, string>,
  /** Shared invocation ledger — defaults to a fresh free-safe budget when
   *  the caller has none (standalone regen calls). */
  ledger?: OpLedger,
): Promise<{ manifest: any; partial: boolean; staleFolders: string[]; listingTruncated: boolean; listingNote?: string }> {
  const log = ledger ?? ledgerFrom(env);
  const reserve = opReserve(log.cap);
  const emptyResult = { manifest: null, partial: true, staleFolders: [] as string[], listingTruncated: false };
  if (!env.CONTENT) return emptyResult;
  const clean = scopeFolder.trim().replace(/^\/+|\/+$/g, "");
  // Category root (or empty scope) is just a full rebuild.
  if (!clean) {
    const report: { listingTruncated?: boolean } = {};
    const m = await regenerateManifestForCategory(env, category, log, { report });
    const staleFolders = staleManifestFolders(m);
    return { manifest: m, partial: !m || staleFolders.length > 0, staleFolders, listingTruncated: !m || !!report.listingTruncated };
  }
  if (clean.includes("..") || clean.includes("\\")) throw new Error("Invalid scope folder");
  const scopePrefix = `content-files/${category}/${clean}/`;
  const objects: any[] = [];
  let cursor: string | undefined = undefined;
  let listingComplete = false;
  // A truncated listing must NEVER prune: folders past the cap are unseen,
  // not deleted. Track it so the merge below goes upsert-only and the scope
  // marker forces another pass.
  let listingTruncated = false;
  for (let page = 0, pageCap = listingPageCap(log, reserve); page < pageCap; page++) {
    if (log.used >= log.cap - reserve) { listingTruncated = true; break; }
    log.used += 1;
    const listed: any = await env.CONTENT.list({ prefix: scopePrefix, limit: 1000, cursor });
    if (!listed || !Array.isArray(listed.objects)) { listingTruncated = true; break; }
    objects.push(...listed.objects);
    if (!listed.truncated) { listingComplete = true; break; }
    if (typeof listed.cursor !== "string" || !listed.cursor || listed.cursor === cursor) {
      listingTruncated = true;
      break;
    }
    cursor = listed.cursor;
    // See the note in regenerateManifestForCategory: `truncated` means "another
    // page follows", not "we ran out". Only stopping early counts as truncated.
  }
  if (!listingComplete) listingTruncated = true;
  if (await mergeBatchWideObjects(env, scopePrefix, objects, log, reserve)) listingTruncated = true;
  // Folder map mirrors regenerateManifestForCategory, keyed by
  // category-relative folder path — plus per-file R2 size/etag so the node
  // builder can validate its persisted metadata cache without re-downloading.
  const folders = new Map<string, { files: string[]; images: string[]; sizes: Record<string, number>; etags: Record<string, string> }>();
  for (const obj of objects) {
    const fullKey: string = obj.key;
    const rel = fullKey.slice(scopePrefix.length);
    if (!rel) continue;
    const parts = rel.split("/");
    const file = parts.pop();
    const folderPath = parts.length ? `${clean}/${parts.join("/")}` : clean;
    if (!folders.has(folderPath)) folders.set(folderPath, { files: [], images: [], sizes: {}, etags: {} });
    const f = folders.get(folderPath)!;
    if (file) {
      if (isArticleMetaFileName(file)) {
        // Sidecar metadata — merged client-side, never a content data file.
      } else if (file.toLowerCase().endsWith(".json") || file.toLowerCase().endsWith(".md") || file.toLowerCase().endsWith(".html") || file.toLowerCase().endsWith(".pdf") || file.toLowerCase().endsWith(".epub")) {
        f.files.push(file);
        if (typeof obj.size === "number") f.sizes[file] = obj.size;
        if (typeof obj.etag === "string") f.etags[file] = obj.etag;
      } else if (file.match(/\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i)) {
        f.images.push(file);
      }
    }
  }
  for (const path of [...folders.keys()]) {
    const seg = path.split("/").pop();
    if (!seg || !ASSET_FOLDERS.has(seg)) continue;
    const info = folders.get(path)!;
    const parentPath = path.slice(0, path.length - seg.length - 1);
    const parent = folders.get(parentPath);
    if (parent) parent.images.push(...info.images.map((n) => seg === "media" ? `media/${n}` : n));
    folders.delete(path);
  }
  const manifestKey = `content-manifests/${category}/manifest.json`;
  const existingObj = await env.CONTENT.get(manifestKey);
  log.used += 1;
  if (!existingObj) {
    const m = await regenerateManifestForCategory(env, category, log);
    const stale = staleManifestFolders(m);
    return { manifest: m, partial: !m || stale.length > 0, staleFolders: stale, listingTruncated: listingTruncated || !m };
  }
  let manifest: any;
  try {
    manifest = JSON.parse(await existingObj.text());
  } catch {
    const m = await regenerateManifestForCategory(env, category, log);
    const stale = staleManifestFolders(m);
    return { manifest: m, partial: !m || stale.length > 0, staleFolders: stale, listingTruncated: listingTruncated || !m };
  }
  if (!manifest || !Array.isArray(manifest.items)) {
    const m = await regenerateManifestForCategory(env, category, log);
    const stale = staleManifestFolders(m);
    return { manifest: m, partial: !m || stale.length > 0, staleFolders: stale, listingTruncated: listingTruncated || !m };
  }
  const flatNodes = new Map<string, any>();
  const collectNodes = (nodeList: any[]) => {
    for (const n of nodeList) {
      const p = n.path ? n.path.replace(/\/$/, "") : "";
      flatNodes.set(p, n);
      if (Array.isArray(n.items)) collectNodes(n.items);
    }
  };
  collectNodes(manifest.items);
  // Preserve the old metadata cache before pruning. A scoped rebuild removes
  // stale nodes from the output map, but unchanged packs still need their prior
  // fileMeta so each pass can resume instead of re-reading the same first batch.
  const previousNodes = new Map(flatNodes);
  // Drop every stale node at-or-under the scope, then insert the fresh scan.
  // Skipped when the listing truncated: unseen folders are not deleted
  // folders, and pruning them would permanently unlist live packs.
  if (!listingTruncated) {
    for (const p of [...flatNodes.keys()]) {
      if (p === clean || p.startsWith(`${clean}/`)) flatNodes.delete(p);
    }
  }
  const parentType = CATEGORY_TYPE_MAP[category] || null;
  // One metadata budget for the whole scope, sized from what the shared
  // ledger still has left: folders draw from it in sorted order, so a
  // 1000-file scope converges over runs instead of dying on the cap — and
  // folders whose files are preloaded (adopt bodies) or cached cost nothing
  // at all.
  const metaBudget: MetaBudget = { used: 0, cap: Math.min(60, Math.max(0, log.cap - log.used - reserve)) };
  const staleFolders: string[] = [];
  const scopedNodes = new Map<string, any>();
  for (const fp of [...folders.keys()].sort()) {
    const info = folders.get(fp)!;
    const built = await buildFolderNode(env, category, fp, info, { oldNode: previousNodes.get(fp), preloaded, metaBudget });
    scopedNodes.set(fp, built.node);
    if (built.stale) staleFolders.push(fp);
  }
  log.used += metaBudget.used;
  // Synthesize branch nodes for grouping folders inside the scope (ancestors
  // above the scope root are assumed present; create them too if missing so a
  // fresh upload onto a bare category still attaches).
  for (const fp of [...scopedNodes.keys()]) {
    const parts = fp.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const branchPath = parts.slice(0, depth).join("/");
      if (scopedNodes.has(branchPath) || flatNodes.has(branchPath)) continue;
      const branchType = parentType || inferTypeFromFileName(folders.get(branchPath)?.files || []) || "quiz";
      const branch = {
        uid: buildUid(branchType, parts.slice(0, depth)),
        title: folderNodeTitle(category, branchPath, parts[depth - 1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
        type: branchType,
        path: `${branchPath}/`,
        files: [],
        images: [],
        items: [],
      };
      scopedNodes.set(branchPath, branch);
    }
  }
  if (!scopedNodes.has(clean) && !flatNodes.has(clean) && objects.length === 0) {
    // Scope vanished from R2 entirely (deleted folder): stale nodes are
    // already dropped above, just persist the prune.
  } else if (!scopedNodes.has(clean) && !flatNodes.has(clean)) {
    scopedNodes.set(clean, {
      uid: buildUid(parentType || "quiz", clean.split("/")),
      title: folderNodeTitle(category, clean, clean.split("/").pop()!.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
      type: parentType || "quiz",
      path: `${clean}/`,
      files: [],
      images: [],
      items: [],
    });
  }
  for (const [fp, node] of scopedNodes.entries()) flatNodes.set(fp, node);
  const persisted = await persistManifestTree(env, category, flatNodes, log);
  // partial blocks completion (metadata still converging — re-running helps
  // because the per-file cache persists). A truncated listing does NOT block:
  // re-running lists the same head, so it can never converge that way; it is
  // reported for the operator to narrow the prefix instead.
  const partial = staleFolders.length > 0;
  return {
    manifest: persisted, partial, staleFolders, listingTruncated,
    ...(listingTruncated ? { listingNote: `listing truncated after ${objects.length} keys seen in ${clean}/ — narrow the prefix; re-running lists the same head` } : {}),
  };
}

/* Content validators live in ./content-validation.ts — a pure module with no
 * worker imports, so unit tests exercise the real implementation directly. */

/* validateContent is imported from ./content-validation.ts — see above. */
/* ── Analytics helpers ── */

/** What a caller is told when the credential it presented belongs to another
 *  cohort than the host it is asking. Deliberately the same sentence for a
 *  guest credential and a session: it is not an oracle for which cohort exists
 *  or which one the caller is in. */
export const COHORT_CREDENTIAL_REFUSED = "This credential is for a different cohort";

/** What a device is told when its renewal chain has reached the instance's
 *  horizon. One sentence, and it says what to do next. */
export const GUEST_CHAIN_EXHAUSTED_MESSAGE = "This device's guest access has expired. Ask for an invite to keep reading.";

/* ── Support tickets ─────────────────────────────────────────────────────
 *
 * Users report problems from Settings, QBank (per-question), Flashcards
 * (per-card) and the Library article reader. Submission is pre-auth (local
 * guests have no account); signed-in reporters get their account attached so
 * admins can identify them. The client generates the ticket id so its local
 * receipt merges cleanly with server status updates later.
 */

/* The accepted `source` values live in ./support-ticket-sources (TICKET_SOURCE_VALUES
 * + asTicketSource), which also carries the note on why that list is duplicated
 * and what a mismatch costs. */
export async function repointPublishedKeys(
  env: Env,
  pairs: Array<[from: string, to: string]>,
): Promise<void> {
  if (pairs.length === 0) return;
  const rel = (key: string) => {
    const cat = key.slice("content-files/".length).split("/")[0];
    const rest = key.slice(`content-files/${cat}/`.length);
    return cat && rest ? { cat, rest } : null;
  };
  // One lookup for every moved key, then one batch of UPDATEs: 2 subrequests
  // total. A per-pair SELECT+UPDATE loop would cost 2 per key on top of the
  // run's own 2 lists + 36 R2 ops and blow the 50-subrequest free cap.
  let rows: any[];
  try {
    const froms = pairs.map(([from]) => from);
    const placeholders = froms.map(() => "?").join(",");
    const res = await env.DB.prepare(
      `SELECT id, content_type, published_r2_key FROM content_objects
        WHERE published_r2_key IN (${placeholders}) AND cohort_id = ?`
    )
      .bind(...froms, cohortOf(env))
      .all<any>();
    rows = res.results || [];
  } catch (e) {
    console.error("published_r2_key re-point lookup failed:", e);
    return;
  }
  if (rows.length === 0) return;
  // Latest write wins per key; duplicates on one key re-point a single row
  // (ORDER BY updated_at would need per-key queries — the IN query returns an
  // arbitrary one of the colliding rows, and colliding published keys are
  // themselves a data error the publish clash-check prevents going forward).
  const byKey = new Map<string, any>();
  for (const row of rows) {
    if (row?.published_r2_key && !byKey.has(row.published_r2_key)) {
      byKey.set(row.published_r2_key, row);
    }
  }
  const toOf = new Map<string, string>(pairs);
  const stmts = [];
  for (const [from, row] of byKey) {
    const to = toOf.get(from);
    const toRel = to ? rel(to) : null;
    if (!to || !toRel) continue;
    // target_path follows the hybridPublish convention (no category prefix:
    // library stores the file segment, other engines store the directory).
    // Storing "qbank/cardiology" here used to make the next publish build
    // content-files/qbank/qbank/cardiology/… — a silent misplace.
    const isLibrary = row.content_type === "library";
    const targetToStore = isLibrary
      ? toRel.rest
      : toRel.rest.split("/").slice(0, -1).join("/") || null;
    stmts.push(
      env.DB.prepare(
        `UPDATE content_objects
            SET published_r2_key = ?, target_path = ?, updated_at = ?
          WHERE id = ?`
      ).bind(to, targetToStore, now(), row.id)
    );
  }
  if (stmts.length === 0) return;
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    console.error("published_r2_key re-point batch failed:", e);
  }
}

/**
 * Evict the edge entries for published content paths.
 *
 * The content route keys a cacheable response on the PATH alone — a `?v=` stamp
 * is part of the key for JSON and markdown, not for images — so a bumped
 * version changes the client's URL but not the edge key. Without an explicit
 * delete, an image replaced in place is served stale for its full TTL while the
 * client believes it is fresh: a wrong-content failure, not a slow page.
 *
 * Both the request's cohort and the default cohort are evicted, because a staff
 * write can target a cohort other than the one the request ran in. The
 * semester namespace is evicted alongside the batch-wide one: the content
 * route keys a semester reader's copy under `/c/<cohort>/s/<semester>/`, and
 * a purge that named only the bare path left a withdrawn or replaced
 * semester asset served from the edge for its full TTL. The current
 * version-stamped key goes too — that is the immutable entry students
 * actually hold for JSON/markdown, and on an unpublish this runs before the
 * manifest update bumps the stamp, so it is still the stamp they used.
 * Older stamps and range slices cannot be enumerated from here; their
 * entries are bounded by TTL and by the auth/paid checks that run before
 * every cache lookup.
 *
 * Loud on failure and never thrown: the bytes are already written, so failing
 * the write now would be worse than a stale copy. A silent purge failure is a
 * stale medical figure with no signal anywhere, which is why this logs an error
 * naming the path.
 *
 * Covers Worker-mediated writes only. An rclone upload never touches the
 * Worker, so nothing in here can purge for it — the same exposure the browser
 * cache already has when a key is replaced out of band.
 */
export async function purgeAssetEdges(
  env: Env,
  keys: readonly string[],
  cache: Pick<Cache, "delete"> | undefined = typeof caches !== "undefined" ? caches.default : undefined,
): Promise<void> {
  if (!cache) return;
  const paths = new Set<string>();
  for (const key of keys) {
    if (typeof key === "string" && key.startsWith("content-files/")) {
      paths.add(`/v1/content/${key.slice("content-files/".length)}`);
    }
  }
  if (!paths.size) return;
  const instanceDefault = (env as { COHORT_DEFAULT?: string }).COHORT_DEFAULT ?? DEFAULT_COHORT;
  const cohorts = [...new Set([cohortOf(env), instanceDefault])];
  const semester = typeof env.SEMESTER === "string" && env.SEMESTER ? env.SEMESTER : null;
  const semesters: Array<string | null> = semester ? [semester, null] : [null];
  const version = await readContentVersion(env).catch(() => null);
  for (const path of paths) {
    const variants = version ? [path, `${path}?v=${encodeURIComponent(version)}`] : [path];
    for (const cohort of cohorts) {
      for (const sem of semesters) {
        for (const variant of variants) {
          try {
            await cache.delete(canonicalCacheKey(variant, cohort, instanceDefault, sem));
          } catch (e) {
            console.error("edge purge failed — a stale copy may be served until its TTL expires:", path, e);
          }
        }
      }
    }
  }
}

/** Propagate a direct R2 content write (upload-file, multipart complete,
 *  r2-key delete) to students. Without this an overwritten pack sits behind
 *  its old ?v= stamp on immutable edge cache entries forever — the version
 *  only moves when something regenerates a manifest or bumps it, and none
 *  of the direct-write paths did either. Best-effort by design: propagation
 *  must never fail the write itself. */
export async function propagateContentWrite(env: Env, key: string): Promise<void> {
  // First, before any branch can return: a write that replaced a published
  // asset must leave the edge cache. See purgeAssetEdges.
  await purgeAssetEdges(env, [key]);
  const { regenCategory, bump } = manifestPropagationForKey(key);
  if (!regenCategory && !bump) return;
  // A manifest written or deleted as raw bytes (operator/rclone upload) changes
  // what is published without passing through the admin publish flow, so the
  // search index would not hear about a withdrawal made that way. Reconcile from
  // the manifest itself; best-effort, like everything else in here.
  const manifestCategory = /^content-manifests\/([^/]+)\/manifest\.json$/.exec(key)?.[1];
  if (manifestCategory && Object.hasOwn(CATEGORY_TYPE_MAP, manifestCategory)) {
    try {
      await resyncFromManifest(env, manifestCategory);
    } catch (e) {
      console.error("search publication resync failed:", key, e);
    }
  }
  try {
    if (regenCategory && (Object.hasOwn(CATEGORY_TYPE_MAP, regenCategory))) {
      // A single direct write only touches its own folder: the incremental
      // update is O(folder), where a full category regen per file made a
      // 1,000-file script upload pay 1,000 regens + fan-outs + pokes.
      if (key.startsWith("content-files/") && !(env as { SEMESTER?: string }).SEMESTER) {
        const rel = key.slice("content-files/".length);
        const manifest = await updateManifestIncremental(env, regenCategory, [rel]).catch(() => null);
        if (manifest) return;
      }
      const manifest = await regenerateManifestForCategory(env, regenCategory);
      if (manifest) return; // regen embeds a version bump
    }
  } catch (e) {
    console.error("content propagation regen failed:", key, e);
  }
  if (bump) {
    try {
      const version = await bumpContentVersion(env);
      await propagateContentVersion(env, version);
    } catch (e) { console.error("content propagation bump failed:", key, e); }
  }
}
