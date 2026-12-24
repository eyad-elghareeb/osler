// ---------------------------------------------------------------------------
// Idempotency cache for relay sends, kept separate from the SMTP machinery so
// it can be tested without a socket (same reason auth.ts exists).
//
// Why: the main Worker retries a send once when the first attempt fails
// transiently (timeout, 5xx), and the email queue retries whole jobs. Without
// dedupe, an attempt that actually delivered but whose response was lost
// mails the student twice — two login codes, two reset links (the second
// revoking the first). The caller sends an Idempotency-Key per logical
// message; a repeat of a key that already delivered answers from cache
// instead of sending again.
//
// Scope, honestly: this is an in-isolate, best-effort cache. A retry that
// lands on a different isolate, or after the TTL, can still duplicate. It
// covers the common case (the immediate retry, same isolate) and never makes
// anything worse: a key is only remembered after a successful delivery, so a
// failed send is always retryable.
// ---------------------------------------------------------------------------

export const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 1000;

/** key -> delivery timestamp (ms). Insertion-ordered for cheap eviction. */
const delivered = new Map<string, number>();

function prune(nowMs: number): void {
  for (const [key, at] of delivered) {
    if (nowMs - at < IDEMPOTENCY_TTL_MS) break;
    delivered.delete(key);
  }
  while (delivered.size > MAX_ENTRIES) {
    const oldest = delivered.keys().next().value;
    if (oldest === undefined) break;
    delivered.delete(oldest);
  }
}

/** True when this key already delivered inside the TTL — answer from cache,
 *  do not send again. Empty/absent keys never dedupe. */
export function alreadyDelivered(key: string | null | undefined, nowMs: number = Date.now()): boolean {
  if (!key) return false;
  prune(nowMs);
  const at = delivered.get(key);
  return at !== undefined && nowMs - at < IDEMPOTENCY_TTL_MS;
}

/** Remember a successful delivery under its key. Failures are never
 *  recorded: a retry after a real failure must be allowed to send. */
export function rememberDelivered(key: string | null | undefined, nowMs: number = Date.now()): void {
  if (!key) return;
  delivered.delete(key);
  delivered.set(key, nowMs);
  prune(nowMs);
}

/** Test hook: the cache is module state, so tests reset it between cases. */
export function resetIdempotencyCache(): void {
  delivered.clear();
}
