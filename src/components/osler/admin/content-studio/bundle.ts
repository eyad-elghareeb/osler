/**
 * Offline content bundle — the editable artifact for the Studio's
 * Download-bundle / Upload-bundle round-trip (and the MCP
 * export_content_packs / import_content_packs pair, which speak the same
 * shape).
 *
 * Framework-free: pure bundle build/parse/filename helpers. Bodies always
 *  travel; images travel when the exporter includes them. Re-import only
 * storage — only bodies travel, and re-import only ever writes drafts.
 * Parse failures throw BundleParseError codes; call sites map them through
 * t() so both languages ship together.
 */

import { hasControlChars, stripUnsafeText } from "./text-safety";

export const BUNDLE_FORMAT = "osler-content-bundle";
export const BUNDLE_VERSION = 1;
/** Per-body ceiling, matching the worker's 2 MB draft cap. */
export const BUNDLE_MAX_BODY_BYTES = 2_000_000;
/** Sanity ceiling for one bundle file (the server imports max 10 per call). */
export const BUNDLE_MAX_PACKS = 200;
/** Per-pack image ceiling, matching the server's asset cap. */
export const BUNDLE_MAX_ASSETS = 50;

/**
 * Zip budget — checked against the archive's own directory *before* anything
 * is inflated. A bundle is an admin's own tab, so this is proportionate
 * rather than paranoid: enough headroom for a large real bundle, and a loud
 * refusal for an archive that would expand into gigabytes (a few hundred KB
 * of zip can declare 4 GB). Declared sizes are attacker-controlled, so the
 * reader also inflates each entry it touches under a cap equal to that
 * entry's declaration (see import-dialog.tsx) — an archive that declares
 * small and inflates large aborts mid-stream instead of taking the tab.
 */
export const BUNDLE_MAX_ZIP_BYTES = 200_000_000;
export const BUNDLE_MAX_ZIP_ENTRIES = 10_000;
export const BUNDLE_MAX_UNCOMPRESSED_BYTES = 1_000_000_000;

export interface BundleAsset {
  path: string;
  dataUri?: string;
  text?: string;
}

export interface BundlePack {
  id: string;
  contentType: string;
  title: string;
  language: string;
  targetPath: string | null;
  publishedKey: string | null;
  status: string;
  updatedAt: number | null;
  body: string;
  assets?: BundleAsset[];
}

export interface ContentBundle {
  format: string;
  version: number;
  exportedAt: number;
  packs: BundlePack[];
}

export interface BundleSource {
  id: string;
  contentType: string;
  title: string;
  language: string;
  targetPath?: string | null;
  publishedKey?: string | null;
  status: string;
  updatedAt: number;
  body: string;
}

export function buildBundle(sources: BundleSource[]): ContentBundle {
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exportedAt: Date.now(),
    packs: sources.map((s) => ({
      id: s.id,
      contentType: s.contentType,
      title: s.title,
      language: s.language,
      targetPath: s.targetPath ?? null,
      publishedKey: s.publishedKey ?? null,
      status: s.status,
      updatedAt: s.updatedAt,
      body: s.body,
    })),
  };
}

export function bundleFileName(count: number): string {
  const day = new Date().toISOString().slice(0, 10);
  return `osler-bundle-${day}-${count}packs.json`;
}

export type BundleParseCode =
  | "notBundle"
  | "badVersion"
  | "empty"
  | "tooMany"
  | "tooManyAssets"
  | "brokenEntry"
  | "noBody"
  | "tooLarge"
  | "badAssetPath"
  | "zipTooLarge"
  | "zipTooManyEntries"
  | "zipUnpacksTooLarge";

export class BundleParseError extends Error {
  constructor(
    public readonly code: BundleParseCode,
    public readonly params: Record<string, string> = {},
  ) {
    super(`bundle:${code}`);
    this.name = "BundleParseError";
  }
}

const mb = (bytes: number): string => (bytes / 1e6).toFixed(1);

/** The archive itself, before its directory is read. */
export function assertZipArchiveSize(bytes: number): void {
  if (bytes > BUNDLE_MAX_ZIP_BYTES) {
    throw new BundleParseError("zipTooLarge", { size: mb(bytes), max: mb(BUNDLE_MAX_ZIP_BYTES) });
  }
}

/**
 * Entry count and declared unpacked size, both from the central directory —
 * no inflation needed, and the numbers in the message are the archive's own.
 */
export function assertZipBudget(input: { entryCount: number; uncompressedBytes: number }): void {
  if (input.entryCount > BUNDLE_MAX_ZIP_ENTRIES) {
    throw new BundleParseError("zipTooManyEntries", {
      count: String(input.entryCount),
      max: String(BUNDLE_MAX_ZIP_ENTRIES),
    });
  }
  if (input.uncompressedBytes > BUNDLE_MAX_UNCOMPRESSED_BYTES) {
    throw new BundleParseError("zipUnpacksTooLarge", {
      size: mb(input.uncompressedBytes),
      max: mb(BUNDLE_MAX_UNCOMPRESSED_BYTES),
    });
  }
}

/** Parse + shape-check an uploaded bundle file. Throws BundleParseError. */
export function parseBundleFile(text: string): ContentBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BundleParseError("notBundle");
  }
  if (!parsed || typeof parsed !== "object") throw new BundleParseError("notBundle");
  const bundle = parsed as Record<string, unknown>;
  if (bundle.format !== BUNDLE_FORMAT) throw new BundleParseError("notBundle");
  if (bundle.version !== BUNDLE_VERSION) {
    throw new BundleParseError("badVersion", { version: String(bundle.version), expected: String(BUNDLE_VERSION) });
  }
  if (!Array.isArray(bundle.packs) || bundle.packs.length === 0) throw new BundleParseError("empty");
  if (bundle.packs.length > BUNDLE_MAX_PACKS) {
    throw new BundleParseError("tooMany", { count: String(bundle.packs.length), max: String(BUNDLE_MAX_PACKS) });
  }
  const packs: BundlePack[] = [];
  for (const entry of bundle.packs) {
    if (!entry || typeof entry !== "object") throw new BundleParseError("brokenEntry");
    const e = entry as Record<string, unknown>;
    // A bidi override in a title makes the admin list lie about what a pack is
    // called; controls are dropped the same way.
    const title = stripUnsafeText(typeof e.title === "string" && e.title ? e.title : "?");
    if (typeof e.body !== "string" || !e.body) throw new BundleParseError("noBody", { title });
    if (e.body.length > BUNDLE_MAX_BODY_BYTES) throw new BundleParseError("tooLarge", { title });
    let assets: BundleAsset[] | undefined;
    if (e.assets !== undefined) {
      if (!Array.isArray(e.assets)) throw new BundleParseError("brokenEntry");
      if (e.assets.length > BUNDLE_MAX_ASSETS) throw new BundleParseError("tooManyAssets", { title, max: String(BUNDLE_MAX_ASSETS) });
      assets = [];
      for (const a of e.assets) {
        if (!a || typeof a !== "object") throw new BundleParseError("brokenEntry");
        const r = a as Record<string, unknown>;
        if (typeof r.path !== "string" || !r.path) throw new BundleParseError("brokenEntry");
        // A control character in a path would reach an R2 key, a DOM attribute
        // and a log line; refuse it here rather than per-asset on the server.
        if (hasControlChars(r.path)) {
          throw new BundleParseError("badAssetPath", { path: r.path.slice(0, 80) });
        }
        // Bidi overrides are stripped rather than refused: they are a display
        // trick, and the path itself is still the author's.
        const safePath = stripUnsafeText(r.path);
        if (typeof r.dataUri !== "string" && typeof r.text !== "string") throw new BundleParseError("brokenEntry");
        assets.push({
          path: safePath,
          ...(typeof r.dataUri === "string" ? { dataUri: r.dataUri } : {}),
          ...(typeof r.text === "string" ? { text: r.text } : {}),
        });
      }
    }
    packs.push({
      id: typeof e.id === "string" ? e.id : "",
      contentType: typeof e.contentType === "string" ? e.contentType : "",
      title: typeof e.title === "string" ? stripUnsafeText(e.title) : "",
      language: e.language === "ar" ? "ar" : "en",
      targetPath: typeof e.targetPath === "string" ? e.targetPath : null,
      publishedKey: typeof e.publishedKey === "string" ? e.publishedKey : null,
      status: typeof e.status === "string" ? e.status : "",
      updatedAt: typeof e.updatedAt === "number" ? e.updatedAt : null,
      body: e.body,
      ...(assets ? { assets } : {}),
    });
  }
  return { format: BUNDLE_FORMAT, version: BUNDLE_VERSION, exportedAt: typeof bundle.exportedAt === "number" ? bundle.exportedAt : 0, packs };
}
