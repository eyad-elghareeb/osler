/**
 * Script detection.
 *
 * Deliberately its own module: `arabic.ts` imports `arabic-reshaper` and
 * `bidi-js` at module scope for PDF shaping, and a caller that only needs to
 * know whether a string contains Arabic (the qbank question renderer, which
 * uses it to decide text direction) should not pull those in. Re-exported from
 * `arabic.ts`, so existing imports keep working.
 */

/** True when the string contains any Arabic-block codepoint. */
export function hasArabic(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text);
}
