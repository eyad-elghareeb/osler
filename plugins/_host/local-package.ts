/**
 * Local plugin package reading (drag-and-drop ZIP / manifest.json).
 *
 * Browser-only: the ZIP is parsed here, only the manifest JSON is sent to
 * the Worker, which re-validates it, forces community trust, refuses the
 * reserved osler.* namespace, and hashes it itself for consent. A
 * declarative plugin has no code/assets for Osler to host, so the package
 * allowlist is exactly manifest.json + README + LICENSE — anything else
 * (code, nested archives, images, fonts) refuses the whole package.
 *
 * The central directory is parsed by hand first: duplicates, collisions,
 * symlinks, encryption, declared sizes and compression ratio are all
 * visible there before anything is inflated (jszip's files map silently
 * deduplicates names, so it cannot be the duplicate check).
 */

export const LOCAL_PACKAGE_MAX_BYTES = 512 * 1024;
export const LOCAL_PACKAGE_MAX_ENTRIES = 8;
export const LOCAL_PACKAGE_MAX_UNCOMPRESSED = 512 * 1024;
export const LOCAL_MANIFEST_MAX_BYTES = 256 * 1024;
export const LOCAL_PACKAGE_MAX_RATIO = 20;

export type LocalPackageErrorCode =
  | "unsupportedFile"
  | "packageTooLarge"
  | "tooManyFiles"
  | "unpacksTooLarge"
  | "ratioTooHigh"
  | "unsafePath"
  | "duplicateEntry"
  | "symlinkEntry"
  | "encryptedEntry"
  | "fileNotAllowed"
  | "noManifest"
  | "multipleManifests"
  | "manifestTooLarge"
  | "manifestNotJson"
  | "unreadableZip";

export class LocalPackageError extends Error {
  constructor(public readonly code: LocalPackageErrorCode) {
    super(`local-package:${code}`);
    this.name = "LocalPackageError";
  }
}

export interface LocalPackage {
  fileName: string;
  manifest: unknown;
  /** Listed in the consent card from the local parse; never uploaded. */
  packageFiles: Array<{ path: string; bytes: number }>;
}

export function isSafePackagePath(path: string): boolean {
  if (!path || path.length > 300) return false;
  if (path.includes("\\") || path.startsWith("/") || /^[a-zA-Z]:/.test(path)) return false;
  return !path.split("/").includes("..") && !path.split("/").includes("");
}

const ALLOWED_BASENAMES = new Set([
  "manifest.json", "readme", "readme.md", "readme.txt",
  "license", "license.md", "license.txt", "licence", "licence.md", "licence.txt",
]);

/** One central-directory entry. Declared sizes are attacker-controlled
 *  until inflateZipEntryCapped verifies the actual output. */
export interface ZipCentralEntry {
  path: string;
  flags: number;
  method: number;
  compressed: number;
  uncompressed: number;
  externalAttrs: number;
  localHeaderOffset: number;
}

/** Locate a well-formed end-of-central-directory record in `bytes`
 *  (a whole archive, or its tail when `totalSize` exceeds the slice).
 *  A signature inside the archive comment is not the record: the
 *  comment length must account for every trailing byte, multi-disk
 *  fields must say single-disk, and the directory must end at or
 *  before the record (a ZIP64 locator may sit between). Anything
 *  else is a directory whose declared shape disagrees with itself —
 *  budgeting against it would budget against a lie. */
export function zipCentralDirectoryRange(
  bytes: Uint8Array, totalSize: number = bytes.length,
): { offset: number; size: number; count: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = totalSize - bytes.length;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i -= 1) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    const commentLen = view.getUint16(i + 20, true);
    if (i + 22 + commentLen !== bytes.length) continue;
    const disk = view.getUint16(i + 4, true);
    const centralDisk = view.getUint16(i + 6, true);
    const countHere = view.getUint16(i + 8, true);
    const count = view.getUint16(i + 10, true);
    const size = view.getUint32(i + 12, true);
    const offset = view.getUint32(i + 16, true);
    // ZIP64 sentinels: the real numbers live in an extension record
    // this parser does not read, so the declared values would be
    // placeholders. Refuse rather than budget against a lie — every
    // caller's caps sit far below the 4 GB / 65535-entry shapes that
    // need ZIP64.
    if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) return null;
    if (disk !== 0 || centralDisk !== 0 || countHere !== count) return null;
    if (offset + size > base + i) return null;
    return { offset, size, count };
  }
  return null;
}

/** Parse the ZIP central directory; null when the archive is
 *  unreadable. `baseOffset` is where `bytes` starts inside the whole
 *  archive (a central-directory slice read off a large file's tail);
 *  entry local-header offsets stay absolute. */
export function parseZipCentralDirectory(bytes: Uint8Array, baseOffset = 0): ZipCentralEntry[] | null {
  const range = zipCentralDirectoryRange(bytes, baseOffset + bytes.length);
  if (!range) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = range.offset - baseOffset;
  if (offset < 0) return null;
  const centralEnd = offset + range.size;
  if (centralEnd > bytes.length) return null;
  const entries: ZipCentralEntry[] = [];
  const decoder = new TextDecoder();
  for (let n = 0; n < range.count; n += 1) {
    if (offset + 46 > centralEnd || view.getUint32(offset, true) !== 0x02014b50) return null;
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compressed = view.getUint32(offset + 20, true);
    const uncompressed = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const diskStart = view.getUint16(offset + 34, true);
    const externalAttrs = view.getUint32(offset + 38, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    if (diskStart !== 0) return null;
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || localHeaderOffset === 0xffffffff) return null;
    const nameStart = offset + 46;
    if (nameStart + nameLen + extraLen + commentLen > centralEnd) return null;
    const path = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    entries.push({ path, flags, method, compressed, uncompressed, externalAttrs, localHeaderOffset });
    offset = nameStart + nameLen + extraLen + commentLen;
  }
  // The entries must account for the whole declared directory: a
  // count that stops short leaves a second, unbudgeted directory
  // another reader (JSZip) may walk instead.
  if (offset !== centralEnd) return null;
  return entries;
}

/**
 * Inflate one entry with a hard output cap. The central directory's
 * declared sizes are attacker-controlled, so they are only a pre-check:
 * decompression streams and aborts the moment actual output passes
 * `cap`, and the actual size must match the declared size exactly.
 * (JSZip's async() inflates fully before any size check can run.)
 */
export async function inflateZipEntryCapped(
  bytes: Uint8Array,
  entry: ZipCentralEntry,
  cap: number,
): Promise<Uint8Array> {
  if (entry.flags & 0x0001) throw new LocalPackageError("encryptedEntry");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = entry.localHeaderOffset;
  if (at + 30 > bytes.length || view.getUint32(at, true) !== 0x04034b50) {
    throw new LocalPackageError("unreadableZip");
  }
  // The local header must describe the same entry the directory
  // budgeted: a method/flag/size disagreement means the bytes about
  // to inflate are not the entry whose declared size was checked.
  // Sizes are exempt only under the data-descriptor flag (bit 3,
  // streamed writers leave them zero here) or as ZIP64 sentinels
  // whose real values live in the local extra field.
  const localFlags = view.getUint16(at + 6, true);
  const localMethod = view.getUint16(at + 8, true);
  if (localFlags & 0x0001) throw new LocalPackageError("encryptedEntry");
  if (localMethod !== entry.method) throw new LocalPackageError("unreadableZip");
  if (!(localFlags & 0x0008) && !(entry.flags & 0x0008)) {
    const localCompressed = view.getUint32(at + 18, true);
    const localUncompressed = view.getUint32(at + 22, true);
    if (localCompressed !== 0xffffffff && localCompressed !== entry.compressed) {
      throw new LocalPackageError("unreadableZip");
    }
    if (localUncompressed !== 0xffffffff && localUncompressed !== entry.uncompressed) {
      throw new LocalPackageError("unreadableZip");
    }
  }
  const nameLen = view.getUint16(at + 26, true);
  const extraLen = view.getUint16(at + 28, true);
  const nameStart = at + 30;
  const dataStart = nameStart + nameLen + extraLen;
  // The local name must be the entry the central directory described.
  const localName = new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLen));
  if (localName !== entry.path || dataStart + entry.compressed > bytes.length) {
    throw new LocalPackageError("unreadableZip");
  }
  const data = bytes.subarray(dataStart, dataStart + entry.compressed);
  let out: Uint8Array;
  if (entry.method === 0) {
    if (data.byteLength > cap) throw new LocalPackageError("manifestTooLarge");
    out = data.slice();
  } else if (entry.method === 8) {
    if (typeof DecompressionStream === "undefined") {
      throw new LocalPackageError("unreadableZip");
    }
    const stream = new Blob([data as BlobPart]).stream()
      .pipeThrough(new DecompressionStream("deflate-raw"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel().catch(() => undefined);
          throw new LocalPackageError("manifestTooLarge");
        }
        chunks.push(value);
      }
    } catch (err) {
      if (err instanceof LocalPackageError) throw err;
      throw new LocalPackageError("unreadableZip");
    }
    out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  } else {
    throw new LocalPackageError("unreadableZip");
  }
  if (out.byteLength !== entry.uncompressed) {
    throw new LocalPackageError("unreadableZip");
  }
  return out;
}

/**
 * Verify one entry actually inflates to its declared size, streaming
 * and discarding the output — for readers that hand the whole archive
 * to a third-party inflater afterwards (epubjs/JSZip), which inflates
 * whole entries with no cap and never compares against the
 * declaration. Budgeting the central directory alone trusts the
 * declaration: an archive can declare a 1 KB chapter whose deflate
 * stream expands to gigabytes, pass every declared-shape budget, and
 * exhaust the tab inside JSZip. The local header must also describe
 * the same entry the directory budgeted (name/method/flags/sizes),
 * and the compressed data must end before `dataLimit` (the central
 * directory's offset), so an entry cannot overlap the directory
 * another reader walks. Memory stays bounded: output is counted,
 * never kept, and the count aborts the moment it passes the
 * declaration. Returns false on any disagreement; throws only when
 * the platform has no DecompressionStream to verify with, so the
 * caller decides whether unverified is acceptable there.
 */
export async function verifyZipEntryDeclaredSize(
  blob: Blob,
  entry: ZipCentralEntry,
  dataLimit: number,
): Promise<boolean> {
  if (entry.flags & 0x0001) return false;
  if (entry.method !== 0 && entry.method !== 8) return false;
  const at = entry.localHeaderOffset;
  if (at + 30 > dataLimit) return false;
  const head = new Uint8Array(await blob.slice(at, at + 30).arrayBuffer());
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (view.getUint32(0, true) !== 0x04034b50) return false;
  const localFlags = view.getUint16(6, true);
  const localMethod = view.getUint16(8, true);
  if (localFlags & 0x0001) return false;
  if (localMethod !== entry.method) return false;
  if (!(localFlags & 0x0008) && !(entry.flags & 0x0008)) {
    const localCompressed = view.getUint32(18, true);
    const localUncompressed = view.getUint32(22, true);
    if (localCompressed !== 0xffffffff && localCompressed !== entry.compressed) return false;
    if (localUncompressed !== 0xffffffff && localUncompressed !== entry.uncompressed) return false;
  }
  const nameLen = view.getUint16(26, true);
  const extraLen = view.getUint16(28, true);
  const dataStart = at + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressed;
  if (dataEnd > dataLimit) return false;
  const localName = new TextDecoder().decode(
    new Uint8Array(await blob.slice(at + 30, at + 30 + nameLen).arrayBuffer()),
  );
  if (localName !== entry.path) return false;
  if (entry.method === 0) return entry.compressed === entry.uncompressed;
  if (typeof DecompressionStream === "undefined") {
    throw new LocalPackageError("unreadableZip");
  }
  const stream = blob.slice(dataStart, dataEnd).stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > entry.uncompressed) {
        await reader.cancel().catch(() => undefined);
        return false;
      }
    }
  } catch {
    return false;
  }
  return total === entry.uncompressed;
}

export async function readLocalPluginPackage(file: File): Promise<LocalPackage> {
  const fileName = file.name.split(/[\\/]/).pop() ?? file.name;
  if (file.size > LOCAL_PACKAGE_MAX_BYTES) throw new LocalPackageError("packageTooLarge");

  if (/\.json$/i.test(fileName)) {
    if (file.size > LOCAL_MANIFEST_MAX_BYTES) throw new LocalPackageError("manifestTooLarge");
    let manifest: unknown;
    try {
      manifest = JSON.parse(await file.text());
    } catch {
      throw new LocalPackageError("manifestNotJson");
    }
    return { fileName, manifest, packageFiles: [{ path: fileName, bytes: file.size }] };
  }
  if (!/\.zip$/i.test(fileName)) throw new LocalPackageError("unsupportedFile");

  const bytes = new Uint8Array(await file.arrayBuffer());
  const central = parseZipCentralDirectory(bytes);
  if (!central) throw new LocalPackageError("unreadableZip");
  const files = central.filter((entry) => !entry.path.endsWith("/"));
  if (files.length > LOCAL_PACKAGE_MAX_ENTRIES) throw new LocalPackageError("tooManyFiles");

  const seen = new Set<string>();
  let totalUncompressed = 0;
  for (const entry of files) {
    if (!isSafePackagePath(entry.path)) throw new LocalPackageError("unsafePath");
    const collisionKey = entry.path.toLowerCase();
    if (seen.has(collisionKey)) throw new LocalPackageError("duplicateEntry");
    seen.add(collisionKey);
    if (entry.flags & 0x0001) throw new LocalPackageError("encryptedEntry");
    // Unix file type in the high external-attribute bits: 0o120000 = symlink.
    if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new LocalPackageError("symlinkEntry");
    }
    totalUncompressed += entry.uncompressed;
    if (totalUncompressed > LOCAL_PACKAGE_MAX_UNCOMPRESSED) {
      throw new LocalPackageError("unpacksTooLarge");
    }
    if (entry.compressed > 0 && entry.uncompressed / entry.compressed > LOCAL_PACKAGE_MAX_RATIO) {
      throw new LocalPackageError("ratioTooHigh");
    }
    const basename = entry.path.split("/").pop()?.toLowerCase() ?? "";
    if (!ALLOWED_BASENAMES.has(basename)) throw new LocalPackageError("fileNotAllowed");
  }

  // manifest.json at the root, or every file inside one top-level folder
  // (the shape GitHub's "Download ZIP" produces).
  const manifests = files.filter((entry) =>
    entry.path === "manifest.json" || /^[^/]+\/manifest\.json$/.test(entry.path));
  if (!manifests.length) throw new LocalPackageError("noManifest");
  // Two candidates (root + folder, or two folders) is ambiguous about
  // which manifest the student reviewed — refuse, never pick first.
  if (manifests.length > 1) throw new LocalPackageError("multipleManifests");
  const manifestEntry = manifests[0];
  if (manifestEntry.uncompressed > LOCAL_MANIFEST_MAX_BYTES) {
    throw new LocalPackageError("manifestTooLarge");
  }

  const manifestBytes = await inflateZipEntryCapped(
    bytes, manifestEntry, LOCAL_MANIFEST_MAX_BYTES,
  );
  const manifestText = new TextDecoder().decode(manifestBytes);
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new LocalPackageError("manifestNotJson");
  }
  return {
    fileName,
    manifest,
    packageFiles: files.map((entry) => ({ path: entry.path, bytes: entry.uncompressed })),
  };
}
