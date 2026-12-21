/**
 * Normalise a `?raw` source import before matching text in it.
 *
 * These guards read Worker sources as text and match multi-line snippets. A
 * checkout with `core.autocrlf=true` - the Windows default - hands them `\r\n`,
 * so every assertion that spans a line fails on that machine and passes in CI.
 * Four tests failed exactly that way on a colleague's checkout while CI was
 * green on the same commit, and normalising the text here makes the guard
 * depend on the code rather than on a git setting.
 *
 * A test that reads source and matches text is an AUDIT by the project's own
 * definition (see scripts/lib/claim.mjs), and this is the one kind of
 * brittleness an audit is allowed: it must normalise its input.
 */
export function sourceText(raw: unknown): string {
  return String(raw ?? "").replace(/\r\n/g, "\n");
}

/** Normalise every value of an `import.meta.glob(..., { query: "?raw" })` map. */
export function sourceMap(raw: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(raw).map(([path, text]) => [path, sourceText(text)]));
}
