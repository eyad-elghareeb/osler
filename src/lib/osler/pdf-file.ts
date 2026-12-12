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
