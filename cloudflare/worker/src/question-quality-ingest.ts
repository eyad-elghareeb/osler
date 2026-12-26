/**
 * Question quality — the ingest half (D1 + R2).
 *
 * Called fire-and-forget from the sync PUT path after the push has committed,
 * so a slow or failing aggregation can never delay or fail a student's sync.
 * Everything it needs from the outside world is injected (see ItemStatsDeps):
 * this module holds no Worker globals and imports nothing from index.ts, the
 * same shape exams.ts uses to avoid a circular import.
 *
 * TWO ENTRY POINTS
 *   ingestSessionItemStats — the hot path: a handful of just-finished sessions
 *                            from one push.
 *   backfillQuestionItemStats — the bounded catch-up: one page of users' stored
 *                            `sessions` documents per cron run, so an instance
 *                            that upgrades mid-year fills its history without a
 *                            one-shot scan of every user.
 *
 * IDEMPOTENCY
 * `question_item_sources` holds one row per (user, session) already counted.
 * Every counter upsert carries `WHERE NOT EXISTS (... question_item_sources
 * ...)`, so a re-pushed session (the client retries a push it never saw
 * acknowledged) cannot double-count — the same guard question_choice_stats
 * uses. The source row is written LAST in the same batch.
 */

import { coalesce } from "./caching";
import { sessionPoints, type LearningPoint } from "./question-quality-ae";
import {
  emptyOptionMatrix,
  emptyTimeHistogram,
  parsePackAnswerKey,
  sessionItemCounters,
  sessionItemDeltas,
  type ItemStatsRow,
  type PackAnswerKey,
  type SessionRecord,
} from "./question-quality";

export interface ItemStatsDeps {
  /** The telemetry shard (falls back to the primary database). */
  db: D1Database;
  /** content_objects → the R2 key base for a pack uid, or null when unknown. */
  resolvePackBase(packUid: string): Promise<string | null>;
  /** Read an R2 object as text (null when absent). */
  readBody(key: string): Promise<string | null>;
  now(): number;
  log?(message: string, ...args: unknown[]): void;
  /** Optional Analytics Engine sink (slice 2). Present ONLY when the learning
   *  flag is on — the guard lives in the caller, so this module cannot write a
   *  point on an instance that never opted in. */
  emitLearningPoints?(points: LearningPoint[]): void;
  /**
   * Per-account contribution bound, supplied by the sync-push caller.
   *
   * The session records this module aggregates come from the student's own
   * device, and there is no way to prove they describe a real sitting — the
   * student's answers ARE the only source for per-question quality, so
   * authenticating them harder would not help. What CAN be bounded is how much
   * one account moves the aggregate: the caller caps sessions per account per
   * day and per pack per day, so a single student cannot manufacture enough
   * weight to flag a good question as broken (or a broken one as fine).
   *
   * Returning false skips that session — it is not counted and its source row
   * is not written, so a later legit push of the same session still lands once
   * the budget frees. Absent (the cron backfill path) means unbounded, because
   * the backfill reads sessions that are already stored and is bounded by its
   * own page size instead. */
  allowSession?(packUid: string): Promise<boolean>;
}

/** Sessions aggregated per push. A client normally pushes one or two finished
 *  sessions; the cap bounds a bulk restore from a fresh device. */
export const QQ_MAX_SESSIONS_PER_PUSH = 10;

/** How many finished sessions ONE account may contribute to the aggregates per
 *  day, and per pack per day.
 *
 *  The bound lives here, next to the contract it enforces (see
 *  ItemStatsDeps.allowSession), because it is part of what this module promises
 *  the numbers mean. It is a bound on INFLUENCE, not a security check: the
 *  session records come from the student's own device, so there is nothing to
 *  authenticate — and equally nothing stops a student fabricating sessions. One
 *  account cannot be allowed to manufacture enough weight to flag a sound
 *  question as broken for the teacher reading the panel.
 *
 *  Sized well above a heavy real study day (20–30 short sessions, usually across
 *  two or three packs) and well below what it takes to dominate a pack's
 *  per-question stats, which start at min-sample cohorts of other students. */
export const QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY = 60;
export const QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY = 20;

/** Answer-key cache: packs are re-read per push otherwise, and a class working
 *  through one pack would pay an R2 read per student. */
const KEY_CACHE_TTL_MS = 10 * 60_000;
const KEY_CACHE_MAX = 64;
const keyCache = new Map<string, { at: number; key: PackAnswerKey | null }>();

/** Test seam — the cache must not leak between cases. */
export function resetQuestionQualityCache(): void {
  keyCache.clear();
}

export async function loadPackAnswerKey(deps: ItemStatsDeps, packUid: string): Promise<PackAnswerKey | null> {
  const hit = keyCache.get(packUid);
  if (hit && deps.now() - hit.at < KEY_CACHE_TTL_MS) return hit.key;
  // Coalesced: a class finishing one pack together pushed at once, and
  // each push paid the registry read + R2 read the cache exists to avoid.
  return coalesce(`pack-answer-key|${packUid}`, async () => {
    const filled = keyCache.get(packUid);
    if (filled && deps.now() - filled.at < KEY_CACHE_TTL_MS) return filled.key;
    return readPackAnswerKey(deps, packUid);
  });
}

async function readPackAnswerKey(deps: ItemStatsDeps, packUid: string): Promise<PackAnswerKey | null> {
  let key: PackAnswerKey | null = null;
  try {
    const base = await deps.resolvePackBase(packUid);
    if (base) {
      // Students study the published slot; a pack still in draft (author
      // previewing on their own account) falls back to the draft copy.
      const body = (await deps.readBody(`${base}/published.json`)) ?? (await deps.readBody(`${base}/draft.json`));
      key = parsePackAnswerKey(body);
    }
  } catch (e) {
    deps.log?.("question-quality: answer key unavailable", packUid, e);
    key = null;
  }
  if (keyCache.size >= KEY_CACHE_MAX) {
    const oldest = keyCache.keys().next().value;
    if (oldest) keyCache.delete(oldest);
  }
  keyCache.set(packUid, { at: deps.now(), key });
  return key;
}

/** Completed sessions worth counting, newest first, capped. */
function completedSessions(records: Record<string, SessionRecord>, cap: number): Array<{ id: string; record: SessionRecord }> {
  const out: Array<{ id: string; record: SessionRecord }> = [];
  for (const [id, record] of Object.entries(records ?? {})) {
    if (!record || typeof record !== "object") continue;
    if (!record.completedAt) continue; // in-progress sessions autosave constantly
    if (!Array.isArray(record.questionRefs) || record.questionRefs.length === 0) continue;
    if (record.deletedAt) continue;
    out.push({ id: typeof record.id === "string" && record.id ? record.id : id, record });
  }
  out.sort((a, b) => (Number(b.record.completedAt) || 0) - (Number(a.record.completedAt) || 0));
  return out.slice(0, cap);
}

/** Sessions in `candidates` that have no source row yet. */
async function uncountedSessions(deps: ItemStatsDeps, userId: string, candidates: Array<{ id: string; record: SessionRecord }>): Promise<Array<{ id: string; record: SessionRecord }>> {
  if (!candidates.length) return [];
  const ids = candidates.map((c) => c.id);
  const rows = await deps.db
    .prepare(`SELECT session_id FROM question_item_sources WHERE user_id = ? AND session_id IN (${ids.map(() => "?").join(",")})`)
    .bind(userId, ...ids)
    .all<{ session_id: string }>();
  const seen = new Set((rows.results || []).map((r) => r.session_id));
  return candidates.filter((c) => !seen.has(c.id));
}

/**
 * Aggregate a set of finished sessions for one user.
 * Never throws: the caller is a `waitUntil` on the sync response.
 */
export async function ingestSessionItemStats(
  deps: ItemStatsDeps,
  userId: string,
  records: Record<string, SessionRecord>,
  opts: { maxSessions?: number; nowMs?: number } = {},
): Promise<{ sessions: number; items: number; skipped: number }> {
  const empty = { sessions: 0, items: 0, skipped: 0 };
  try {
    const candidates = completedSessions(records, opts.maxSessions ?? QQ_MAX_SESSIONS_PER_PUSH);
    if (!candidates.length) return empty;
    const fresh = await uncountedSessions(deps, userId, candidates);
    if (!fresh.length) return empty;

    // Answer keys first: a pack whose key is missing contributes nothing, and
    // counting it as done would lose those sessions forever.
    const keys = new Map<string, PackAnswerKey>();
    const packUids = new Set<string>();
    for (const { record } of fresh) {
      for (const ref of record.questionRefs ?? []) {
        if (typeof ref?.sourceUid === "string" && ref.sourceUid) packUids.add(ref.sourceUid);
      }
      if (record.packUid) packUids.add(record.packUid);
    }
    for (const uid of packUids) {
      const key = await loadPackAnswerKey(deps, uid);
      if (key) keys.set(uid, key);
    }
    if (!keys.size) return empty;

    const nowMs = opts.nowMs ?? deps.now();
    const usable: Array<{ id: string; deltas: ReturnType<typeof sessionItemDeltas>; record: SessionRecord }> = [];
    let skipped = 0;
    for (const { id, record } of fresh) {
      const deltas = sessionItemDeltas(record, keys);
      if (!deltas.length) { skipped += 1; continue; }
      // Contribution bound (see ItemStatsDeps.allowSession): checked per
      // session, after the answer-key check so a session that could not count
      // anyway never spends the account's budget.
      if (deps.allowSession) {
        const packUid = typeof record.packUid === "string" && record.packUid ? record.packUid : (deltas[0]?.packUid ?? "");
        if (!(await deps.allowSession(packUid))) { skipped += 1; continue; }
      }
      usable.push({ id, deltas, record });
    }
    if (!usable.length) return empty;

    const statements: D1PreparedStatement[] = [];
    let itemRows = 0;
    // Matrices start as a full zero grid so every json_set path below is an
    // in-range update rather than an append.
    const zeroMatrix = JSON.stringify(emptyOptionMatrix());
    const zeroTimes = JSON.stringify(emptyTimeHistogram());
    for (const session of usable) {
      const counters = sessionItemCounters(session.deltas);
      for (const c of counters) {
        itemRows += 1;
        // Create the row if this item is new; a conflict writes nothing, so
        // the steady state stays one billed row per item per session.
        statements.push(
          deps.db.prepare(
            `INSERT INTO question_item_stats
               (pack_uid, item_id, attempts, correct, wrong, skipped, ms_sum, ms_count, flag_count, revealed_count, options_json, time_json, updated_at)
             VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?, ?)
             ON CONFLICT(pack_uid, item_id) DO NOTHING`
          ).bind(c.packUid, c.itemId, zeroMatrix, zeroTimes, nowMs),
        );
        // Counters as increments and each affected matrix cell incremented IN
        // PLACE with json_set: one statement, one billed write, and no
        // read-then-write window for a concurrent session to overwrite.
        const sets: string[] = [
          "attempts = attempts + 1",
          "correct = correct + ?",
          "wrong = wrong + ?",
          "skipped = skipped + ?",
          "ms_sum = ms_sum + ?",
          "ms_count = ms_count + ?",
          "flag_count = flag_count + ?",
          "revealed_count = revealed_count + ?",
        ];
        for (const cell of c.cells) {
          const path = `'$[${cell.option}][${cell.bucket}]'`;
          sets.push(
            `options_json = json_set(options_json, ${path}, COALESCE(json_extract(options_json, ${path}), 0) + 1)`,
          );
        }
        if (c.timeBucket != null) {
          const path = `'$[${c.timeBucket}]'`;
          sets.push(`time_json = json_set(time_json, ${path}, COALESCE(json_extract(time_json, ${path}), 0) + 1)`);
        }
        sets.push("updated_at = ?");
        statements.push(
          deps.db.prepare(
            `UPDATE question_item_stats SET ${sets.join(", ")}
             WHERE pack_uid = ? AND item_id = ?
               AND NOT EXISTS (SELECT 1 FROM question_item_sources WHERE user_id = ? AND session_id = ?)`
          ).bind(
            c.correct, c.wrong, c.skipped, c.msSum, c.msCount, c.flagCount, c.revealCount,
            nowMs, c.packUid, c.itemId, userId, session.id,
          ),
        );
      }
      statements.push(
        deps.db.prepare(
          `INSERT INTO question_item_sources (user_id, session_id, pack_uid, items, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_id, session_id) DO NOTHING`
        ).bind(userId, session.id, session.record.packUid ?? "", counters.length, nowMs),
      );
    }
    if (!statements.length) return empty;
    await deps.db.batch(statements);
    // Analytics Engine points are emitted only AFTER the counters committed, so
    // a failed write can never leave AE holding answers the rollup does not
    // have. Best-effort by contract: the emitter swallows its own failures.
    if (deps.emitLearningPoints) {
      try {
        const points: LearningPoint[] = [];
        for (const session of usable) {
          points.push(...sessionPoints(session.record.packUid ?? "", session.deltas.map((d) => ({
            itemId: d.itemId,
            correct: d.correct,
            answered: d.answered,
            choice: d.choice,
            ms: d.ms,
            revealed: d.revealed,
            flagged: d.flagged,
          })), { mode: session.record.mode, source: "qbank" }));
        }
        if (points.length) deps.emitLearningPoints(points);
      } catch (e) {
        deps.log?.("question-quality: learning points failed", e);
      }
    }
    return { sessions: usable.length, items: itemRows, skipped };
  } catch (e) {
    deps.log?.("question-quality: ingest failed", userId, e);
    return empty;
  }
}

/**
 * Bounded catch-up over sessions already stored before this feature existed.
 * One page of users per cron run, cursor in analytics_job_state so each run
 * continues where the last stopped. Reads are the cheap side of D1's budget
 * (5M rows/day free); the write side is already covered by the per-session
 * guard, so re-reading a user costs nothing.
 */
export async function backfillQuestionItemStats(
  deps: ItemStatsDeps & {
    /** One page of stored session documents, ordered by user id after the cursor. */
    listSessionDocuments(cursor: string | null, limit: number): Promise<Array<{ user_id: string; payload: Record<string, SessionRecord> }>>;
  },
  opts: { limit?: number } = {},
): Promise<{ users: number; sessions: number; cursor: string | null }> {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  try {
    const state = await deps.db
      .prepare("SELECT value FROM analytics_job_state WHERE name = 'question_item_backfill'")
      .first<{ value: string }>();
    const cursor = state?.value ?? null;
    const page = await deps.listSessionDocuments(cursor, limit);
    if (!page.length) {
      // Wrap around to the start: a new cohort's history gets picked up on the
      // next sweep instead of the job parking forever at the end.
      await deps.db
        .prepare("INSERT INTO analytics_job_state (name, value, updated_at) VALUES ('question_item_backfill', '', ?) ON CONFLICT(name) DO UPDATE SET value = '', updated_at = excluded.updated_at")
        .bind(deps.now())
        .run();
      return { users: 0, sessions: 0, cursor: null };
    }
    let sessions = 0;
    for (const doc of page) {
      const result = await ingestSessionItemStats(deps, doc.user_id, doc.payload, { maxSessions: 200 });
      sessions += result.sessions;
    }
    const next = page[page.length - 1].user_id;
    await deps.db
      .prepare("INSERT INTO analytics_job_state (name, value, updated_at) VALUES ('question_item_backfill', ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .bind(next, deps.now())
      .run();
    return { users: page.length, sessions, cursor: next };
  } catch (e) {
    deps.log?.("question-quality: backfill failed", e);
    return { users: 0, sessions: 0, cursor: null };
  }
}
