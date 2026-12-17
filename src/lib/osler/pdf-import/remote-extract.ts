/**
 * Which reader parses a PDF: the Worker's, or the one in this browser.
 *
 * There are two extractors. The browser's is 1,400 lines of hand-written PDF
 * parsing (page tree, FlateDecode, ToUnicode CMaps, encrypted files refused by
 * name) because the app is a static export and cannot lean on a library at
 * runtime. The Worker has unpdf, which is the same PDF.js text layer without
 * any of that maintenance.
 *
 * The slice: prefer the Worker, keep the browser reader as the fallback. That
 * means the decision here is deliberately conservative — anything that is not
 * a clean "the Worker answered" falls back, because a failed import is worse
 * than a slower one.
 *
 * Nothing in this module touches the network. The caller passes a fetch, so the
 * rules can be tested without one.
 */

export interface RemotePdfResult {
  pageCount: number;
  /** Per-page text; index 0 = page 1. */
  pages: string[];
  truncated: boolean;
}

export interface RemotePdfOutcome {
  /** The Worker answered with text. */
  ok: boolean;
  result?: RemotePdfResult;
  /** Why it did not, as a code the caller can log or show. */
  reason?: "disabled" | "no-cloud" | "too-large" | "refused" | "network" | "empty";
}

/** The instance config key that turns the Worker path off for a release. */
export const REMOTE_PDF_CONFIG_KEY = "workerPdfExtraction";

/**
 * Whether to try the Worker first.
 *
 * Off when the instance has no cloud (the request has nowhere to go), when the
 * operator turned it off, and when the file is bigger than the endpoint accepts
 * — there is no point uploading 40 MB to be told no.
 */
export function shouldTryRemote(input: {
  cloudEnabled: boolean;
  flag?: unknown;
  byteLength: number;
  maxBytes: number;
}): RemotePdfOutcome {
  if (input.flag === false) return { ok: false, reason: "disabled" };
  if (!input.cloudEnabled) return { ok: false, reason: "no-cloud" };
  if (input.byteLength <= 0) return { ok: false, reason: "empty" };
  if (input.byteLength > input.maxBytes) return { ok: false, reason: "too-large" };
  return { ok: true };
}

/** Shape check on the endpoint's answer. A 200 with the wrong body is a
 *  refusal, not a result: the browser reader would produce something sane from
 *  the same file. */
export function parseRemoteResult(body: unknown): RemotePdfOutcome {
  const value = (body && typeof body === "object" ? body : null) as Partial<RemotePdfResult> | null;
  if (!value || !Array.isArray(value.pages) || typeof value.pageCount !== "number") {
    return { ok: false, reason: "refused" };
  }
  const pages = value.pages.filter((page): page is string => typeof page === "string");
  if (!pages.some((page) => page.trim().length > 0)) return { ok: false, reason: "refused" };
  return {
    ok: true,
    result: { pageCount: value.pageCount, pages, truncated: value.truncated === true },
  };
}

/**
 * Ask the Worker for the text.
 *
 * Never throws: a network failure, a 4xx, a timeout or a body that is not the
 * expected shape all come back as `{ ok: false }` so the caller can fall back
 * without a try/catch of its own.
 */
export async function extractPdfTextRemote(input: {
  bytes: Uint8Array;
  cloudEnabled: boolean;
  flag?: unknown;
  maxBytes: number;
  maxPages?: number;
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  endpoint: string;
  token?: string | null;
  timeoutMs?: number;
}): Promise<RemotePdfOutcome> {
  const gate = shouldTryRemote({
    cloudEnabled: input.cloudEnabled,
    flag: input.flag,
    byteLength: input.bytes.byteLength,
    maxBytes: input.maxBytes,
  });
  if (!gate.ok) return gate;

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), input.timeoutMs ?? 60_000) : null;
  try {
    const query = input.maxPages && input.maxPages > 0 ? `?maxPages=${encodeURIComponent(String(input.maxPages))}` : "";
    const headers: Record<string, string> = { "content-type": "application/pdf" };
    if (input.token) headers.authorization = `Bearer ${input.token}`;
    const response = await input.fetchImpl(`${input.endpoint}/v1/pdf/text${query}`, {
      method: "POST",
      headers,
      // A Uint8Array is a valid body at runtime; the DOM lib's BodyInit is
      // narrower than what fetch accepts for a binary payload.
      body: input.bytes as unknown as BodyInit,
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) return { ok: false, reason: "refused" };
    const body = await response.json().catch(() => null);
    return parseRemoteResult(body);
  } catch {
    return { ok: false, reason: "network" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
