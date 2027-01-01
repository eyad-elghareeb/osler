/**
 * The loop: every answered item, and the percentile that comes out of it.
 *
 * This is the item where the current product ships a number that is not real —
 * `Math.round(pct * 0.9 + 5)`, the student's own score with a nudge, in three
 * places including the PDF export. The replacement has to be right about three
 * things, and each of them is a rule here rather than a formula at a call site:
 *
 *   * the peer set is the batch AND the semester AND the pack — a percentile
 *     against everyone in the college is not a percentile, it is a ranking of
 *     strangers taking different exams;
 *   * a peer set under `MIN_PEER_SET` students produces NO number. Not a
 *     rounded one, not a range, not "top 10%": with 4 peers a percentile is a
 *     coin flip wearing a statistic's clothes, and a student who acts on it
 *     studies the wrong thing;
 *   * the ingest is idempotent on `(user_id, source, session_id, item_id)`,
 *     because a device that never saw an acknowledgement re-sends the session.
 *
 * The histogram is `score_buckets`: ten buckets of ten percent each, per
 * (batch, semester, source, item key). It is a count table, not a list of
 * scores, so it costs ten rows per pack per cohort rather than one row per
 * student per attempt — which is the difference between a table that fits the
 * D1 write budget and one that does not.
 */

import { coalesce } from "./caching";

/** Below this many peers, there is no percentile. 30 is the design's floor: a
 *  class of 30 is the smallest set where a decile is not one person. */
export const MIN_PEER_SET = 30;

/** Which of the ten buckets a percentage falls in: 0-9, 100 in the top one. */
export function bucketOf(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  const clamped = Math.max(0, Math.min(100, percent));
  // 100 belongs to the top bucket, not to a bucket that does not exist.
  return Math.min(9, Math.floor(clamped / 10));
}

export interface BucketCounts {
  /** `n` per bucket index 0-9. Missing indexes count as zero. */
  buckets: readonly number[];
}

/**
 * A student's percentile inside their peer set, or null when the set is too
 * small to say anything.
 *
 * Percentile rank is the share of peers strictly below, plus half the peers on
 * the same score — the standard mid-rank treatment, and the one that does not
 * award the top student 100th percentile in a set where everyone else scored
 * the same.
 *
 * `peers` counts the students in the set INCLUDING this one, which is what the
 * histogram holds. The floor is applied to that count, not to `peers - 1`: a
 * class of exactly 30 is allowed, and the rule is about how many people the
 * number describes.
 */
export function percentileFor(input: { percent: number; buckets: readonly number[]; peers: number }): number | null {
  const peers = Math.max(0, Math.floor(input.peers));
  if (peers < MIN_PEER_SET) return null;
  const total = input.buckets.reduce((sum, n) => sum + (Number.isFinite(n) && n > 0 ? n : 0), 0);
  // The histogram and the peer count disagreeing means one of them is stale. A
  // percentile computed against a histogram that does not add up is worse than
  // none, so refuse rather than normalise the difference away.
  if (total !== peers) return null;
  const bucket = bucketOf(input.percent);
  let below = 0;
  for (let i = 0; i < bucket; i += 1) below += Number(input.buckets[i]) || 0;
  const same = Number(input.buckets[bucket]) || 0;
  // The histogram has to contain this student. If their own bucket is empty, it
  // does not describe the set they are in — a score read from one write and a
  // histogram from another, or a stale one — and the number it would produce is
  // a 100th percentile that means nothing.
  if (same < 1) return null;
  // This student is one of `same`, so half of the others share their score.
  const equal = Math.max(0, same - 1);
  return Math.round(((below + equal / 2) / peers) * 1000) / 10;
}

/* ─────────────────────────────── ingest ─────────────────────────────── */

export interface AttemptItemInput {
  source: "session" | "exam";
  sessionId: string;
  examId?: string | null;
  packUid: string;
  itemId: string;
  itemIndex?: number | null;
  correct: boolean;
  skipped: boolean;
  chosen?: string | null;
  ms?: number | null;
  flagged: boolean;
  revealed: boolean;
}

export function parseAttemptItem(raw: unknown): { ok: true; item: AttemptItemInput } | { ok: false; code: string } {
  if (!raw || typeof raw !== "object") return { ok: false, code: "invalid_body" };
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max = 128) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
  const source = r.source === "exam" ? "exam" : r.source === "session" ? "session" : null;
  if (!source) return { ok: false, code: "invalid_source" };
  const sessionId = str(r.sessionId);
  const packUid = str(r.packUid);
  const itemId = str(r.itemId);
  if (!sessionId || !packUid || !itemId) return { ok: false, code: "invalid_item" };
  // Bounded, not merely finite: these land in INTEGER columns and a running
  // ms_sum, so an absurd value (1e15) either fails the D1 bind for the whole
  // batch or permanently skews the pack's timing counters. A week on one
  // question and a 100k-item pack are already far past any real session, so
  // past the cap the field is dropped, not the item.
  const int = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : null);
  const itemIndex = int(r.itemIndex, 100_000);
  const ms = int(r.ms, 7 * 24 * 3600_000);
  // The outcome flags are the record, not telemetry: read as
  // `=== true || === 1`, correct: "true" recorded a wrong answer in
  // the student's stats and the pack counters, answering ok. Absent
  // is false and 0/1 stay (the stored column's spelling, as pinned);
  // every other present spelling refuses the item.
  const flag = (v: unknown): boolean | null =>
    v === undefined || v === false || v === 0 ? false : v === true || v === 1 ? true : null;
  const correct = flag(r.correct);
  const skipped = flag(r.skipped);
  const flagged = flag(r.flagged);
  const revealed = flag(r.revealed);
  if (correct === null || skipped === null || flagged === null || revealed === null) {
    return { ok: false, code: "invalid_item_flags" };
  }
  // chosen/examId name what was picked / which exam: a present
  // non-string or over-long value used to vanish to null, so the
  // option matrix lost the pick while the attempt still counted.
  if (r.chosen !== undefined && r.chosen !== null && !str(r.chosen, 16)) {
    return { ok: false, code: "invalid_chosen" };
  }
  if (r.examId !== undefined && r.examId !== null && !str(r.examId)) {
    return { ok: false, code: "invalid_exam_id" };
  }
  return {
    ok: true,
    item: {
      source,
      sessionId,
      packUid,
      itemId,
      examId: str(r.examId) ?? null,
      itemIndex,
      correct,
      skipped,
      chosen: str(r.chosen, 16) ?? null,
      ms,
      flagged,
      revealed,
    },
  };
}

/* ────────────────────── question analysis counters ────────────────────── */

export interface ItemStats {
  attempts: number;
  correct: number;
  wrong: number;
  skipped: number;
  msSum: number;
  msCount: number;
  flagCount: number;
  revealedCount: number;
  /** option index → score decile → attempts. */
  options: number[][];
  /** One counter per timing bucket. */
  times: number[];
}

export const EMPTY_ITEM_STATS: ItemStats = {
  attempts: 0, correct: 0, wrong: 0, skipped: 0, msSum: 0, msCount: 0, flagCount: 0, revealedCount: 0,
  options: [], times: [],
};

/** The timing buckets the analysis reads: under 5s, 5-15, 15-30, 30-60, over a
 *  minute. A question everyone answers in three seconds is a giveaway, and one
 *  everyone takes two minutes over is either hard or badly written. */
export function timeBucket(ms: number | null | undefined): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return 0;
  if (ms < 5_000) return 0;
  if (ms < 15_000) return 1;
  if (ms < 30_000) return 2;
  if (ms < 60_000) return 3;
  return 4;
}

const OPTION_INDEX = /^[0-9]{1,2}$/;

/**
 * Fold one answered item into an item's counters.
 *
 * Pure, because the arithmetic is the part worth testing: a discrimination
 * figure is only as good as the decile matrix it was computed from, and a
 * matrix that drifts by one row silently changes every question's statistics.
 * `decile` is the answering student's own score decile (0-9), which is what
 * makes the matrix an option-by-ability table rather than a popularity count.
 */
export function bumpItemStats(existing: ItemStats, item: AttemptItemInput, decile: number): ItemStats {
  // No duration is not a fast duration: an untimed or skipped item used to
  // land in the under-5s bucket (timeBucket(null) is 0), inflating the
  // fastest cell with every item that simply has no ms.
  const ms = typeof item.ms === "number" && Number.isFinite(item.ms) && item.ms >= 0 ? item.ms : null;
  const next: ItemStats = {
    attempts: existing.attempts + 1,
    correct: existing.correct + (item.correct && !item.skipped ? 1 : 0),
    wrong: existing.wrong + (!item.correct && !item.skipped ? 1 : 0),
    skipped: existing.skipped + (item.skipped ? 1 : 0),
    msSum: existing.msSum + (ms ?? 0),
    msCount: existing.msCount + (ms !== null ? 1 : 0),
    flagCount: existing.flagCount + (item.flagged ? 1 : 0),
    revealedCount: existing.revealedCount + (item.revealed ? 1 : 0),
    options: existing.options.map((row) => [...row]),
    times: [...existing.times],
  };
  const option = item.chosen && OPTION_INDEX.test(item.chosen) ? Number(item.chosen) : null;
  if (option !== null) {
    const d = Math.max(0, Math.min(9, Math.floor(decile)));
    while (next.options.length <= option) next.options.push(new Array(10).fill(0));
    const row = next.options[option];
    while (row.length < 10) row.push(0);
    row[d] += 1;
  }
  if (ms !== null) {
    const bucket = timeBucket(ms);
    while (next.times.length <= bucket) next.times.push(0);
    next.times[bucket] += 1;
  }
  return next;
}

/** Read the stored JSON back, tolerating anything a hand-edited row might hold. */
export function parseItemStats(row: { options_json?: string | null; times_json?: string | null; times?: string | null } | null): { options: number[][]; times: number[] } {
  const read = (raw: unknown): unknown => {
    if (typeof raw !== "string" || !raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  };
  const options = read(row?.options_json);
  const times = read(row?.times_json ?? row?.times);
  return {
    options: Array.isArray(options) ? options.map((r) => (Array.isArray(r) ? r.map((n) => Number(n) || 0) : [])) : [],
    times: Array.isArray(times) ? times.map((n) => Number(n) || 0) : [],
  };
}

/* ────────────────────────── applying a session ────────────────────────── */

/** How many answered items one request may carry. A 40-question session is
 *  normal; 200 is the ceiling that keeps a single request inside the D1 write
 *  budget. */
export const ATTEMPT_BATCH_MAX = 200;

export interface AttemptBatchResult {
  inserted: number;
  duplicates: number;
  refused: { itemId: string; code: string }[];
}

/** How many sessions one account may contribute to the SHARED aggregates
 *  (peer histogram + per-question counters) per UTC day, overall and per
 *  pack. The sync path bounds the same counters to exactly these numbers
 *  (QUESTION_QUALITY_SESSIONS_* in question-quality-ingest.ts); this door
 *  wrote into them unbounded — 30 requests a minute, each minting a fresh
 *  sessionId — so one account could stuff a pack's peer set and question
 *  stats at will. Past the bound the items still land (the student's own
 *  record, and their own pack score still moves); only the aggregates
 *  other students and teachers read stop moving. */
export const ATTEMPT_SESSIONS_PER_USER_PER_DAY = 60;
export const ATTEMPT_SESSIONS_PER_PACK_PER_DAY = 20;

/**
 * Store one finished session: the items, the pack score, the histogram bucket
 * and the per-question counters.
 *
 * All four move together because they are the same fact seen four ways, and a
 * session that lands in one and not the others is how a percentile ends up
 * describing a set of students whose scores were never recorded.
 *
 * Idempotency is the UNIQUE key on `(user_id, source, session_id, item_id)`,
 * enforced with `INSERT OR IGNORE`: a device that never saw an acknowledgement
 * re-sends the session and writes nothing the second time.
 *
 * The derived score tables need their own guard, because a PARTIAL replay
 * (some items already stored, the rest new) lands rows and used to increment
 * `pack_scores.attempts` and the histogram once per retry that landed at
 * least one item (#552 fixed the per-question counters; this was the
 * remainder). A session marker row — inserted in the same atomic batch as
 * the items, keyed exactly like the score it protects — records that this
 * session has been counted. Only the pass that lands the marker moves
 * `pack_scores`/`score_buckets`; later passes still store and fold their
 * new items. The first landing pass's percent is the counted one.
 *
 * (The duplicates>0 heuristic #556 landed is subsumed: it cannot tell two
 * concurrent first sends apart, and both would count.)
 *
 * Sessions stored before migration 0057 have no marker: their first partial
 * replay after the migration counts once more (the old behaviour, not
 * worse), and the marker it lands stops every replay after that. Backfilling
 * markers for every historical session would bill one write per session at
 * deploy time for sessions that will never be replayed, so it is not done.
 */
export async function applyAttemptBatch(input: {
  db: D1Database;
  userId: string;
  cohortId: string;
  semesterId: string;
  source: "session" | "exam";
  sessionId: string;
  packUid: string;
  examId?: string | null;
  /** The session's percentage, 0-100. Null when the client did not report one. */
  percent: number | null;
  items: AttemptItemInput[];
  nowMs: number;
}): Promise<AttemptBatchResult> {
  const { db, userId, cohortId, semesterId } = input;
  const result: AttemptBatchResult = { inserted: 0, duplicates: 0, refused: [] };
  if (!input.items.length) return result;
  // Official exams are graded server-side in the exams DB; no client reports
  // them here. A batch claiming source="exam" (or naming an examId) is a
  // fabricated official attempt — its percent and correctness are whatever
  // the caller typed — so it is refused whole, before anything is stored.
  if (input.source !== "session" || input.examId) {
    result.refused = input.items.map((item) => ({ itemId: item.itemId, code: "exam_source_not_accepted" }));
    return result;
  }
  // Contribution bound for the shared aggregates (see the constants above),
  // counted from today's session markers. The count rides at the head of
  // the insert batch below — read before this session's marker lands, no
  // extra trip. Advisory like the sync path's counters: parallel first
  // sends can each read under the bound and land a few past it, which
  // costs a few extra counted sessions, never a flood. A missing marker
  // table (pre-0057) leaves the session unbounded, the same fallback the
  // marker insert below already takes.
  let aggregateWithinBound = true;
  const dayStart = Math.floor(input.nowMs / 86_400_000) * 86_400_000;
  const boundCount = db.prepare(
    `SELECT COUNT(*) AS user_sessions,
            COALESCE(SUM(CASE WHEN pack_uid = ? THEN 1 ELSE 0 END), 0) AS pack_sessions
       FROM attempt_session_markers
      WHERE user_id = ? AND created_at >= ? AND created_at < ?`,
  ).bind(input.packUid, userId, dayStart, dayStart + 86_400_000);

  // Multi-row inserts, chunked under D1's 100-bind ceiling (17 binds a
  // row, so five rows a statement): a 40-item session sent 40 INSERT
  // statements for 40 rows, and statement count is CPU the isolate pays
  // parsing and dispatching each one. RETURNING item_id is how the
  // landed set is known now that one statement carries several rows —
  // INSERT OR IGNORE returns only the rows it actually wrote, so a
  // replayed item is absent and a repeated item in the same batch
  // returns once, for its first occurrence. Rows written are unchanged:
  // the same rows land, with the same indexes.
  const buildInserts = () => {
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < input.items.length; i += 5) {
      const chunk = input.items.slice(i, i + 5);
      const binds: unknown[] = [];
      for (const item of chunk) {
        binds.push(
          crypto.randomUUID(), userId, cohortId, semesterId, input.source, input.sessionId, input.examId ?? null,
          input.packUid, item.itemId, item.itemIndex ?? null,
          item.correct ? 1 : 0, item.skipped ? 1 : 0, item.chosen ?? null, item.ms ?? null,
          item.flagged ? 1 : 0, item.revealed ? 1 : 0, input.nowMs,
        );
      }
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO attempt_items
           (id, user_id, cohort_id, semester_id, source, session_id, exam_id, pack_uid, item_id, item_index,
            correct, skipped, chosen, ms, flagged, revealed, created_at)
         VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}
         RETURNING item_id`,
      ).bind(...binds));
    }
    return stmts;
  };
  // The marker rides in the same batch: D1 batches are atomic, so the
  // marker and the items it vouches for land together or not at all, and
  // two concurrent partial submissions cannot both claim the count.
  const marker = db.prepare(
    `INSERT OR IGNORE INTO attempt_session_markers
       (user_id, cohort_id, semester_id, source, session_id, pack_uid, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(userId, cohortId, semesterId, input.source, input.sessionId, input.packUid, input.nowMs);
  let applied: D1Result[];
  let sessionCounted: boolean;
  try {
    applied = await db.batch([boundCount, marker, ...buildInserts()]);
    const counts = (applied[0] as { results?: Array<{ user_sessions?: unknown; pack_sessions?: unknown }> })?.results?.[0];
    aggregateWithinBound =
      Number(counts?.user_sessions ?? 0) < ATTEMPT_SESSIONS_PER_USER_PER_DAY &&
      Number(counts?.pack_sessions ?? 0) < ATTEMPT_SESSIONS_PER_PACK_PER_DAY;
    sessionCounted = (applied[1]?.meta?.changes ?? 0) > 0;
    applied = applied.slice(2);
  } catch (error) {
    // A Worker deployed before migration 0057 has no marker table. The
    // batch rolled back whole, so retrying items-only is exact; the score
    // falls back to the pre-marker behaviour until the migration lands
    // instead of failing every student's ingest.
    if (!/no such table: attempt_session_markers/i.test(error instanceof Error ? error.message : String(error))) throw error;
    applied = await db.batch(buildInserts());
    sessionCounted = true;
  }
  // The landed multiset, consumed in input order: an itemId returned
  // once lands its first occurrence in the batch and no later repeat,
  // which is exactly what the UNIQUE key did row by row.
  const landedIds = new Map<string, number>();
  for (const stmtResult of applied) {
    for (const row of (stmtResult as { results?: Array<{ item_id?: unknown }> })?.results ?? []) {
      const itemId = String(row?.item_id ?? "");
      landedIds.set(itemId, (landedIds.get(itemId) ?? 0) + 1);
    }
  }
  const landed: AttemptItemInput[] = [];
  for (const item of input.items) {
    const available = landedIds.get(item.itemId) ?? 0;
    if (available > 0) {
      landedIds.set(item.itemId, available - 1);
      result.inserted += 1;
      landed.push(item);
    } else result.duplicates += 1;
  }
  // Nothing new: this is a replay, and counting it again in the histogram would
  // make one student look like two in their own peer set.
  if (result.inserted === 0) return result;

  const percent = typeof input.percent === "number" && Number.isFinite(input.percent)
    ? Math.max(0, Math.min(100, input.percent))
    : null;
  // Only the pass that landed the marker counts the session. A partial
  // replay's new items still fold into the per-question counters below.
  const statements: D1PreparedStatement[] = sessionCounted ? [
    db.prepare(
      `INSERT INTO pack_scores (user_id, cohort_id, semester_id, pack_uid, attempts, best_percent, last_percent, last_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(user_id, cohort_id, semester_id, pack_uid) DO UPDATE SET
         attempts = attempts + 1,
         -- A session that reports no percent must not erase the score the
         -- percentile route reads back: null means "not reported", and the
         -- old unconditional assignment turned it into "no score" (and a
         -- best of 0) for a student who had one.
         best_percent = CASE WHEN excluded.last_percent IS NULL THEN best_percent
                             WHEN best_percent IS NULL THEN excluded.last_percent
                             ELSE MAX(best_percent, excluded.last_percent) END,
         last_percent = COALESCE(excluded.last_percent, last_percent),
         last_at = excluded.last_at`,
    ).bind(userId, cohortId, semesterId, input.packUid, percent, percent, input.nowMs),
  ] : [];
  if (sessionCounted && aggregateWithinBound && percent !== null) {
    // The histogram is the peer set. One row per bucket per pack per scope, so
    // a cohort of 200 costs ten rows rather than 200. Past the daily
    // contribution bound it does not move: the peer set is other students'
    // number, and one account must not be able to stuff it.
    statements.push(db.prepare(
      `INSERT INTO score_buckets (cohort_id, semester_id, source, item_key, bucket, n)
       VALUES (?, ?, 'pack', ?, ?, 1)
       ON CONFLICT(cohort_id, semester_id, source, item_key, bucket) DO UPDATE SET n = n + 1`,
    ).bind(cohortId, semesterId, input.packUid, bucketOf(percent)));
  }
  // Per-question counters as DELTAS, incremented in place. The decile the
  // option matrix is indexed by is the answering student's own, so the
  // matrix stays an option-by-ability table.
  //
  // This used to read every counter row, fold in memory, and write the
  // absolute totals back. Two students finishing the same pack together
  // both read attempts=N and both wrote N+1 — a hall submitting at the
  // bell lost most of its counts, silently, in exactly the statistics a
  // teacher reads to judge the question. The sibling ingest
  // (question-quality-ingest.ts) already increments in place with
  // json_set; this is the same shape, and it also drops the chunked
  // counter reads (up to three D1 statements per session) entirely.
  const decile = percent === null ? 0 : bucketOf(percent);
  // Only the items that actually landed: a partial replay (some rows
  // already stored, the rest new) used to fold the duplicates into the
  // per-question counters a second time, inflating attempts/correct for
  // every question the first pass had already counted.
  const byItem = new Map<string, AttemptItemInput[]>();
  // Past the contribution bound the per-question counters — the teacher's
  // aggregate, shared with the sync path's capped ingest — do not move
  // either; the items above are already stored as the student's record.
  for (const item of aggregateWithinBound ? landed : []) {
    const list = byItem.get(item.itemId) ?? [];
    list.push(item);
    byItem.set(item.itemId, list);
  }
  // Matrices start as a full zero grid so every json_set path below is an
  // in-range update: json_set on a missing path is a silent no-op, not an
  // append. Rows written before this shape grew only to the highest
  // option/bucket seen, so the UPDATE first pads a short matrix with zero
  // rows (one json_insert appending the whole grid, guarded so a full
  // matrix is left alone) before incrementing its cells.
  const zeroRow = JSON.stringify(new Array(10).fill(0));
  const padOptions = `(CASE WHEN json_valid(options_json) AND json_type(options_json) = 'array' AND json_array_length(options_json) >= 12 THEN options_json ELSE json_insert(CASE WHEN json_valid(options_json) AND json_type(options_json) = 'array' THEN options_json ELSE '[]' END${", '$[#]', json(?)".repeat(12)}) END)`;
  const padTimes = `(CASE WHEN json_valid(time_json) AND json_type(time_json) = 'array' AND json_array_length(time_json) >= 5 THEN time_json ELSE json_insert(CASE WHEN json_valid(time_json) AND json_type(time_json) = 'array' THEN time_json ELSE '[]' END${", '$[#]', 0".repeat(5)}) END)`;
  for (const [itemId, list] of byItem) {
    let delta = EMPTY_ITEM_STATS;
    for (const item of list) delta = bumpItemStats(delta, item, decile);
    // One upsert per item, not insert-or-ignore plus UPDATE: the pair
    // sent two statements per question (80 for a 40-item session) to
    // write one billed row. The INSERT side carries the delta itself,
    // padded to the full grid, so a new row is born counted; the
    // conflict side increments in place exactly as the UPDATE did,
    // legacy short matrices padded first. Billed rows are unchanged —
    // one row written per item either way.
    const initialOptions = JSON.stringify(
      Array.from({ length: 12 }, (_, option) =>
        Array.from({ length: 10 }, (_, d) => delta.options[option]?.[d] ?? 0)),
    );
    const initialTimes = JSON.stringify(
      Array.from({ length: 5 }, (_, bucket) => delta.times[bucket] ?? 0),
    );
    const binds: unknown[] = [
      cohortId, semesterId, input.packUid, itemId,
      delta.attempts, delta.correct, delta.wrong, delta.skipped, delta.msSum, delta.msCount,
      delta.flagCount, delta.revealedCount, initialOptions, initialTimes, input.nowMs,
      delta.attempts, delta.correct, delta.wrong, delta.skipped, delta.msSum, delta.msCount,
      delta.flagCount, delta.revealedCount,
    ];
    // Options past the tracked grid (QQ_MAX_OPTIONS in question-quality.ts)
    // are not read back by any panel; their scalars above still count.
    let optionsExpr = padOptions;
    binds.push(...new Array(12).fill(zeroRow));
    for (let option = 0; option < Math.min(delta.options.length, 12); option += 1) {
      for (let d = 0; d < 10; d += 1) {
        const cell = delta.options[option]?.[d] ?? 0;
        if (!cell) continue;
        const path = `'$[${option}][${d}]'`;
        // Extract from the stored column, not the padded expression: each
        // cell is set once, a missing legacy cell reads null -> 0, and the
        // padded expression (with its binds) is embedded only once.
        optionsExpr = `json_set(${optionsExpr}, ${path}, COALESCE(json_extract(options_json, ${path}), 0) + ?)`;
        binds.push(cell);
      }
    }
    let timesExpr = padTimes;
    for (let bucket = 0; bucket < Math.min(delta.times.length, 5); bucket += 1) {
      const cell = delta.times[bucket] ?? 0;
      if (!cell) continue;
      const path = `'$[${bucket}]'`;
      timesExpr = `json_set(${timesExpr}, ${path}, COALESCE(json_extract(time_json, ${path}), 0) + ?)`;
      binds.push(cell);
    }
    binds.push(input.nowMs);
    statements.push(db.prepare(
      `INSERT INTO question_item_stats
         (cohort_id, semester_id, pack_uid, item_id, attempts, correct, wrong, skipped, ms_sum, ms_count,
          flag_count, revealed_count, options_json, time_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cohort_id, semester_id, pack_uid, item_id) DO UPDATE SET
         attempts = attempts + ?, correct = correct + ?, wrong = wrong + ?, skipped = skipped + ?,
         ms_sum = ms_sum + ?, ms_count = ms_count + ?, flag_count = flag_count + ?,
         revealed_count = revealed_count + ?, options_json = ${optionsExpr}, time_json = ${timesExpr},
         updated_at = ?`,
    ).bind(...binds));
  }
  // One batch: the score, the histogram and the counters are the same fact
  // seen four ways, and D1 batches are atomic.
  if (statements.length) await db.batch(statements);
  return result;
}

/** How long a pack's peer histogram may be served from isolate memory.
 *  The histogram is identical for every student in the cohort/semester
 *  and moves one count at a time as sessions finish, yet the percentile
 *  route re-read its ten rows per student per pack. The student's OWN
 *  score is never memoised — only the peer aggregate — so a just-finished
 *  session still percentiles against their fresh score; the peer set
 *  behind it may lag by this window. Keyed by cohort AND semester: a
 *  histogram from another batch is a different peer set, never a hit. */
export const SCORE_BUCKETS_MEMO_TTL_MS = 60_000;
const scoreBucketsMemo = new Map<string, { buckets: number[]; expires: number }>();

/** Test seam: forget memoised peer histograms. */
export function clearScoreBucketsMemo(): void {
  scoreBucketsMemo.clear();
}

export async function readScoreBuckets(
  db: D1Database,
  cohortId: string,
  semesterId: string,
  packUid: string,
): Promise<number[]> {
  const key = `${cohortId}|${semesterId}|${packUid}`;
  const hit = scoreBucketsMemo.get(key);
  if (hit && Date.now() < hit.expires) return hit.buckets;
  return coalesce(`score-buckets|${key}`, async () => {
    const filled = scoreBucketsMemo.get(key);
    if (filled && Date.now() < filled.expires) return filled.buckets;
    const rows = await db.prepare(
      "SELECT bucket, n FROM score_buckets WHERE cohort_id = ? AND semester_id = ? AND source = 'pack' AND item_key = ?",
    ).bind(cohortId, semesterId, packUid).all<{ bucket: number; n: number }>();
    const buckets = new Array(10).fill(0);
    for (const row of rows.results ?? []) {
      const i = Number(row.bucket);
      if (Number.isInteger(i) && i >= 0 && i < 10) buckets[i] += Number(row.n ?? 0);
    }
    if (scoreBucketsMemo.size > 256) scoreBucketsMemo.clear();
    scoreBucketsMemo.set(key, { buckets, expires: Date.now() + SCORE_BUCKETS_MEMO_TTL_MS });
    return buckets;
  });
}
