"use client";

/**
 * The content pipeline's calls: the studio's list, the editor's save and
 * publish paths, the bulk runs, and the review queue's neighbours.
 *
 * Lifted out of admin-api.ts whole and spread back into the one `adminApi`
 * object, so a caller sees exactly the API it saw before. The only edit inside
 * the block is the self-reference in `backfillContent`, which now names
 * `contentApi` - the same object, read at call time, which is what the old
 * `adminApi.` reference resolved to.
 */
import {
  AdminApiError,
  MULTIPART_PART_ATTEMPTS,
  MULTIPART_CONCURRENCY,
  MULTIPART_THRESHOLD_BYTES,
  getApiBase,
  loopBoundedRun,
  assertAdminScopeEcho,
  assertWorkspaceWrite,
  currentWorkspaceSelection,
  putBinaryWithProgress,
  req,
  scopedAdminPath,
  reqBinary,
  sleep,
} from "./transport";
import { cloudEnabled, readCloudSession } from "@/lib/osler/cloud";
import { planUpload } from "@/lib/osler/upload-limits";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import type {
  BundleImportItemResult,
  BundleImportPack,
  BundleImportResult,
  ContentObject,
  ContentType,
} from "../admin-api";

/** Fetch every content_object matching a status. The first page reveals the
 *  total; remaining pages fan out 4-at-a-time instead of walking sequentially,
 *  so a thousand-object catalog loads in ~total/4 round trips of latency. */
export async function listAllContent(status: string = "all"): Promise<ContentObject[]> {
  const limit = 100;
  const first = await req<{ items: ContentObject[]; total: number }>(`/v1/admin/content?status=${status}&page=1&limit=${limit}`);
  const all: ContentObject[] = [...(first.items || [])];
  const total = first.total || 0;
  if (all.length >= total || (first.items || []).length === 0) return all;
  const pages: number[] = [];
  for (let page = 2; all.length + pages.length * limit < total; page++) pages.push(page);
  for (let i = 0; i < pages.length; i += 4) {
    const batch = await Promise.all(
      pages.slice(i, i + 4).map((page) =>
        req<{ items: ContentObject[]; total: number | null }>(`/v1/admin/content?status=${status}&page=${page}&limit=${limit}&count=0`),
      ),
    );
    for (const res of batch) all.push(...(res.items || []));
  }
  return all;
}

export const contentApi = {
  listContent:     (status: string, q?: string, page = 1, limit = 50)  => req<{ items: ContentObject[]; total: number | null; page: number; limit: number }>(`/v1/admin/content?status=${status}${q ? `&q=${encodeURIComponent(q)}` : ""}&page=${page}&limit=${limit}`),
  listAllContent:  (status = "all") => listAllContent(status),
  getContent:      (id: string, opts?: { slot?: "draft" | "pending" | "published"; skipBinaryArtifactBody?: boolean }) => {
                        const params = new URLSearchParams();
                        if (opts?.slot) params.set("slot", opts.slot);
                        if (opts?.skipBinaryArtifactBody) params.set("skipBinaryArtifactBody", "1");
                        const qs = params.size ? `?${params.toString()}` : "";
                        return req<ContentObject>(`/v1/admin/content/${id}${qs}`);
                      },
  createContent:   (payload: { contentType: ContentType; title: string; language: string; content?: string; targetPath?: string }) =>
                                                    req<{ id: string; r2KeyBase: string; status: string }>("/v1/admin/content", "POST", payload),
  saveDraft:       (id: string, body: string, opts?: { expectedUpdatedAt?: number }) => {
                        const qs = opts?.expectedUpdatedAt !== undefined ? `?expectedUpdatedAt=${encodeURIComponent(String(opts.expectedUpdatedAt))}` : "";
                        return req<{ ok: boolean; updatedAt?: number }>(`/v1/admin/content/${id}/draft${qs}`, "PUT", body);
                      },
  submitForReview: (id: string)                  => req<{ ok: boolean; status: string; updatedAt?: number }>(`/v1/admin/content/${id}/submit`, "POST")
                                                      .then((r) => {
                                                        // A submission moves the pending badge; the
                                                        // shell listens for this and refetches.
                                                        if (typeof window !== "undefined") window.dispatchEvent(new Event("osler:admin-badges-stale"));
                                                        return r;
                                                      }),
  /** Direct publish with optional hybrid push to student-facing R2 keyspace.
   *  `targetPath` lets you choose where the content lands inside the category
   *  folder (e.g. "cardiology/acute-coronary/questions.json"). Pass `hybrid:
   *  false` to skip the student-facing copy. */
  publishDirect:   (id: string, opts?: { targetPath?: string; hybrid?: boolean; force?: boolean; silent?: boolean }) =>
                                                    req<{ ok: boolean; status: string; hybridKeys: string[]; moved?: boolean; previousKey?: string | null; publishedKey?: string; updatedAt?: number }>(`/v1/admin/content/${id}/publish`, "POST", opts ?? {}),
  /** Heal a draft that fell behind its live student file: the worker copies
   *  the published bytes into the draft slot. Discards unsaved draft edits
   *  by design — call it only from the divergence dialog. */
  syncFromLive:    (id: string, opts?: { expectedUpdatedAt?: number }) =>
                                                    req<{ ok: boolean; updatedAt: number; bytes: number }>(`/v1/admin/content/${id}/sync-from-live`, "POST", opts ?? {}),
  unpublish:       (id: string)                  => req<{ ok: boolean; status: string }>(`/v1/admin/content/${id}/unpublish`, "POST"),
  /** Re-upload an offline-edited bundle: updates matched packs, creates the
   *  rest. Validates before writing; dryRun previews match + validation. */
  importPacks:     (packs: BundleImportPack[], opts?: { validateFirst?: boolean; dryRun?: boolean }) =>
                                                     req<BundleImportResult>("/v1/admin/content/import", "POST", { packs, validateFirst: opts?.validateFirst, dryRun: opts?.dryRun }),
  deleteContent:   (id: string)                  => req<{ ok: boolean }>(`/v1/admin/content/${id}`, "DELETE"),

  /** Validate a content_object's draft (or supplied body) against the schema. */
  validateContent: (id: string, body?: string)   => req<{ errors: string[] }>(`/v1/admin/content/${id}/validate`, "POST", body ? { body } : {}),
  /** Validate arbitrary content+body without a content_object. */
  validateStandalone: (contentType: ContentType, body: string) =>
                                                    req<{ errors: string[] }>(`/v1/admin/content/validate`, "POST", { contentType, body }),

  /** Raw R2 file upload — same endpoint used by scripts/upload-content-to-r2.js.
   *  `key` is the full R2 key (e.g. "content-files/library/cardiology/asthma.md").
   *  `body` is either text or a data URI ("data:image/png;base64,...") for
   *  binary assets. */
  uploadFile:      (key: string, body: string)   => req<{ ok: boolean; key: string }>("/v1/admin/content/upload-file", "POST", { key, body }),

  /** Queue the manual announcement as a push event too (the in-app
   *  copy lives in R2; the server resolves a targeted username). */
  announcementPush: (entry: { id: string; title: string; titleAr?: string; body: string; bodyAr?: string; targetUsername?: string }) =>
    req<{ ok: boolean; queued: boolean }>("/v1/admin/notifications/push", "POST", entry),

  /** Upload a file, choosing the transport by size.
   *
   *  Small files keep the original single-request JSON path — one round trip,
   *  no part bookkeeping. Larger files switch to R2 multipart, because the
   *  single-request path base64-encodes the whole file into one JSON body: that
   *  inflates it by a third, the server caps it at 30 MB, and the platform
   *  caps the request at 100 MB, so a 100 MB upload was rejected outright
   *  rather than merely slow.
   *
   *  `smallBody` lets a caller supply the text/data-URI form it already knows
   *  how to produce, so the sub-threshold path keeps its existing encoding
   *  exactly. `onProgress` receives 0–1 across the whole file. */
  uploadFileSmart: async (
    key: string,
    file: Blob,
    opts: { onProgress?: (fraction: number) => void; smallBody?: string } = {},
  ) => {
    // The whole upload — init, parts, complete — is bound to the
    // workspace on screen when it started. Parts bypass `req`, so the
    // workspace-less refusal is asserted here and again per part.
    const selection = currentWorkspaceSelection();
    assertWorkspaceWrite("/v1/admin/content/upload-file", "POST", selection);
    const enabled = await cloudEnabled();
    if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");

    // Decide before the first byte leaves: too big for the instance is refused
    // here with both numbers, rather than after every part has been uploaded
    // and `complete` says no.
    const plan = planUpload(file.size, { threshold: MULTIPART_THRESHOLD_BYTES });

    if (plan.path === "single") {
      const body = opts.smallBody ?? await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error("Could not read file"));
        reader.readAsDataURL(file);
      });
      return req<{ ok: boolean; key: string }>("/v1/admin/content/upload-file", "POST", { key, body }, undefined, selection);
    }

    const base = await getApiBase();
    const session = readCloudSession();
    const auth: Record<string, string> = session?.token ? { authorization: `Bearer ${session.token}` } : {};
    // The part size is no longer decided here: planUpload clamps the server's
    // request into the floor and ceiling it will accept, so a malformed init
    // (partBytes 0, negative, or above the per-part maximum) cannot produce a
    // part size of zero - Math.ceil(size/0) is Infinity and the upload loop
    // never terminates.
    // Crash-resume ledger (localStorage, NOT the storage singleton: this is
    // ephemeral operational state — part etags for an in-flight upload — that
    // must survive the exact event (tab crash) the singleton's in-memory
    // cache does not. Entries carry the key+size they belong to, expire with
    // the server's 24h MPU sweep, and are deleted on complete/abort, so a
    // stale entry can only ever cause a cheap status probe, never a bad write.
    // The ledger is keyed on key+size+lastModified: same key and same byte
    // size but different bytes (edited file re-uploaded after a crash) must
    // NOT resume parts staged from the old content — complete would assemble a
    // corrupt file from mixed generations. File inputs carry lastModified; a
    // bare Blob has none and keeps the old keying (documented limitation).
    const fileMod = (file as File).lastModified ?? 0;
    const resumeKey = `osler-mpu-resume:${key}:${file.size}:${fileMod}`;
    // One-time migration: entries written before lastModified joined the key
    // (`…:${key}:${size}`) are never read again. Remove them best-effort so a
    // machine that crashed many uploads does not accumulate dead entries.
    try {
      const oldPrefix = `osler-mpu-resume:${key}:${file.size}:`;
      const dead: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("osler-mpu-resume:") && k !== resumeKey && (k === `osler-mpu-resume:${key}:${file.size}` || k.startsWith(oldPrefix))) dead.push(k);
      }
      for (const k of dead) removeLocal(k);
    } catch {}
    const resumeStore = {
      load: (): { uploadId: string; partSize: number; etags: Record<string, string> } | null => {
        try {
          const raw = readLocal(resumeKey);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed.uploadId !== "string" || typeof parsed.partSize !== "number") return null;
          return { uploadId: parsed.uploadId, partSize: parsed.partSize, etags: parsed.etags ?? {} };
        } catch {
          return null;
        }
      },
      save: (s: { uploadId: string; partSize: number; etags: Record<string, string> }) => {
        writeLocal(resumeKey, JSON.stringify(s));
      },
      clear: () => {
        removeLocal(resumeKey);
      },
    };
    let uploadId: string;
    let partSize: number;
    const parts: { partNumber: number; etag: string }[] = [];
    const done = new Set<number>();
    let sentBytes = 0;
    // Resume probe: a previous attempt at this exact key+size may have staged
    // parts before dying. The server is the source of truth for WHAT staged
    // (D1 part rows); the local ledger is the source of truth for the etags
    // `complete` requires (R2 exposes no listParts). A part resumes only when
    // BOTH agree — anything else is re-uploaded (idempotent overwrite).
    const resumed = resumeStore.load();
    if (resumed) {
      try {
        const status = await req<{ ok: boolean; declaredSize: number; partBytes: number; parts: Array<{ partNumber: number; size: number }> }>(
          `/v1/admin/content/upload-multipart/status?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(resumed.uploadId)}`,
          "GET", undefined, undefined, selection,
        );
        if (status.declaredSize === file.size && status.partBytes === resumed.partSize) {
          uploadId = resumed.uploadId;
          partSize = resumed.partSize;
          for (const p of status.parts) {
            const etag = resumed.etags[String(p.partNumber)];
            if (etag) {
              parts.push({ partNumber: p.partNumber, etag });
              done.add(p.partNumber - 1);
              sentBytes += p.size;
            }
          }
        } else {
          throw new Error("stale resume state");
        }
      } catch {
        // Unknown/expired upload or mismatched state: release the stale
        // server-side upload (if any) so it does not linger to the 24h
        // cron sweep, then fall through to fresh.
        if (resumed) {
          await req("/v1/admin/content/upload-multipart/abort", "POST", { key, uploadId: resumed.uploadId }, undefined, selection).catch(() => {});
        }
        resumeStore.clear();
        const init = await req<{ uploadId: string; partBytes?: number; minPartBytes?: number }>(
          "/v1/admin/content/upload-multipart", "POST", { key, size: file.size }, undefined, selection,
        );
        uploadId = init.uploadId;
        partSize = plan.partSize;
      }
    } else {
      const init = await req<{ uploadId: string; partBytes?: number; minPartBytes?: number }>(
        "/v1/admin/content/upload-multipart", "POST", { key, size: file.size }, undefined, selection,
      );
      uploadId = init.uploadId;
      partSize = plan.partSize;
    }
    const etags: Record<string, string> = {};
    for (const p of parts) etags[String(p.partNumber)] = p.etag;
    resumeStore.save({ uploadId, partSize, etags });
    const partCount = Math.max(1, Math.ceil(file.size / partSize));
    let next = 0;

    const uploadPart = async (index: number): Promise<{ partNumber: number; etag: string }> => {
      const partNumber = index + 1;
      const start = index * partSize;
      const end = Math.min(start + partSize, file.size);
      const chunk = file.slice(start, end);
      assertWorkspaceWrite("/v1/admin/content/upload-multipart/part", "PUT", selection);
      const url = `${base}${scopedAdminPath(`/v1/admin/content/upload-multipart/part?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`, selection, "PUT")}`;
      let lastError: unknown;
      for (let attempt = 1; attempt <= MULTIPART_PART_ATTEMPTS; attempt++) {
        try {
          // R2 returns the part's etag, which `complete` requires — a part
          // cannot be acknowledged without it. Validated HERE, not at
          // complete time: an etag-less 200 would otherwise upload every
          // remaining part before R2 rejected the completion.
          const res = await putBinaryWithProgress<{ partNumber: number; etag: string }>(
            url, chunk, { ...auth, "content-type": "application/octet-stream" }, undefined, selection,
          );
          if (typeof res?.etag !== "string" || !res.etag) {
            throw new AdminApiError(500, `Part ${partNumber} uploaded but returned no etag`);
          }
          return res;
        } catch (err) {
          lastError = err;
          const status = err instanceof AdminApiError ? err.status : 0;
          // A 4xx (other than 429) is a verdict, not a blip: the part will
          // never succeed, so retrying it three times only burns upload
          // budget and delays the real error surfacing. 5xx, 429 and network
          // failures ride the backoff below.
          const retryable = status === 0 || status === 429 || status >= 500;
          if (!retryable || attempt === MULTIPART_PART_ATTEMPTS) throw err;
          if (attempt < MULTIPART_PART_ATTEMPTS) await sleep(400 * attempt);
        }
      }
      throw lastError;
    };

    try {
      await Promise.all(Array.from({ length: Math.min(MULTIPART_CONCURRENCY, partCount) }, async () => {
        while (true) {
          const index = next++;
          if (index >= partCount) return;
          if (done.has(index)) {
            opts.onProgress?.(Math.min(1, sentBytes / file.size));
            continue;
          }
          const start = index * partSize;
          const end = Math.min(start + partSize, file.size);
          const res = await uploadPart(index);
          parts.push(res);
          etags[String(res.partNumber)] = res.etag;
          resumeStore.save({ uploadId, partSize, etags });
          sentBytes += end - start;
          opts.onProgress?.(Math.min(1, sentBytes / file.size));
        }
      }));
    } catch (err) {
      // Do NOT abort here: staged parts are durable and resume-able (see
      // above), and aborting a 200 MB upload over one blip is exactly the
      // failure mode resume exists to prevent. The ledger entry lets the
      // next attempt continue where this one stopped. Abort only on
      // verdict errors (non-retryable 4xx), where retry could never succeed.
      const status = err instanceof AdminApiError ? err.status : 0;
      const verdict = status !== 0 && status !== 429 && status < 500;
      if (verdict) {
        await req("/v1/admin/content/upload-multipart/abort", "POST", { key, uploadId }, undefined, selection).catch(() => {});
        resumeStore.clear();
      }
      throw err;
    }

    await req("/v1/admin/content/upload-multipart/complete", "POST", { key, uploadId, parts }, undefined, selection);
    resumeStore.clear();
    opts.onProgress?.(1);
    return { ok: true, key };
  },

  /** List raw R2 keys under a prefix: content-files/ (default), content-staging/, or content/ (managed draft bases, for the bundle image pass). */
  listR2Keys:      (prefix: string, cursor?: string, scope?: "content-files" | "content-staging" | "content") =>
                                                    req<{ items: Array<{ key: string; size: number; uploaded: string | null }>; cursor: string | null }>(`/v1/admin/content/r2-keys?prefix=${encodeURIComponent(prefix)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}${scope && scope !== "content-files" ? `&scope=${scope}` : ""}`),
  /** Duplicate check for the folder-upload preview: send the exact candidate
   *  paths, get back only which of them already exist in staging/published.
   *  Staff-scoped (canAuthor), unlike the instance-only r2-keys listing, and
   *  it never enumerates sibling files to the caller. */
  checkUploadDuplicates: (destination: string, paths: string[]) =>
    req<{ ok: boolean; staged: string[]; published: string[]; truncated: boolean }>(
      "/v1/admin/content/upload-duplicates",
      "POST",
      { destination, paths },
    ),
  /** Delete an R2 key (content-files/, content-staging/ and content-manifests/ allowed). */
  deleteR2Key:     (key: string)                 => req<{ ok: boolean }>(`/v1/admin/content/r2-key?key=${encodeURIComponent(key)}`, "DELETE"),
  /** Move staged keys (content-staging/) into content-files/ so students can
   *  see them, then rebuild manifests for the affected categories. The worker
   *  bounds each run (free-plan subrequest cap) and reports the remainder —
   *  loop until `complete` for large staged folders. */
  publishStaged:   (keys: string[], opts?: { deferManifest?: boolean }) => req<{ ok: boolean; published: string[]; remaining: number; complete: boolean; failed: number; failedKeys?: string[]; skippedKeys?: string[]; manifestStale?: boolean }>("/v1/admin/content/publish-staged", "POST", { keys, deferManifest: opts?.deferManifest === true }),
  /** Delete staged keys (content-staging/) without publishing them. Bounded
   *  per run — loop until `complete`. */
  discardStaged:   (keys: string[])            => req<{ ok: boolean; deleted: number; remaining: number; complete: boolean }>("/v1/admin/content/discard-staged", "POST", { keys }),
  /** Fetch the raw body of an R2 key (content-files/, content-staging/ or
   *  content-manifests/). Admin only — used to preview/edit staged files
   *  that aren't yet served by the public /v1/content/* endpoint. */
  getR2Content:    (key: string)                 => req<{ body: string; contentType: string }>(`/v1/admin/content/r2-content?key=${encodeURIComponent(key)}`),
  /** Fetch an R2 key's bytes as a Blob (uses the worker's `?raw=1` path so
   *  binary assets like staged images preview correctly instead of being
   *  decoded to corrupt text). Admin only. */
  getR2Binary:     (key: string)                 => reqBinary(`/v1/admin/content/r2-content?key=${encodeURIComponent(key)}&raw=1`),
  /** Rename (move) an R2 key inside content-files/. */
  renameR2Key:     (from: string, to: string)    => req<{ ok: boolean; from: string; to: string; manifestStale?: boolean }>("/v1/admin/content/r2-rename", "POST", { from, to }),
  /** Recursively move every key under a content-files/ (and content-staging/)
   *  prefix to a new path (same category), then regenerate the manifest.
   *  `from`/`to` are the folder prefix without the keyspace, e.g.
   *  "library/cardiology" → "library/cardio". The worker bounds each run to
   *  fit the free-plan subrequest cap, so the helper loops until complete. */
  renameR2Folder:  async (from: string, to: string) => {
    const { total, runs, remaining, complete, manifestStale, skippedLongKeys } = await loopBoundedRun(
      () => req<{ ok: boolean; moved: number; remaining: number; complete: boolean; manifestStale?: boolean; skippedLongKeys?: number }>("/v1/admin/content/r2-rename-prefix", "POST", { from, to }),
      (r) => r.moved
    );
    return { ok: true, moved: total, runs, remaining, complete, manifestStale, skippedLongKeys };
  },
  /** Recursively delete every key under a content-files/ (and content-staging/)
   *  prefix, then regenerate the category manifest. `prefix` is the folder
   *  path without the keyspace, e.g. "library/cardiology". The worker bounds
   *  each run to fit the free-plan subrequest cap, so the helper loops until
   *  complete. */
  deleteR2Folder:  async (prefix: string) => {
    const { total, runs, remaining, complete, manifestStale, skippedLongKeys } = await loopBoundedRun(
      () => req<{ ok: boolean; deleted: number; remaining: number; complete: boolean; manifestStale?: boolean; skippedLongKeys?: number }>("/v1/admin/content/r2-delete-prefix", "POST", { prefix }),
      (r) => r.deleted
    );
    return { ok: true, deleted: total, runs, remaining, complete, manifestStale, skippedLongKeys };
  },
  /** Create an "empty folder" by writing a `.keep` placeholder. */
  createR2Folder:  (path: string)                => req<{ ok: boolean; key: string }>("/v1/admin/content/r2-folder", "POST", { path }),
  /** Rebuild the manifest for one category (or "all"). Pass prefix for a
   *  folder-scoped rebuild (rclone-first workflow), e.g.
   *  "content-files/qbank/cardio/". Admin only. */
  regenerateManifest: (category: string, prefix?: string) => req<{ ok: boolean; results?: Record<string, string>; details?: Record<string, { status: "complete" | "partial" | "incomplete" | "error"; staleFolderCount: number; staleFolders: string[] }>; scope?: string; category?: string; result?: unknown; partial?: boolean; listingTruncated?: boolean; staleFolderCount?: number; staleFolders?: string[] }>("/v1/admin/content/regenerate-manifest", "POST", prefix ? { prefix } : { category }),

  /** Read-only preflight for the rclone-first workflow: confirms what an
   *  out-of-band upload landed before backfill. Admin only. */
  verifyPrefix: (prefix: string) => req<{ ok: boolean; scope: string; category: string; keys: number; dataFiles: number; imageFiles: number; adopted: number | null; truncated: boolean; sample: string[] }>("/v1/admin/content/verify-prefix", "POST", { prefix }),

  /** One-shot rclone-first import: verify-list + adopt + folder manifest in a
   *  single bounded run. Re-call until `complete`. Admin only. */
  adoptFolder: (prefix: string, limit?: number, cursor?: string) => req<{ ok: boolean; scope: string; category: string; nextCursor?: string; verified: { keys: number; dataFiles: number; imageFiles: number; truncated: boolean }; backfilled: number; errors: string[]; manifest: unknown; manifestPartial?: boolean; complete: boolean; remaining: number }>("/v1/admin/content/adopt-folder", "POST", { prefix, limit, cursor }),

  /** Auto-looping one-shot adopt: keeps calling adopt-folder until complete
   *  (or maxRuns / cancel). The single-button path — verify, adopt and
   *  manifest happen server-side per run, so one client call usually finishes
   *  a folder. Admin only. */
  adoptFolderAuto: async (
    prefix: string,
    opts?: { limit?: number; maxRuns?: number; onProgress?: (s: { runs: number; backfilled: number; complete: boolean }) => void; shouldCancel?: () => boolean },
  ) => {
    // The cap is a backstop against a server that never reports complete, not a
    // budget: each run is one HTTP round trip, and a Workers Free instance
    // needs far more passes than a paid one for the same folder.
    const maxRuns = Math.min(500, Math.max(1, opts?.maxRuns ?? 200));
    let backfilled = 0;
    let runs = 0;
    let cursor: string | undefined = undefined;
    // No-progress guard: a run that adopts nothing AND changes nothing must
    // not spin to maxRuns (e.g. a file that errors every time still counts
    // as examined — errors surface per run — but zero movement twice in a
    // row means stuck, so stop and report incomplete).
    let stalled = 0;
    let verified: { keys: number; dataFiles: number; imageFiles: number; truncated: boolean } | null = null;
    // The worker reports per-file problems (an unreadable pack, a working copy
    // missing images past the adopt limit). Dropping them meant a successful
    // import could hide a half-copied pack — the operator has no other way to
    // see it, so the toast is the only place it can surface.
    const errors: string[] = [];
    for (; runs < maxRuns; runs++) {
      if (opts?.shouldCancel?.()) break;
      const r = await req<{ ok: boolean; backfilled: number; complete: boolean; nextCursor?: string; manifestPartial?: boolean; manifestListingTruncated?: boolean; errors?: string[]; verified: { keys: number; dataFiles: number; imageFiles: number; truncated: boolean } }>("/v1/admin/content/adopt-folder", "POST", { prefix, limit: opts?.limit ?? 20, cursor });
      backfilled += r.backfilled;
      verified = r.verified;
      if (r.errors?.length) errors.push(...r.errors);
      // Truncated listing with nothing converging never improves by
      // re-running (same head every time): stop instead of 200 runs.
      if (r.backfilled === 0 && r.manifestListingTruncated && !r.manifestPartial && !r.nextCursor) break;
      if (r.backfilled === 0 && !r.manifestPartial && r.nextCursor === cursor) stalled += 1;
      else stalled = 0;
      cursor = r.nextCursor;
      opts?.onProgress?.({ runs: runs + 1, backfilled, complete: r.complete });
      if (r.complete) return { ok: true, backfilled, runs: runs + 1, complete: true as const, verified, errors };
      if (stalled >= 2) break;
      await new Promise((res) => setTimeout(res, 300));
    }
    return { ok: true, backfilled, runs, complete: false as const, verified, errors };
  },

  /** Server-side folder copy (`rclone copy` equivalent): duplicates every key
   *  under one content-files/ folder to another without client bandwidth.
   *  Copies are loose files — run backfill/adopt on the destination after.
   *  Loops on the server cursor until complete. Admin only. */
  copyR2Folder: async (from: string, to: string, shouldCancel?: () => boolean) => {
    let copied = 0;
    let skippedLongKeys = 0;
    let runs = 0;
    let cursor: string | undefined = undefined;
    let manifestStale = false;
    // Backstop only — a free-plan run copies a few keys, a paid one 40.
    for (let run = 0; run < 400; run++) {
      if (shouldCancel?.()) return { ok: true, copied, skippedLongKeys, runs, complete: false as const, manifestStale, cancelled: true as const };
      const r = await req<{ ok: boolean; copied: number; skippedLongKeys?: number; complete: boolean; cursor?: string; manifestStale?: boolean }>("/v1/admin/content/copy-prefix", "POST", { from, to, limit: 40, cursor });
      copied += r.copied;
      skippedLongKeys += r.skippedLongKeys ?? 0;
      runs += 1;
      if (r.manifestStale) manifestStale = true;
      if (r.complete) return { ok: true, copied, skippedLongKeys, runs, complete: true as const, manifestStale, cancelled: false as const };
      // A run that copied AND skipped nothing while claiming work remains is
      // stuck, not slow — resuming from the top would spin until the backstop.
      // Skip-only runs still advance the cursor past the over-long keys.
      if (r.copied === 0 && (r.skippedLongKeys ?? 0) === 0 && run > 2) return { ok: true, copied, skippedLongKeys, runs, complete: false as const, manifestStale, cancelled: false as const };
      cursor = r.cursor;
      await new Promise((res) => setTimeout(res, 300));
    }
    return { ok: true, copied, skippedLongKeys, runs, complete: false as const, manifestStale, cancelled: false as const };
  },

  /** Sweep orphaned managed R2 objects (content/<type>/<uuid>/ keys with no
   *  content_objects row — debris from failed backfill runs). Bounded per
   *  invocation; loops until complete. Returns total deleted + remaining. */
  gcOrphans:       async (opts?: { shouldCancel?: () => boolean; onProgress?: (p: { runs: number; deleted: number }) => void }) => {
    let deleted = 0;
    let runs = 0;
    for (;;) {
      if (opts?.shouldCancel?.()) return { ok: true, deleted, runs, remaining: 0, cancelled: true as const };
      const r = await req<{ ok: boolean; scanned: number; deleted: number; remaining: number; complete: boolean }>("/v1/admin/content/gc-orphans", "POST");
      deleted += r.deleted;
      runs += 1;
      opts?.onProgress?.({ runs, deleted });
      // Already-deleted orphans vanish from the listing, so a run that
      // deletes nothing while claiming work remains is stuck, not slow.
      if (r.complete) return { ok: true, deleted, runs, remaining: 0, cancelled: false as const };
      if (r.deleted === 0 && runs >= 3) return { ok: true, deleted, runs, remaining: r.remaining, cancelled: false as const };
      if (runs >= 200) return { ok: true, deleted, runs, remaining: r.remaining, cancelled: false as const };
      // Same pacing as the other auto-loopers: without it this fired requests
      // as fast as round-trips allowed, and 200 of them is a rate-limit
      // problem rather than a cleanup.
      await new Promise((res) => setTimeout(res, 300));
    }
  },

  /** Look up the content_object (if any) that publishes to the given R2 key
   *  inside content-files/. Returns { found: false } if the key is loose. */
  lookupByR2Key:   (key: string)                 => req<{ found: boolean; object?: ContentObject }>(`/v1/admin/content/by-r2-key?key=${encodeURIComponent(key)}`),

  /** Promote a loose content-files/.../file.json (or .md) into a managed
   *  content_object. Returns the new (or existing) object id. Idempotent —
   *  calling adopt() twice on the same key returns the same id. */
  adoptR2Key:      (key: string, opts?: { contentType?: ContentType; title?: string; language?: string }) =>
                                                    req<{ id: string; r2KeyBase: string; status: string; adopted: boolean; alreadyExisted: boolean }>("/v1/admin/content/adopt", "POST", { key, ...opts }),

  /** Upload a binary or text asset scoped directly to a content object. */
  uploadAsset: async (id: string, path: string, body: Blob | File | string, contentType?: string) => {
    const selection = currentWorkspaceSelection();
    assertWorkspaceWrite(`/v1/admin/content/${id}/asset`, "PUT", selection);
    const enabled = await cloudEnabled();
    if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
    const base = await getApiBase();
    const session = readCloudSession();
    const headers: Record<string, string> = {};
    if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
    if (contentType) headers["content-type"] = contentType;
    else if (typeof body !== "string" && (body as any).type) headers["content-type"] = (body as any).type;
    const res = await fetch(`${base}${scopedAdminPath(`/v1/admin/content/${id}/asset?path=${encodeURIComponent(path)}`, selection, "PUT")}`, {
      method: "PUT",
      headers,
      body,
    });
    const data = (await res.json().catch(() => ({}))) as { ok: boolean; key: string; relPath: string; error?: string };
    assertAdminScopeEcho(res.headers.get("x-osler-cohort"), selection);
    if (!res.ok) throw new AdminApiError(res.status, data.error ?? "Asset upload failed");
    return data;
  },

  /** Fetch a draft asset associated with a content object as a Blob. */
  getAssetBlob:    (id: string, path: string) => reqBinary(`/v1/admin/content/${id}/asset?path=${encodeURIComponent(path)}`),

  /** Upload a binary asset with upload-progress callbacks (XHR — fetch has
   *  no upload-progress API). Used for large files such as R2-hosted videos
   *  where a stuck-at-0% button would otherwise look broken. Same endpoint
   *  and auth as `uploadAsset`; `onProgress` receives 0–1 fractions. */
  uploadAssetProgress: (id: string, path: string, file: Blob, contentType?: string, onProgress?: (fraction: number) => void) => {
    const selection = currentWorkspaceSelection();
    assertWorkspaceWrite(`/v1/admin/content/${id}/asset`, "PUT", selection);
    return (async () => {
      const enabled = await cloudEnabled();
      if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
      const base = await getApiBase();
      const session = readCloudSession();
      const url = `${base}${scopedAdminPath(`/v1/admin/content/${id}/asset?path=${encodeURIComponent(path)}`, selection, "PUT")}`;
      return new Promise<{ ok: boolean; key: string; relPath: string }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("PUT", url);
        if (session?.token) xhr.setRequestHeader("authorization", `Bearer ${session.token}`);
        if (contentType) xhr.setRequestHeader("content-type", contentType);
        else if ((file as File).type) xhr.setRequestHeader("content-type", (file as File).type);
        if (onProgress && xhr.upload) {
          xhr.upload.onprogress = (e) => {
            if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
          };
        }
        xhr.onload = () => {
          try {
            assertAdminScopeEcho(xhr.getResponseHeader("x-osler-cohort"), selection);
            const data = JSON.parse(xhr.responseText ?? "{}") as { ok: boolean; key: string; relPath: string; error?: string };
            if (xhr.status >= 200 && xhr.status < 300) resolve(data);
            else reject(new AdminApiError(xhr.status, data.error ?? "Asset upload failed"));
          } catch (err) {
            reject(err instanceof AdminApiError ? err : new AdminApiError(xhr.status || 500, "Asset upload failed"));
          }
        };
        xhr.onerror = () => reject(new AdminApiError(500, "Asset upload failed"));
        xhr.onabort = () => reject(new AdminApiError(500, "Asset upload cancelled"));
        xhr.send(file);
      });
    })();
  },

  /** Batch backfill raw files to managed content_objects. Omit `prefix` for a
   *  whole-bucket run; pass a `content-files/<cat>/…/` prefix to adopt one
   *  folder at a time. The worker bounds each run, so callers loop until
   *  `complete`. Admin only (bulk path — content_admin is refused server-side). */
  backfillContent: (args?: { prefix?: string; limit?: number }) => req<{ ok: boolean; backfilled: number; existing: number; scanned: number; total: number; errors: string[]; complete: boolean; remaining: number; scope: string | null }>("/v1/admin/content/backfill", "POST", args ?? {}),

  /** Auto-looping backfill for the rclone-first workflow: verify → backfill
   *  until complete (or maxRuns / cancel). Reports per-run progress via
   *  onProgress so the UI can render a real progress bar instead of a
   *  toast-only fire-and-forget. Transient 5xx/429/network failures retry
   *  with backoff instead of failing the whole sweep. Admin only. */
  backfillFolderAuto: async (
    prefix: string,
    opts?: { limit?: number; maxRuns?: number; onProgress?: (s: { runs: number; backfilled: number; complete: boolean }) => void; shouldCancel?: () => boolean },
  ) => {
    // Same backstop-not-budget cap as adoptFolderAuto: a free-plan instance
    // adopts a handful of packs per run where a paid plan adopts 40.
    const maxRuns = Math.min(500, Math.max(1, opts?.maxRuns ?? 200));
    let backfilled = 0;
    let runs = 0;
    // Per-file problems the server reported. Dropping them meant a successful
    // sweep could hide half-adopted packs — the toast is the only place an
    // operator will ever see them (same shape as adoptFolderAuto).
    const errors: string[] = [];
    for (; runs < maxRuns; runs++) {
      if (opts?.shouldCancel?.()) break;
      let lastErr: unknown = null;
      let done = false;
      for (let attempt = 1; attempt <= 3 && !done; attempt++) {
        try {
          const r = await contentApi.backfillContent({ prefix, limit: opts?.limit ?? 20 });
          backfilled += r.backfilled;
          if (r.errors?.length) errors.push(...r.errors);
          opts?.onProgress?.({ runs: runs + 1, backfilled, complete: r.complete });
          if (r.complete) return { ok: true, backfilled, runs: runs + 1, complete: true as const, errors };
          done = true;
        } catch (err) {
          lastErr = err;
          const status = err instanceof AdminApiError ? err.status : 0;
          const retryable = status === 0 || status === 429 || status >= 500;
          if (!retryable || attempt === 3) throw err;
          await new Promise((res) => setTimeout(res, 400 * attempt));
        }
      }
      if (!done && lastErr) throw lastErr;
      await new Promise((res) => setTimeout(res, 300));
    }
    return { ok: true, backfilled, runs, complete: false as const, errors };
  },
};
