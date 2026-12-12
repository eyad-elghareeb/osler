/**
 * Is this file a PDF?
 *
 * Deliberately dependency-free: the route helpers (`deep-link`, `navigation`)
 * and the PDFs shelf all need this one rule, and the article pipeline behind
 * `@/lib/osler/pdfs` is far too heavy to pull into a route table or a unit
 * test. `pdfs.ts` re-exports it, so callers that already import the shelf
 * helpers never need this module directly.
 */

/** True for a `.pdf` file path or filename. */
export function isPdfPath(file: string | null | undefined): boolean {
  return !!file && /\.pdf$/i.test(file);
}

/** The category prefixes a shelf path can be cut from, pdf first. */
export const PDF_KEY_PREFIXES = ["content-files/pdf/", "content-files/library/"] as const;

/**
 * The shelf path for a studio file's R2 key, or null when the key is not a PDF
 * the shelf can open.
 *
 * The shelf's `?article=` takes a path relative to the PDF category root, so
 * `content-files/pdf/cardiology/gold.pdf` opens as `cardiology/gold.pdf`. A key
 * still under the Library maps to the same relative path: the move into the pdf
 * category preserves folder structure, so a shelf link copied before the move
 * still resolves after it. Anything outside those two categories is null, which
 * hides the shelf controls instead of pointing them at a PDF that is not there.
 *
 * Lives here, next to `isPdfPath`, because the admin Content Studio needs this
 * rule without pulling in the article pipeline behind `./pdfs`.
 */
export function pdfShelfPath(r2Key: string | null | undefined): string | null {
  if (!r2Key || !isPdfPath(r2Key)) return null;
  const prefix = PDF_KEY_PREFIXES.find((candidate) => r2Key.startsWith(candidate));
  return prefix ? r2Key.slice(prefix.length) : null;
}
