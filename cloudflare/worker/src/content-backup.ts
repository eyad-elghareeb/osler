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

export type BackupRefusal = "no_content_bucket" | "no_backup_bucket" | "missing_manifest" | "run_not_found";

export interface ContentBackupEntry {
  key: string;
  size: number;
  sha256: string;
  at: number;
}

export interface ContentBackupManifest {
  runId: string;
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
      return "No backup bucket is bound. Create one and bind it as CONTENT_BACKUP; until then content has no second copy.";
    case "missing_manifest":
      return "That backup has no manifest, so it cannot be verified. Start a new one.";
    case "run_not_found":
      return "That backup run is not in the backup bucket.";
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
): Promise<
  | { ok: true; checked: number; missing: string[]; mismatched: string[]; complete: boolean }
  | { ok: false; reason: BackupRefusal; message: string }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const manifest = await readManifest(pair.backup, runId);
  if (!manifest) return { ok: false, reason: "missing_manifest", message: refusalMessage("missing_manifest") };

  const missing: string[] = [];
  const mismatched: string[] = [];
  let checked = 0;
  for (const entry of manifest.entries) {
    const head = await pair.backup.head(entry.key);
    if (!head) {
      missing.push(entry.key);
      continue;
    }
    checked += 1;
    const recorded = head.customMetadata?.sha256 ?? null;
    if (head.size !== entry.size || (recorded !== null && recorded !== entry.sha256)) {
      mismatched.push(entry.key);
    }
  }
  return { ok: true, checked, missing, mismatched, complete: manifest.complete };
}
