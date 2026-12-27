// JSON body refusal, shared by the main, AI and email workers.
//
// One implementation for every end of a service binding, like
// ai-usage.ts: the main worker refuses a duplicate key or a
// case-variant known field at its own edge (rounds 82/84), but the AI
// worker read its bodies with bare request.json() — last-value-wins,
// unbounded, no depth cap — so the seam that actually holds the
// provider keys was the one place the refusal did not reach
// (round 86), and the email relay behind it did the same with the
// recipient and the idempotency key (round 87). This module stands
// alone (no env, no tenant, no sync imports) so the side workers can
// import it without pulling the main worker's HTTP plumbing into
// their bundles; http.ts re-exports these names so existing call
// sites do not move.

/** A body the reader refused on purpose — duplicate key, case-variant
 *  known field, too large, too deep — as opposed to a body that merely
 *  failed to parse. The distinction is the whole point: an empty or
 *  malformed optional body may fall back to defaults, but a refusal
 *  names a field the caller sent and the route must not proceed as if
 *  it had never arrived. `{"category":"questions","category":"all"}`
 *  swallowed into `{}` reindexed every category; a publish body
 *  swallowed the same way published with default switches; a push
 *  unsubscribe swallowed into null deleted every subscription. Every
 *  catch around a body reader therefore rethrows this type (see
 *  bodyFallback / rethrowBodyRefusal), and the fetch entry answers it
 *  with its own status and message. */
export class BodyRefusalError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "BodyRefusalError";
    this.status = status;
  }
}
/** The catch handler for an optional body: empty/malformed falls back,
 *  a refusal rethrows. Use instead of `.catch(() => null)` / `({})`,
 *  which cannot tell the two apart. */
export function bodyFallback<T>(fallback: T): (error: unknown) => T {
  return (error) => {
    if (error instanceof BodyRefusalError) throw error;
    return fallback;
  };
}
/** Same rule inside a try/catch that has its own fallback assignment. */
export function rethrowBodyRefusal(error: unknown): void {
  if (error instanceof BodyRefusalError) throw error;
}

/** The first key repeated inside one JSON object, or null when every
 *  object names each key once. `JSON.parse` reads a repeat
 *  last-value-wins, so `{"dryRun":true,"dryRun":false}` wrote while a
 *  caller — or an audit log reading the body first-value-wins —
 *  believed it was a rehearsal, and `{"cohort":"2026","cohort":"all"}`
 *  widened past the scope the first spelling named. No producer in
 *  this codebase can emit a repeat (`JSON.stringify` cannot), so any
 *  repeat, identical or not, is refused rather than guessed at.
 *  Escaped spellings decode before comparison (`"dry\u0052un"` is
 *  `dryRun`). Malformed text answers null: `JSON.parse` right after
 *  refuses it, and this scan must never invent a verdict on text that
 *  is not JSON. String values are skipped with `indexOf`, so a
 *  multi-megabyte base64 upload costs a native scan, not a JS loop. */
export function duplicateJsonKey(text: string): string | null {
  return scanJson(text)?.duplicate ?? null;
}
/** The known-field table plus a caller's own consequential fields.
 *  A side worker's envelope fields (the AI worker's funding/provider,
 *  the email relay's to/idempotencyKey, …) are not in the main table
 *  on purpose: a content pack or sync document may legitimately
 *  carry a "Model" or "Text" key as data, and only the seam that
 *  reads those fields by exact spelling may refuse their variants.
 *  Names over 18 chars would skip the scan's length gate, so keep
 *  extras short. */
function knownFields(extra?: readonly string[]): ReadonlyMap<string, string> {
  if (!extra?.length) return KNOWN_FIELD_BY_LOWER;
  return new Map([
    ...KNOWN_FIELD_BY_LOWER,
    ...extra.map((name) => [name.toLowerCase(), name] as const),
  ]);
}
/** Body fields a reader looks up by exact spelling where ignoring a
 *  case variant widens, publishes, destroys or mis-scopes instead of
 *  merely failing: `{"DryRun":true}` wrote, `{"Cohort":"2026"}`
 *  answered unscoped, `{"Confirm":true}` never confirmed. Add a new
 *  consequential reader's field here: a name missing from the table
 *  only loses the refusal below, it never breaks the exact spelling.
 *  Deliberately not every field — content data and record-id maps
 *  legitimately carry unknown keys, including keys differing only by
 *  case, and those stay untouched. */
const KNOWN_FIELD_BY_LOWER = new Map(
  [
    "allowMove", "bodyUploadId", "cohort", "cohortId", "confirm",
    "continueToken", "dryRun", "examId", "expectedUpdatedAt", "force",
    "limit", "overwrite", "packUid", "publishImmediately", "role",
    "scope", "semesterId", "status", "subjectId", "undoGuard",
    "uploadId", "userId", "validateFirst",
  ].map((name) => [name.toLowerCase(), name] as const),
);
/** The canonical spelling of the first known field sent under a case
 *  variant, or null when every known field is exact. Same malformed-
 *  text contract as duplicateJsonKey. */
export function caseVariantJsonKey(text: string, extraKnownFields?: readonly string[]): string | null {
  return scanJson(text, knownFields(extraKnownFields))?.variant?.canonical ?? null;
}
/** One pass answering the questions safeParseJSON asks — duplicate
 *  key, case-variant known field and nesting depth — or null on
 *  malformed text. The depth half used to be jsonDepth's
 *  char-by-char loop over the whole body: 83ms on a 29MB upload body
 *  where this scan, skipping string values with indexOf, measures
 *  1ms (round 82 bench, median of 5). The variant check is one map
 *  lookup per short key; longer keys (record ids) skip it. */
function scanJson(
  text: string,
  known: ReadonlyMap<string, string> = KNOWN_FIELD_BY_LOWER,
): { duplicate: string | null; variant: { key: string; canonical: string } | null; depth: number } | null {
  type Frame = { object: true; keys: Set<string>; expectKey: boolean } | { object: false };
  const stack: Frame[] = [];
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      for (;;) {
        end = text.indexOf('"', end);
        if (end === -1) return null;
        let backslashes = 0;
        for (let k = end - 1; k > i && text[k] === "\\"; k--) backslashes++;
        if (backslashes % 2 === 0) break;
        end++;
      }
      const top = stack[stack.length - 1];
      if (top?.object && top.expectKey) {
        const raw = text.slice(i + 1, end);
        let key = raw;
        if (raw.includes("\\")) {
          try { key = JSON.parse(`"${raw}"`) as string; } catch { return null; }
        }
        if (top.keys.has(key)) return { duplicate: key, variant: null, depth };
        if (key.length <= 18) {
          const canonical = known.get(key.toLowerCase());
          if (canonical !== undefined && canonical !== key) {
            return { duplicate: null, variant: { key, canonical }, depth };
          }
        }
        top.keys.add(key);
        top.expectKey = false;
      }
      i = end + 1;
    } else if (ch === "{") {
      stack.push({ object: true, keys: new Set(), expectKey: true });
      if (stack.length > depth) depth = stack.length;
      i++;
    } else if (ch === "[") {
      stack.push({ object: false });
      if (stack.length > depth) depth = stack.length;
      i++;
    } else if (ch === "}" || ch === "]") {
      if (!stack.length) return null;
      stack.pop();
      i++;
    } else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectKey = true;
      i++;
    } else {
      i++;
    }
  }
  return { duplicate: null, variant: null, depth };
}
export function safeParseJSON(text: string, maxDepth = 32, extraKnownFields?: readonly string[]): any {
  const scan = scanJson(text, knownFields(extraKnownFields));
  if (scan && scan.depth > maxDepth) throw new BodyRefusalError("JSON is too deeply nested");
  const duplicate = scan?.duplicate ?? null;
  if (duplicate !== null) {
    const named = /^[A-Za-z0-9_$-]{1,64}$/.test(duplicate) ? ` "${duplicate}"` : "";
    throw new BodyRefusalError(`Duplicate JSON key${named} must appear once`);
  }
  const variant = scan?.variant ?? null;
  if (variant !== null) {
    // The canonical spelling comes from the table above, so it is
    // always safe to name; the sent spelling is echoed only when it
    // is plain ASCII, never raw caller bytes into an error/log.
    const sent = /^[A-Za-z0-9_$-]{1,64}$/.test(variant.key) ? `"${variant.key}" ` : "";
    throw new BodyRefusalError(`JSON key ${sent}must use its exact spelling "${variant.canonical}"`);
  }
  return JSON.parse(text);
}

/** Read and parse a JSON request body under a byte cap, streaming so
 *  an oversized body is refused (413) without first being buffered
 *  whole. The main worker's reader also decompresses gzip, which its
 *  sync client sends; the side workers' only caller is the main
 *  worker over a service binding (or the relay URL) and never
 *  gzips, so this reader is the plain half. A refusal throws
 *  BodyRefusalError; a merely malformed
 *  body throws the SyntaxError JSON.parse raised, and the caller
 *  decides which of those is a fallback and which is an answer. */
export async function readBoundedJson(
  request: Request,
  maxBytes: number,
  extraKnownFields?: readonly string[],
): Promise<any> {
  const declaredLength = Number(request.headers.get("content-length") || "0");
  if (declaredLength > maxBytes) throw new BodyRefusalError("Request body is too large", 413);
  const body = request.body;
  if (!body) return safeParseJSON("", 32, extraKnownFields);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new BodyRefusalError("Request body is too large", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return safeParseJSON(text, 32, extraKnownFields);
}
