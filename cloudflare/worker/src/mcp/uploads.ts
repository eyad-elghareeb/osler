/**
 * Staged file uploads for the MCP server.
 *
 * Inline tool arguments are fine for a 200-line pack and terrible for a
 * 2 MB one: the JSON has to travel through the model's context (twice — once
 * to read the file, once to emit it in the tool call) and through the RPC
 * body, which is capped at 30 MB. A staged upload moves the bytes straight
 * from the operator's disk to storage: the client POSTs the file to
 * /v1/mcp/upload (or calls `stage_upload`), gets an uploadId back, and every
 * body-taking tool accepts that id instead of inline text.
 *
 * Staging rules:
 *  - Owner-bound by construction: the key lives under the uploader's own
 *    prefix, so one operator can never reference another's staged file.
 *  - Outside every published keyspace: `mcp-uploads/` is not content-files/,
 *    not content-staging/, not content-manifests/, so a staged draft body is
 *    never served to students and never walked by the manifest generators.
 *  - Bounded: a staged file is capped (see MAX_UPLOAD_BYTES) and the body
 *    tools keep their own smaller caps — staging never widens a limit.
 *  - Expiring: a staged file lives STAGED_UPLOAD_TTL_MS from its upload
 *    instant (the R2 object's own timestamp — no side table to drift).
 *    Reads, listings and new staging all refuse/delete expired files, and
 *    the cron sweep removes expired files whose owner never comes back,
 *    so staging is a hand-off, not indefinite storage.
 *  - An image whose header declares more pixels than any reader can decode
 *    is refused here, with the same ceiling the admin editor's upload route
 *    applies (see image-probe.ts). Staging is a door bytes land behind, so
 *    the refusal belongs at the door, not only at the admin one.
 */

import { assertImageCeiling } from "../image-probe";

/** Staging keyspace root. Deliberately outside content-files/. */
export const UPLOAD_PREFIX = "mcp-uploads/";

/** Hard ceiling for one staged file (10 MB). Bigger assets go through the
 *  R2 multipart path; pack bodies are capped at 2 MB by the body tools. */
export const MAX_UPLOAD_BYTES = 10_000_000;

/** How long a staged file stays usable. A week covers an authoring
 *  session that pauses over a weekend; past it the file is deleted, not
 *  merely refused, so abandoned staging cannot bill forever. */
export const STAGED_UPLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** True when an object's upload instant is provably past the TTL. An
 *  unknown instant (0/missing — the key-only host listing) is not proof
 *  of age, so it never expires here; the cron sweep reads the raw bucket,
 *  whose listing always carries the timestamp. */
export function stagedUploadExpired(uploaded: unknown, nowMs: number): boolean {
  const at = Number(uploaded) || 0;
  return at > 0 && at <= nowMs - STAGED_UPLOAD_TTL_MS;
}

/** Ceilings for one owner's whole staging folder. Even with the TTL,
 *  without a bound a content_admin token could park 10 MB per call at
 *  the per-token rate (240/min) for a week at a time — storage
 *  exhaustion by accumulation. The count bound sits above one
 *  R2 listing page, so every listing behind these caps (and list_uploads)
 *  paginates with the cursor — see collectListedObjects — or uploads past
 *  the first page would be invisible, hence undeletable through the tools,
 *  and the cap check would undercount. Advisory under a concurrent burst,
 *  like the other per-owner caps: the check and the put are two
 *  operations. */
export const MAX_STAGED_UPLOADS_PER_OWNER = 1000;
export const MAX_STAGED_BYTES_PER_OWNER = 2_000_000_000;

/** One staged upload, as reported back to the client. */
export interface StagedUpload {
  uploadId: string;
  filename: string;
  contentType: string;
  size: number;
  /** R2 key the bytes live under. */
  key: string;
  uploadedAt: number;
  /** When the staged file stops being usable and is swept. */
  expiresAt: number;
}

/** Minimal storage surface the staging helpers need — implemented over the
 *  MCP context in tools.ts and over the R2 binding in the HTTP route. */
export interface UploadStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  getBytes(key: string): Promise<Uint8Array | null>;
  remove(key: string): Promise<void>;
  list(prefix: string): Promise<{ objects: { key: string; size?: number; uploaded?: number }[] }>;
}

/** Walk a cursor-paginated listing to the end. One R2 page holds at most
 *  1000 keys and the per-owner count cap is 1000, so a single page can
 *  miss held uploads — the cap check would undercount and list_uploads
 *  would hide the rest. The page bound keeps a folder that somehow grew
 *  past the cap (older caps, manual writes) from turning every staging
 *  call into an unbounded walk; past it the count is already over cap. */
export async function collectListedObjects(
  page: (cursor?: string) => Promise<{ objects: { key: string; size?: number; uploaded?: number }[]; truncated?: boolean; cursor?: string }>,
): Promise<{ objects: { key: string; size?: number; uploaded?: number }[] }> {
  const objects: { key: string; size?: number; uploaded?: number }[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const listed = await page(cursor);
    objects.push(...listed.objects);
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }
  return { objects };
}

/** Filesystem-safe display name: no path separators, no control characters,
 *  bounded length. The name is cosmetic (it shows up in listings), but it
 *  ends up in an R2 key, so it has to survive path parsing. */
export function sanitizeUploadName(raw: unknown): string {
  const name = String(raw ?? "").trim().replace(/\\/g, "/");
  const base = name.split("/").pop() ?? "";
  const cleaned = base
    .replace(/[^\w.\- ]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\-]+/, "")
    .slice(0, 100);
  return cleaned || "upload.json";
}

/** The staging folder for one owner. */
export const ownerPrefix = (userId: string) => `${UPLOAD_PREFIX}${userId}/`;

/** The folder for one staged upload (the file name lives inside it). */
export const uploadPrefix = (userId: string, uploadId: string) => `${ownerPrefix(userId)}${uploadId}/`;

/** Staged-file ids are UUIDs — they arrive as path segments, so they must
 *  not be able to escape the owner's folder. */
export function isSafeUploadId(raw: unknown): boolean {
  return typeof raw === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
}

/** Content type for a staged file — extension first, then the caller's claim. */
export function guessUploadContentType(filename: string, claimed?: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    json: "application/json",
    md: "text/markdown; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    svg: "image/svg+xml",
    pdf: "application/pdf",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    mp4: "video/mp4",
    webm: "video/webm",
  };
  const byExt = map[ext];
  if (byExt) return byExt;
  if (typeof claimed === "string" && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(claimed.trim())) return claimed.trim();
  return "application/octet-stream";
}

/** Stage one file. Returns the descriptor the client quotes back as an
 *  uploadId. Throws on an oversized file — the cap is enforced before any
 *  bytes are written. */
export async function stageUpload(
  store: UploadStore,
  userId: string,
  input: { filename: unknown; bytes: Uint8Array; contentType?: string },
  nowMs: number = Date.now(),
): Promise<StagedUpload> {
  const filename = sanitizeUploadName(input.filename);
  if (!input.bytes?.length) throw new Error("The uploaded file is empty");
  if (input.bytes.length > MAX_UPLOAD_BYTES) {
    throw new Error(`The uploaded file is ${input.bytes.length} bytes — the staging cap is ${MAX_UPLOAD_BYTES} bytes`);
  }
  // Header-only, so this costs a few dozen bytes of parsing and refuses only
  // the absurd: a legal image is stored exactly as it arrived (nothing here
  // resizes or re-encodes), and a non-image format returns null and passes.
  assertImageCeiling(input.bytes);
  const existing = await store.list(ownerPrefix(userId));
  // Expired files neither count against the caps nor linger: staging a
  // new file sweeps the owner's dead ones on the way in.
  const held: typeof existing.objects = [];
  for (const obj of existing.objects) {
    if (!obj.key || obj.key.endsWith("/")) continue;
    if (stagedUploadExpired(obj.uploaded, nowMs)) {
      await store.remove(obj.key).catch(() => {});
      continue;
    }
    held.push(obj);
  }
  const heldBytes = held.reduce((sum, o) => sum + (Number(o.size) || 0), 0);
  if (held.length >= MAX_STAGED_UPLOADS_PER_OWNER || heldBytes + input.bytes.length > MAX_STAGED_BYTES_PER_OWNER) {
    throw new Error(
      `Staged-upload limit reached for this account (${held.length} files, ${heldBytes} bytes held; caps are ${MAX_STAGED_UPLOADS_PER_OWNER} files / ${MAX_STAGED_BYTES_PER_OWNER} bytes) — delete staged uploads you no longer need (list_uploads / delete_upload), then retry`,
    );
  }
  const uploadId = crypto.randomUUID();
  const key = `${uploadPrefix(userId, uploadId)}${filename}`;
  const contentType = guessUploadContentType(filename, input.contentType);
  await store.put(key, input.bytes, contentType);
  return {
    uploadId, filename, contentType, size: input.bytes.length, key,
    uploadedAt: nowMs, expiresAt: nowMs + STAGED_UPLOAD_TTL_MS,
  };
}

/** The staged file behind an uploadId, resolved inside the owner's folder
 *  only. Returns null when the id is unknown to this owner. */
export async function readUpload(
  store: UploadStore,
  userId: string,
  uploadId: unknown,
  nowMs: number = Date.now(),
): Promise<{ filename: string; contentType: string; bytes: Uint8Array; key: string } | null> {
  if (!isSafeUploadId(uploadId)) return null;
  const prefix = uploadPrefix(userId, String(uploadId));
  const listed = await store.list(prefix);
  const found = listed.objects.find((o) => o.key !== prefix && !o.key.endsWith("/"));
  if (!found?.key) return null;
  // Past the TTL the file is gone, not just refused: delete it so a
  // later listing/sweep never resurrects it, and answer exactly like an
  // unknown id (the caller re-uploads).
  if (stagedUploadExpired(found.uploaded, nowMs)) {
    for (const obj of listed.objects) {
      if (obj.key && !obj.key.endsWith("/")) await store.remove(obj.key).catch(() => {});
    }
    return null;
  }
  const key = found.key;
  const bytes = await store.getBytes(key);
  if (!bytes) return null;
  const filename = key.slice(prefix.length) || "upload.json";
  return { filename, contentType: guessUploadContentType(filename), bytes, key };
}

/** Staged files for one owner, newest first. Expired files are deleted
 *  and never listed — a listing that showed them would invite quoting
 *  an id the read path then refuses. */
export async function listUploads(
  store: UploadStore,
  userId: string,
  nowMs: number = Date.now(),
): Promise<StagedUpload[]> {
  const prefix = ownerPrefix(userId);
  const listed = await store.list(prefix);
  const out: StagedUpload[] = [];
  for (const obj of listed.objects) {
    const key = obj.key;
    if (!key || key.endsWith("/")) continue;
    if (stagedUploadExpired(obj.uploaded, nowMs)) {
      await store.remove(key).catch(() => {});
      continue;
    }
    const rest = key.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) continue;
    const uploadId = rest.slice(0, slash);
    if (!isSafeUploadId(uploadId)) continue;
    const filename = rest.slice(slash + 1);
    out.push({
      uploadId,
      filename,
      contentType: guessUploadContentType(filename),
      size: Number(obj.size) || 0,
      key,
      uploadedAt: Number(obj.uploaded) || 0,
      expiresAt: (Number(obj.uploaded) || 0) + STAGED_UPLOAD_TTL_MS,
    });
  }
  return out.sort((a, b) => b.uploadedAt - a.uploadedAt);
}

/** Remove one staged file (the owner may delete their own uploads). */
export async function deleteUpload(store: UploadStore, userId: string, uploadId: unknown): Promise<boolean> {
  if (!isSafeUploadId(uploadId)) return false;
  const prefix = uploadPrefix(userId, String(uploadId));
  const listed = await store.list(prefix);
  let removed = false;
  for (const obj of listed.objects) {
    if (!obj.key || obj.key.endsWith("/")) continue;
    await store.remove(obj.key);
    removed = true;
  }
  return removed;
}

/** The raw bucket surface the cron sweep needs (unscoped: staged keys
 *  live under the bare prefix for the default cohort, under
 *  tenants/<cohort>/ for a batch and tenants/<cohort>/s/<semester>/
 *  inside one — the scoped views the request paths hold strip those
 *  prefixes, so only the raw bucket can see every owner's folder). */
export interface StagedSweepBucket {
  list(options: { prefix: string; limit?: number; cursor?: string; delimiter?: string }): Promise<{
    objects?: { key: string; uploaded?: unknown }[];
    delimitedPrefixes?: string[];
    truncated?: boolean;
    cursor?: string;
  }>;
  delete(keys: string | string[]): Promise<unknown>;
}

/** A key this sweep may delete: exactly the staged shape, under any
 *  scope prefix. Anything else under a scanned prefix is left alone. */
const STAGED_KEY = /(?:^|\/)mcp-uploads\/[^/]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[^/]+$/i;

/**
 * Delete expired staged files instance-wide, bounded per run. Access-time
 * expiry (read/list/stage) only reaches owners who come back; this is
 * the leg that reclaims an abandoned folder — including a deleted
 * account's, which no request path will ever touch again. Enumeration
 * is by delimited prefix (cohorts, then their semesters), never a walk
 * of the whole bucket, and every bound (prefixes, pages, deletions)
 * stops the run with the remainder aging into the next sweep.
 */
export async function sweepExpiredStagedUploads(
  bucket: StagedSweepBucket,
  nowMs: number = Date.now(),
  maxDelete = 1000,
): Promise<number> {
  const prefixes: string[] = [UPLOAD_PREFIX];
  const tenants = await bucket.list({ prefix: "tenants/", delimiter: "/", limit: 1000 })
    .catch(() => null);
  for (const tenant of (tenants?.delimitedPrefixes ?? []).slice(0, 200)) {
    if (prefixes.length >= 500) break;
    prefixes.push(`${tenant}${UPLOAD_PREFIX}`);
    const semesters = await bucket.list({ prefix: `${tenant}s/`, delimiter: "/", limit: 1000 })
      .catch(() => null);
    for (const semester of (semesters?.delimitedPrefixes ?? []).slice(0, 200)) {
      if (prefixes.length >= 500) break;
      prefixes.push(`${semester}${UPLOAD_PREFIX}`);
    }
  }
  // Round-robin one page per prefix: draining the bare prefix first
  // let a busy default cohort spend the whole page/deletion budget
  // every run, so tenant/semester folders behind it were never swept
  // and their expired files billed forever. Each prefix keeps its
  // own cursor; the shared bounds still stop the run.
  let deleted = 0;
  let pages = 0;
  const queues = prefixes.map((prefix) => ({ prefix, cursor: undefined as string | undefined, done: false }));
  while (deleted < maxDelete && pages < 40 && queues.some((q) => !q.done)) {
    for (const queue of queues) {
      if (deleted >= maxDelete || pages >= 40) break;
      if (queue.done) continue;
      pages += 1;
      const listed = await bucket.list({ prefix: queue.prefix, limit: 1000, cursor: queue.cursor })
        .catch(() => null);
      if (!listed) { queue.done = true; continue; }
      const expired: string[] = [];
      for (const obj of listed.objects ?? []) {
        if (expired.length >= maxDelete - deleted) break;
        if (obj.key && STAGED_KEY.test(obj.key) && stagedUploadExpired(obj.uploaded, nowMs)) {
          expired.push(obj.key);
        }
      }
      for (let i = 0; i < expired.length; i += 100) {
        const chunk = expired.slice(i, i + 100);
        await bucket.delete(chunk).catch(() => {});
        deleted += chunk.length;
      }
      if (!listed.truncated || !listed.cursor) queue.done = true;
      else queue.cursor = listed.cursor;
    }
  }
  return deleted;
}
