/**
 * Video playback formatting and resume rules.
 *
 * Pulled out of videos-studio.tsx (a 2.3k-line component) unchanged: these are
 * pure functions over numbers and a stored entry, so they can be tested without
 * a DOM, and the component keeps only the player wiring.
 */

/** Direct-file backends honor the full 0.25–4× range; YouTube's IFrame API
 *  caps at 2× and gets its own preset subset at the call site. */
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 4;
/** Fresh installs (and any undecodable stored value) start here. */
export const DEFAULT_SPEED = 1;

/** Resume only when past the intro seconds… */
export const RESUME_MIN_S = 5;
/** …and never into the last seconds (counts as finished). */
export const FINISH_MARGIN_S = 10;

export function clampRate(next: number): number {
  const rounded = Math.round(next * 100) / 100;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, rounded));
}

export function parseStoredRate(val: string | null | undefined): number {
  if (val == null) return DEFAULT_SPEED;
  const n = Number.parseFloat(val);
  if (!Number.isFinite(n)) return DEFAULT_SPEED;
  return clampRate(n);
}

/** "1x" / "1.5x" / "2.25x" — trims float drift from repeated ±0.1 steps. */
export function fmtRate(r: number): string {
  return `${String(Number.parseFloat(r.toFixed(2)))}x`;
}

/** Saved position → resume offset, or undefined when the video is fresh,
 *  barely started, or was left inside the finish margin (counts as done). */
export function resumeFromEntry(e: { t: number; d?: number } | null): number | undefined {
  if (!e || !Number.isFinite(e.t) || e.t < RESUME_MIN_S) return undefined;
  if (e.d != null && Number.isFinite(e.d) && e.d > 0 && e.t >= e.d - FINISH_MARGIN_S) return undefined;
  return Math.floor(e.t);
}

export function fmtTime(s: number): string {
  if (!isFinite(s) || s < 0) return "0:00";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec < 10 ? "0" : ""}${sec}`;
}


/** A YouTube video id as authored content may carry it: the id alphabet
 *  only. Anything else (slashes, `?`, `#`, whitespace, controls) is not
 *  an id — interpolated into a thumbnail/embed URL it would reshape the
 *  path or query of a third-party origin. The worker's content
 *  validation enforces the same shape at publish; this is the read-side
 *  twin for packs published before it did. */
export function isYouTubeVideoId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,32}$/.test(value);
}

/** A direct-file stream URL the player may load: an absolute http(s) URL
 *  with a host. A prefix check (`startsWith("http")`) also admits
 *  `http:…`, `httpx://…` and control-character smuggling, none of which
 *  is a stream address; parse it and judge the parsed shape. Returns the
 *  URL as authored (signed query strings must survive verbatim), or
 *  null. */
export function safeVideoStreamUrl(value: unknown): string | null {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || value !== value.trim()) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
    return value;
  } catch {
    return null;
  }
}
