/**
 * QBank per-question choice stats — client side.
 *
 * Pairs with the worker's /v1/qbank/stats endpoints (pre-aggregated anonymous
 * counters). Contract:
 *
 *   1. Report EVERY answered MCQ of a finished session. The worker dedupes
 *      per contributor — signed-in accounts by a server-side hash of their
 *      id, guests by a random localStorage UUID — so each user counts once
 *      per question no matter how many times they retake it or how many
 *      devices they use. Nothing here needs to know what was seen before.
 *   2. Send once per finished session. Choices accumulate in an in-memory
 *      buffer and flush as one small POST per pack on session end (plus a
 *      pagehide/visibility safety net so a hard close mid-review doesn't
 *      lose the buffer).
 *   3. Best-effort. Cloud disabled, offline, or rate-limited ⇒ silently
 *      dropped. This must never throw into the quiz flow.
 *   4. Reads are cached for 5 minutes — stats are eventually-consistent
 *      aggregates, so flipping between review screens costs zero requests.
 *      A successful flush drops the flushed packs' cache entries and bumps
 *      an epoch (subscribeStatsEpoch) so the consumer refetches — the
 *      review right after a session shows the user's own contribution.
 */

import {
  fetchQuestionStats,
  reportQuestionStats,
  type QuestionChoiceStats,
} from "@/lib/osler/cloud";
import { randomId } from "@/lib/osler/random";

export type { QuestionChoiceStats };
/** Pack uid → question id → aggregate. */
export type PackStats = Record<string, QuestionChoiceStats>;

const STATS_CACHE_TTL_MS = 5 * 60 * 1000;
const CONTRIBUTOR_ID_KEY = "osler-qstats-contributor-id";
/** Hard cap so a runaway loop can't grow the buffer unbounded. */
const BUFFER_LIMIT_PER_PACK = 500;
/** Per-POST answer cap — must stay ≤ the worker's QBANK_STATS_MAX_BATCH
 *  (250), which 413-refuses a larger batch and would lose the whole report. */
const MAX_ANSWERS_PER_POST = 250;

const epochListeners = new Set<() => void>();
let statsEpoch = 0;

/** Subscribe to post-flush invalidations. Callers (useQuestionStats) refetch
 *  so the review that follows a session shows the user's own contribution
 *  immediately instead of the pre-session cached snapshot. */
export function subscribeStatsEpoch(listener: () => void): () => void {
  epochListeners.add(listener);
  return () => epochListeners.delete(listener);
}

function bumpStatsEpoch(): void {
  statsEpoch++;
  for (const listener of epochListeners) listener();
}

/** uid → qid → [chosenIndex, optionsCount] */
const pending = new Map<string, Map<string, [number, number]>>();
const cache = new Map<string, { at: number; stats: PackStats }>();
let flushing = false;
let listenersBound = false;
let contributorId: string | null = null;

/**
 * Stable random contributor id for guest sessions (signed-in users are
 * keyed server-side instead). Random UUID, not tied to any account or PII.
 */
function ensureContributorId(): string {
  if (contributorId) return contributorId;
  try {
    const stored = window.localStorage.getItem(CONTRIBUTOR_ID_KEY);
    if (stored) return (contributorId = stored);
    const fresh = randomId();
    window.localStorage.setItem(CONTRIBUTOR_ID_KEY, fresh);
    return (contributorId = fresh);
  } catch {
    // Storage unavailable (private mode) ⇒ ephemeral id; dedup degrades to
    // per-page-load for guests, which is acceptable.
    return (contributorId = randomId());
  }
}

/**
 * Stable random contributor id for this device — also the guest's aid in
 * guest_presence (see guest-presence.ts). Signed-in users are keyed
 * server-side instead; this is only the guest identity. Random UUID, not
 * tied to any account or PII.
 */
export function getContributorId(): string {
  return ensureContributorId();
}

function bindLifecycleFlush(): void {
  if (listenersBound || typeof window === "undefined") return;
  listenersBound = true;
  const flush = () => void flushQuestionStats({ reason: "background" });
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
}

/** Queue one answered choice for the end-of-session report. */
export function queueChoiceStat(uid: string, qid: string, choice: number, optionsCount: number): void {
  if (!uid || !qid || !Number.isInteger(choice) || choice < 0 || optionsCount <= 0) return;
  bindLifecycleFlush();
  let answers = pending.get(uid);
  if (!answers) pending.set(uid, (answers = new Map()));
  if (answers.size >= BUFFER_LIMIT_PER_PACK && !answers.has(qid)) return;
  answers.set(qid, [choice, Math.min(optionsCount, 12)]);
}

/** POST every buffered choice as one report per pack. Concurrent calls
 *  collapse. `reason` "end" (default) — a session finished, so the consumer
 *  refetches to show the fresh aggregates. "background" — the lifecycle
 *  safety net (pagehide / tab hidden); the POST still protects the buffer,
 *  but no refetch is triggered since nobody is looking at the screen. */
export async function flushQuestionStats(opts: { reason?: "end" | "background" } = {}): Promise<void> {
  const { reason = "end" } = opts;
  if (flushing || pending.size === 0) return;
  flushing = true;
  const snapshot = [...pending];
  const aid = ensureContributorId();
  pending.clear();
  try {
    await Promise.all(
      snapshot.map(async ([uid, answers]) => {
        if (answers.size === 0) return;
        const entries: Array<[string, number, number]> = [...answers.entries()].map(([qid, v]) => [qid, v[0], v[1]]);
        try {
          // Split oversized sessions across POSTs — the worker refuses a
          // batch larger than MAX_ANSWERS_PER_POST, and one 413 must not
          // discard the entire report.
          for (let i = 0; i < entries.length; i += MAX_ANSWERS_PER_POST) {
            await reportQuestionStats(uid, aid, entries.slice(i, i + MAX_ANSWERS_PER_POST));
          }
          // This pack's aggregates just changed: drop the read cache so the
          // next fetch (the review after this session) serves fresh data.
          cache.delete(uid);
        } catch {
          // Dropped — best-effort by contract; the cache stays as-was.
        }
      }),
    );
  } finally {
    if (reason !== "background") bumpStatsEpoch();
    flushing = false;
  }
}

/** Cached aggregate fetch. Returns null when cloud is unavailable or the
 *  request fails — callers treat that as "no peer data". */
export async function getPackStats(uid: string): Promise<PackStats | null> {
  const hit = cache.get(uid);
  if (hit && Date.now() - hit.at < STATS_CACHE_TTL_MS) return hit.stats;
  try {
    const stats = await fetchQuestionStats(uid);
    cache.set(uid, { at: Date.now(), stats });
    return stats;
  } catch {
    return null;
  }
}
