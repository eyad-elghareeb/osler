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
/** Keys are UUIDs the main Worker mints. A longer key is not one of
 *  ours, and remembering it would let a caller park megabyte strings
 *  in the cache a thousand at a time — it simply never dedupes. */
const MAX_KEY_CHARS = 200;

interface Delivered {
  at: number;
  /** What the key delivered (recipient/subject/body digest, built by
   *  the caller). The key alone used to dedupe: a key reused for a
   *  different message — a queue job re-minted, a caller bug — answered
   *  "sent" for mail that never went out, suppressing a reset link. */
  fingerprint: string;
}

/** key -> delivery. Insertion-ordered for cheap eviction. */
const delivered = new Map<string, Delivered>();

function usableKey(key: string | null | undefined): key is string {
  return typeof key === "string" && key.length > 0 && key.length <= MAX_KEY_CHARS;
}

function prune(nowMs: number): void {
  for (const [key, entry] of delivered) {
    if (nowMs - entry.at < IDEMPOTENCY_TTL_MS) break;
    delivered.delete(key);
  }
  while (delivered.size > MAX_ENTRIES) {
    const oldest = delivered.keys().next().value;
    if (oldest === undefined) break;
    delivered.delete(oldest);
  }
}

/** True when this key already delivered THIS message inside the TTL —
 *  answer from cache, do not send again. Empty/absent/over-long keys
 *  never dedupe, and neither does a key reused for another message. */
export function alreadyDelivered(
  key: string | null | undefined,
  fingerprint: string,
  nowMs: number = Date.now(),
): boolean {
  if (!usableKey(key)) return false;
  prune(nowMs);
  const entry = delivered.get(key);
  return entry !== undefined && entry.fingerprint === fingerprint && nowMs - entry.at < IDEMPOTENCY_TTL_MS;
}

/** Remember a successful delivery under its key. Failures are never
 *  recorded: a retry after a real failure must be allowed to send. */
export function rememberDelivered(
  key: string | null | undefined,
  fingerprint: string,
  nowMs: number = Date.now(),
): void {
  if (!usableKey(key)) return;
  delivered.delete(key);
  delivered.set(key, { at: nowMs, fingerprint });
  prune(nowMs);
}

/** Test hook: the cache is module state, so tests reset it between cases. */
export function resetIdempotencyCache(): void {
  delivered.clear();
}
