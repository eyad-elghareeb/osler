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

/** Ceilings for one owner's whole staging folder. A staged file has no
 *  expiry and nothing sweeps the folder, so without a bound a content_admin
 *  token could park 10 MB per call at the per-token rate (240/min) forever
 *  — storage exhaustion by accumulation. The count bound sits above one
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
  const held = existing.objects.filter((o) => o.key && !o.key.endsWith("/"));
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
  return { uploadId, filename, contentType, size: input.bytes.length, key, uploadedAt: Date.now() };
}

/** The staged file behind an uploadId, resolved inside the owner's folder
 *  only. Returns null when the id is unknown to this owner. */
export async function readUpload(
  store: UploadStore,
  userId: string,
  uploadId: unknown,
): Promise<{ filename: string; contentType: string; bytes: Uint8Array; key: string } | null> {
  if (!isSafeUploadId(uploadId)) return null;
  const prefix = uploadPrefix(userId, String(uploadId));
  const listed = await store.list(prefix);
  const key = listed.objects.find((o) => o.key !== prefix && !o.key.endsWith("/"))?.key;
  if (!key) return null;
  const bytes = await store.getBytes(key);
  if (!bytes) return null;
  const filename = key.slice(prefix.length) || "upload.json";
  return { filename, contentType: guessUploadContentType(filename), bytes, key };
}

/** Staged files for one owner, newest first. */
export async function listUploads(store: UploadStore, userId: string): Promise<StagedUpload[]> {
  const prefix = ownerPrefix(userId);
  const listed = await store.list(prefix);
  const out: StagedUpload[] = [];
  for (const obj of listed.objects) {
    const key = obj.key;
    if (!key || key.endsWith("/")) continue;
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
