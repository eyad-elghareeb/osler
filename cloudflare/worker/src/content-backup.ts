// Keep a second copy of the content bucket.
//
// D1 has Time Travel and can be exported; the content bucket has neither. It
// holds every pack, every PDF and every image, and nothing else holds a copy —
// so losing it is not a bad afternoon, it is the instance. This module copies
// it, object by object, into a bucket the owner names, and records a manifest
// with the size and sha256 of everything it copied so the copy can be checked
// rather than assumed.
//
// It runs inside the Worker rather than on the owner's laptop: Cloudflare to
// Cloudflare, no data through a home connection, and no dependency on a machine
// being awake at the moment the backup is due.
//
// Work is chunked because a Worker request has a subrequest budget. One chunk
// lists one page, copies each object and returns a cursor; the caller repeats
// until `done`. The manifest is rewritten per chunk, which is quadratic in the
// number of chunks and entirely fine at the size of a question bank — a
// thousand objects is twenty-five rewrites of a small JSON document.

export const CONTENT_BACKUP_PREFIX = "content-backup/";

export type BackupRefusal = "no_content_bucket" | "no_backup_bucket" | "missing_manifest" | "run_not_found" | "cohort_mismatch" | "verification_requires_paging" | "invalid_cursor";
const VERIFY_PAGE_MAX = 128;

export interface ContentBackupEntry {
  key: string;
  size: number;
  sha256: string;
  at: number;
}

export interface ContentBackupManifest {
  runId: string;
  /** The cohort this backup was taken on. Absent on a manifest written before
   *  cohorts existed, which is read as the default cohort — the only cohort
   *  such a backup can have come from.
   *
   *  This is the difference between "a copy of the instance" and "a copy of one
   *  batch": the content bucket is prefixed per cohort, and the prefix is
   *  stripped on the way in, so a manifest is full of unprefixed keys that mean
   *  a different thing on every host. Restoring one on the wrong host writes
   *  that batch's tree over this one's, silently. */
  cohort: string;
  startedAt: number;
  finishedAt: number | null;
  /** True once the listing has been walked to its end. */
  complete: boolean;
  cursor: string | null;
  objects: number;
  bytes: number;
  entries: ContentBackupEntry[];
}

const manifestKey = (runId: string) => `${CONTENT_BACKUP_PREFIX}${runId}/manifest.json`;

/** The cohort this request's content bucket belongs to. A request that never
 *  went through withCohort() (a test, the cron) is the default cohort. */
function cohortOf(env: any): string {
  const id = typeof env?.COHORT === "string" ? env.COHORT.trim() : "";
  return id || "default";
}

/**
 * Whether this manifest may be restored into this request's cohort.
 *
 * A manifest written before the field existed is the default cohort's, which is
 * the only cohort it can have come from. Everything else has to match exactly:
 * "close enough" here means writing one batch's packs over another's.
 */
function cohortRefusal(manifest: ContentBackupManifest, env: any): { ok: false; reason: BackupRefusal; message: string } | null {
  const recorded = typeof manifest.cohort === "string" && manifest.cohort.trim() ? manifest.cohort.trim() : "default";
  if (recorded === cohortOf(env)) return null;
  return { ok: false, reason: "cohort_mismatch", message: refusalMessage("cohort_mismatch") };
}

function bucketPair(env: any): { content: R2Bucket; backup: R2Bucket } | { refusal: BackupRefusal } {
  if (!env?.CONTENT) return { refusal: "no_content_bucket" };
  if (!env?.CONTENT_BACKUP) return { refusal: "no_backup_bucket" };
  return { content: env.CONTENT, backup: env.CONTENT_BACKUP };
}

/** Why a backup cannot run, in words an admin can act on. */
export function refusalMessage(reason: BackupRefusal): string {
  switch (reason) {
    case "no_content_bucket":
      return "This instance has no content bucket bound, so there is nothing to back up.";
    case "no_backup_bucket":
      return "No backup bucket is bound, so content has no second copy. Create one with `npx wrangler r2 bucket create osler-content-backup`, then add the [[r2_buckets]] block with binding = \"CONTENT_BACKUP\" to cloudflare/worker/wrangler.toml and redeploy.";
    case "missing_manifest":
      return "That backup has no manifest, so it cannot be verified. Start a new one.";
    case "run_not_found":
      return "That backup run is not in the backup bucket.";
    case "verification_requires_paging":
      return "This backup has too many objects to verify in one call. Use a client that verifies in pages.";
    case "invalid_cursor":
      return "The verification cursor is invalid. Restart verification from the first page.";
    case "cohort_mismatch":
      return "That backup was taken on a different cohort. Restoring it here would write one batch's content over another's, so it is refused: open the admin panel on the host it was taken on, or restore it into an instance that has no cohorts.";
  }
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function readManifest(backup: R2Bucket, runId: string): Promise<ContentBackupManifest | null> {
  const object = await backup.get(manifestKey(runId));
  if (!object) return null;
  try {
    const parsed = JSON.parse(await object.text()) as ContentBackupManifest;
    return { ...parsed, entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
  } catch {
    return null;
  }
}

async function writeManifest(backup: R2Bucket, manifest: ContentBackupManifest): Promise<void> {
  await backup.put(manifestKey(manifest.runId), JSON.stringify(manifest), {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function startContentBackup(
  env: any,
  input: { runId: string; now: number },
): Promise<{ ok: true; manifest: ContentBackupManifest } | { ok: false; reason: BackupRefusal; message: string }> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const manifest: ContentBackupManifest = {
    runId: input.runId,
    cohort: cohortOf(env),
    startedAt: input.now,
    finishedAt: null,
    complete: false,
    cursor: null,
    objects: 0,
    bytes: 0,
    entries: [],
  };
  await writeManifest(pair.backup, manifest);
  return { ok: true, manifest };
}

/**
 * Copy one page of the content bucket.
 *
 * `limit` is deliberately small: every object costs a get and a put against the
 * request's subrequest budget, and a chunk that dies halfway has already
 * recorded what it copied, so the next one continues rather than restarting.
 */
export async function backupChunk(
  env: any,
  input: { runId: string; cursor?: string | null; limit?: number; now: number },
): Promise<
  | { ok: true; processed: number; bytes: number; nextCursor: string | null; done: boolean; manifest: ContentBackupManifest }
  | { ok: false; reason: BackupRefusal; message: string }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const manifest = await readManifest(pair.backup, input.runId);
  if (!manifest) return { ok: false, reason: "run_not_found", message: refusalMessage("run_not_found") };
  // A chunk copies from THIS request's content bucket into the run's manifest,
  // so a run started on another cohort would be silently mixed with this one's
  // objects. Same rule as restore, for the same reason.
  const chunkMismatch = cohortRefusal(manifest, env);
  if (chunkMismatch) return chunkMismatch;

  const limit = Math.min(40, Math.max(1, Math.floor(input.limit ?? 20)));
  const page = await pair.content.list({ limit, cursor: input.cursor ?? manifest.cursor ?? undefined });
  let processed = 0;
  let bytes = 0;
  for (const object of page.objects ?? []) {
    const body = await pair.content.get(object.key);
    if (!body) continue;
    const buffer = await body.arrayBuffer();
    const digest = await sha256Hex(buffer);
    await pair.backup.put(object.key, buffer, {
      httpMetadata: body.httpMetadata,
      customMetadata: { ...(body.customMetadata ?? {}), sha256: digest, backupRun: input.runId },
    });
    manifest.entries.push({ key: object.key, size: buffer.byteLength, sha256: digest, at: input.now });
    manifest.objects += 1;
    manifest.bytes += buffer.byteLength;
    processed += 1;
    bytes += buffer.byteLength;
  }

  const done = !page.truncated;
  manifest.cursor = done ? null : (page.cursor ?? null);
  manifest.complete = done;
  manifest.finishedAt = done ? input.now : null;
  await writeManifest(pair.backup, manifest);
  return { ok: true, processed, bytes, nextCursor: manifest.cursor, done, manifest };
}

/**
 * Check the copy against the manifest.
 *
 * Size and the recorded sha256 both have to match. A backup nobody has read
 * back is a belief, not a backup, and this is the read-back.
 */
export async function verifyContentBackup(
  env: any,
  runId: string,
  page?: { cursor?: string | null; limit?: number },
): Promise<
  | { ok: true; checked: number; missing: string[]; mismatched: string[]; complete: boolean; done: boolean; nextCursor: string | null }
  | { ok: false; reason: BackupRefusal; message: string }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const manifest = await readManifest(pair.backup, runId);
  if (!manifest) return { ok: false, reason: "missing_manifest", message: refusalMessage("missing_manifest") };
  const verifyMismatch = cohortRefusal(manifest, env);
  if (verifyMismatch) return verifyMismatch;

  // An older verifier expects a complete answer and would mark a partial
  // page green. Refuse it rather than silently changing that contract.
  if (!page && manifest.entries.length > VERIFY_PAGE_MAX) {
    const reason = "verification_requires_paging";
    return { ok: false, reason, message: refusalMessage(reason) };
  }
  const rawCursor = page?.cursor ?? "0";
  const start = /^\d+$/.test(rawCursor) ? Number(rawCursor) : NaN;
  if (!Number.isSafeInteger(start) || start < 0 || (start > 0 && start >= manifest.entries.length)) {
    const reason = "invalid_cursor";
    return { ok: false, reason, message: refusalMessage(reason) };
  }
  const requested = page?.limit;
  const limit = typeof requested === "number" && Number.isFinite(requested)
    ? Math.max(1, Math.min(VERIFY_PAGE_MAX, Math.floor(requested)))
    : VERIFY_PAGE_MAX;
  const end = Math.min(start + limit, manifest.entries.length);
  const missing: string[] = [];
  const mismatched: string[] = [];
  let checked = 0;
  for (const entry of manifest.entries.slice(start, end)) {
    const head = await pair.backup.head(entry.key);
    if (!head) {
      missing.push(entry.key);
      continue;
    }
    checked += 1;
    const recorded = head.customMetadata?.sha256 ?? null;
    if (head.size !== entry.size || recorded !== entry.sha256) {
      mismatched.push(entry.key);
    }
  }
  const done = end >= manifest.entries.length;
  return { ok: true, checked, missing, mismatched, complete: manifest.complete, done, nextCursor: done ? null : String(end) };
}

export interface ContentBackupSummary {
  runId: string;
  /** Which cohort the run was taken on, so the panel can say so before an
   *  operator restores it on the wrong host. */
  cohort: string;
  startedAt: number;
  finishedAt: number | null;
  complete: boolean;
  objects: number;
  bytes: number;
}

/** Every backup run in the backup bucket, newest first. Read from the manifests
 *  rather than from a list of keys, so a half-written run shows as incomplete
 *  instead of looking like a backup. */
export async function listContentBackups(env: any): Promise<
  { ok: true; runs: ContentBackupSummary[] } | { ok: false; reason: BackupRefusal; message: string }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const listed = await pair.backup.list({ prefix: CONTENT_BACKUP_PREFIX, limit: 1000 });
  const runIds = new Set<string>();
  for (const object of listed.objects ?? []) {
    const match = object.key.slice(CONTENT_BACKUP_PREFIX.length).split("/")[0];
    if (match) runIds.add(match);
  }
  const runs: ContentBackupSummary[] = [];
  for (const runId of runIds) {
    const manifest = await readManifest(pair.backup, runId);
    if (!manifest) continue;
    runs.push({
      runId: manifest.runId,
      cohort: typeof manifest.cohort === "string" && manifest.cohort.trim() ? manifest.cohort.trim() : "default",
      startedAt: manifest.startedAt,
      finishedAt: manifest.finishedAt,
      complete: manifest.complete,
      objects: manifest.objects,
      bytes: manifest.bytes,
    });
  }
  runs.sort((a, b) => b.startedAt - a.startedAt);
  return { ok: true, runs };
}

/**
 * Put the backup back.
 *
 * Every object is verified against its recorded sha256 before it is written:
 * restoring a corrupted copy over a live one turns a backup into a second
 * problem. A dry run reports exactly what would be written and writes nothing,
 * because the first question after a loss is "what would this do", not "do it".
 *
 * The cursor is an index into the manifest, so a restore that stops halfway
 * resumes at the object it stopped on.
 */
export async function restoreContentBackup(
  env: any,
  input: { runId: string; dryRun?: boolean; limit?: number; cursor?: string | null },
): Promise<
  | {
      ok: true;
      dryRun: boolean;
      restored: number;
      wouldRestore: string[];
      skipped: number;
      corrupted: string[];
      nextCursor: string | null;
      done: boolean;
      total: number;
    }
  | { ok: false; reason: BackupRefusal; message: string }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const manifest = await readManifest(pair.backup, input.runId);
  if (!manifest) return { ok: false, reason: "missing_manifest", message: refusalMessage("missing_manifest") };
  // The whole point: a restore writes every manifest key into THIS request's
  // content bucket, and the keys carry no cohort. Refuse a manifest from
  // another cohort rather than overwrite one batch with another's tree.
  const restoreMismatch = cohortRefusal(manifest, env);
  if (restoreMismatch) return restoreMismatch;

  const dryRun = input.dryRun === true;
  const limit = Math.min(40, Math.max(1, Math.floor(input.limit ?? 20)));
  const start = Math.max(0, Number.parseInt(String(input.cursor ?? "0"), 10) || 0);
  const slice = manifest.entries.slice(start, start + limit);
  let restored = 0;
  let skipped = 0;
  const corrupted: string[] = [];
  const wouldRestore: string[] = [];

  for (const entry of slice) {
    const object = await pair.backup.get(entry.key);
    if (!object) {
      skipped += 1;
      continue;
    }
    const buffer = await object.arrayBuffer();
    const digest = await sha256Hex(buffer);
    if (digest !== entry.sha256) {
      corrupted.push(entry.key);
      continue;
    }
    wouldRestore.push(entry.key);
    if (dryRun) continue;
    await pair.content.put(entry.key, buffer, { httpMetadata: object.httpMetadata });
    restored += 1;
  }

  const next = start + slice.length;
  const done = next >= manifest.entries.length;
  return {
    ok: true,
    dryRun,
    restored,
    wouldRestore,
    skipped,
    corrupted,
    nextCursor: done ? null : String(next),
    done,
    total: manifest.entries.length,
  };
}
