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

interface CentralEntry {
  path: string;
  flags: number;
  compressed: number;
  uncompressed: number;
  externalAttrs: number;
}

/** Parse the ZIP central directory; null when the archive is unreadable. */
export function parseZipCentralDirectory(bytes: Uint8Array): CentralEntry[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: last 22+ bytes, comment up to 64KiB.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries: CentralEntry[] = [];
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) return null;
    const flags = view.getUint16(offset + 8, true);
    const compressed = view.getUint32(offset + 20, true);
    const uncompressed = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const externalAttrs = view.getUint32(offset + 38, true);
    const nameStart = offset + 46;
    if (nameStart + nameLen > bytes.length) return null;
    const path = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    entries.push({ path, flags, compressed, uncompressed, externalAttrs });
    offset = nameStart + nameLen + extraLen + commentLen;
  }
  return entries;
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
  const manifestEntry = manifests[0];
  if (manifestEntry.uncompressed > LOCAL_MANIFEST_MAX_BYTES) {
    throw new LocalPackageError("manifestTooLarge");
  }

  const mod = await import("jszip");
  const JSZip = (mod as { default?: unknown }).default ?? mod;
  let manifestText: string;
  try {
    const zip = await (JSZip as {
      loadAsync: (data: ArrayBuffer) => Promise<{
        files: Record<string, { async: (type: string) => Promise<string> }>;
      }>;
    }).loadAsync(bytes.buffer as ArrayBuffer);
    const entry = zip.files[manifestEntry.path];
    if (!entry) throw new Error("manifest vanished");
    manifestText = await entry.async("string");
  } catch {
    throw new LocalPackageError("unreadableZip");
  }
  if (new TextEncoder().encode(manifestText).byteLength > LOCAL_MANIFEST_MAX_BYTES) {
    throw new LocalPackageError("manifestTooLarge");
  }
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
