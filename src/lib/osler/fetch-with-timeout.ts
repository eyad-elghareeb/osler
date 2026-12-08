/**
 * fetch() with a hard deadline, body included.
 *
 * A request that never settles is the one failure mode no caller can recover
 * from: there is no rejection to catch, no retry to schedule and no error to
 * show, so an exam autosave spinner, a submit or a sync pass just waits
 * forever. The browser's own network timeouts are minutes long, and on a
 * half-open connection or a captive portal some platforms never fire one at
 * all.
 *
 * The body is read here on purpose. Aborting once the headers arrive would
 * still leave a stalled body hanging the caller.
 *
 * `config.ts` already bounds its own config fetch with AbortSignal.timeout;
 * this is the same idea for the account/content API, where the callers are the
 * ones with something at stake (an exam attempt that must not hang).
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class RequestTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms`);
    this.name = "RequestTimeoutError";
  }
}

export interface TimedTextResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  text: string;
}

export async function fetchTextWithTimeout(
  fetchImpl: typeof fetch,
  input: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<TimedTextResponse> {
  const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal, ...rest } = init;

  // A caller that brought its own signal owns cancellation: adding a second
  // deadline would abort work it deliberately allowed to run long.
  if (signal) {
    const response = await fetchImpl(input, { ...rest, signal });
    return {
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      text: await response.text(),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(input, { ...rest, signal: controller.signal });
    const text = await response.text();
    return { ok: response.ok, status: response.status, headers: response.headers, text };
  } catch (error) {
    // Both a stalled connection and a stalled body surface as an abort here.
    if (controller.signal.aborted) throw new RequestTimeoutError(timeoutMs);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
