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

/** Parse the ZIP central directory; null when the archive is unreadable. */
export function parseZipCentralDirectory(bytes: Uint8Array): ZipCentralEntry[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: last 22+ bytes, comment up to 64KiB.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  // ZIP64 sentinels: the real numbers live in an extension record this
  // parser does not read, so the declared values would be placeholders.
  // Refuse rather than budget against a lie — every caller's caps sit
  // far below the 4 GB / 65535-entry shapes that need ZIP64.
  if (count === 0xffff || offset === 0xffffffff) return null;
  const entries: ZipCentralEntry[] = [];
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) return null;
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compressed = view.getUint32(offset + 20, true);
    const uncompressed = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const externalAttrs = view.getUint32(offset + 38, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || localHeaderOffset === 0xffffffff) return null;
    const nameStart = offset + 46;
    if (nameStart + nameLen > bytes.length) return null;
    const path = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    entries.push({ path, flags, method, compressed, uncompressed, externalAttrs, localHeaderOffset });
    offset = nameStart + nameLen + extraLen + commentLen;
  }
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
