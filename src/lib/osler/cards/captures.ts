import type { CaptureEntry, CaptureLibrary } from "./types";

/**
 * The press-kit capture library.
 *
 * `scripts/screenshot-press-kit.mjs` drives the app with a headless browser
 * and writes a curated set of surfaces into `public/press-kit/` with a
 * manifest next to them. The studio reads that manifest, so the device
 * frames show the real product instead of a placeholder - and a self-hoster
 * can refresh the set by re-running the capture against their own instance.
 */
export const CAPTURE_MANIFEST_URL = "/press-kit/manifest.json";

interface RawManifest {
  version?: number;
  generatedAt?: string;
  entries?: CaptureEntry[];
}

/** Read the capture library. An instance without one simply has no entries. */
export async function loadCaptureLibrary(signal?: AbortSignal): Promise<CaptureLibrary> {
  try {
    const response = await fetch(CAPTURE_MANIFEST_URL, { signal, cache: "no-cache" });
    if (!response.ok) return { entries: [] };
    const parsed = (await response.json()) as RawManifest | CaptureEntry[];
    const entries = Array.isArray(parsed) ? parsed : (parsed.entries ?? []);
    return {
      entries: entries.filter((entry) => typeof entry?.src === "string" && entry.src.length > 0),
    };
  } catch {
    return { entries: [] };
  }
}

/** Group the library by the form the capture was taken at. */
export function groupCaptures(entries: CaptureEntry[]) {
  return {
    phone: entries.filter((entry) => entry.form === "phone"),
    desktop: entries.filter((entry) => entry.form === "desktop"),
  };
}
