/**
 * Google Translate (official `osler.google-translate`, off by default).
 * Uses Google Translate's free web endpoint — no API key, no account.
 * Unofficial: it may rate-limit or change, so callers show an honest
 * error.
 */

export const GOOGLE_TRANSLATE_PLUGIN_ID = "osler.google-translate";
export const GOOGLE_TRANSLATE_MAX_CHARS = 2000;

export type GoogleTranslateTarget = "ar" | "en";

/** Arabic-majority text → English, otherwise Arabic. */
export function googleTargetFor(text: string): GoogleTranslateTarget {
  const arabic = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return arabic > latin ? "en" : "ar";
}

export function parseGoogleTranslateResponse(data: unknown): string | null {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
  const parts = data[0]
    .map((segment) => (Array.isArray(segment) && typeof segment[0] === "string" ? segment[0] : ""))
    .join("");
  return parts.trim() ? parts : null;
}

export async function googleTranslate(
  text: string,
  target: GoogleTranslateTarget,
  signal?: AbortSignal,
): Promise<string> {
  // Truncation can split a surrogate pair (an emoji straddling the
  // cap, or one already split by the host's selection cap): a lone
  // surrogate makes encodeURIComponent throw URIError and the whole
  // translation fails. Drop unpaired halves before encoding.
  const capped = text.slice(0, GOOGLE_TRANSLATE_MAX_CHARS)
    .replace(/([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g, "$1");
  const url = "https://translate.googleapis.com/translate_a/single"
    + `?client=gtx&sl=auto&tl=${target}&dt=t&q=${encodeURIComponent(capped)}`;
  const response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
  if (!response.ok) throw new Error(`google-translate ${response.status}`);
  const parsed = parseGoogleTranslateResponse(await response.json());
  if (!parsed) throw new Error("google-translate empty");
  return parsed;
}
