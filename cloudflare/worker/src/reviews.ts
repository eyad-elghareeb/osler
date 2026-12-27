/**
 * The review outbox: what a device's queued reviews become on the server.
 *
 * A student reviews offline for a week and the device sends the batch when it
 * gets signal. Three things can be wrong with that batch, and each has a
 * different right answer:
 *
 *   * the same review arrives twice (a retry the device never saw acknowledged)
 *     — it is a duplicate, and the answer must look like success so the outbox
 *     clears the entry instead of retrying it for ever;
 *   * the card is gone, or was never this reader's — it is refused, and the
 *     refusal is permanent: retrying cannot help;
 *   * the batch arrives out of order — a review from Tuesday lands after one
 *     from Wednesday — and then the card's CURRENT state must stay the
 *     Wednesday one. The history keeps both; the card only ever moves forward
 *     in `reviewed_at`.
 *
 * The scope rule is the one worth stating out loud: a review is stamped with
 * the CARD's batch and semester, never with the reader's current one. A student
 * who moved from semester 7 to 8 keeps every card from 7, still tagged 7, and
 * reviewing one of them in semester 8 records it against 7 — otherwise the
 * history would say they studied last term's material this term, and last
 * term's statistics would lose the reviews that belong to them.
 *
 * The FSRS arithmetic is not here. The device computes the schedule (it has to:
 * it is offline), and the server stores what it computed. `resolveFsrsParams`
 * only answers "whose parameters apply", so the optimiser and any cohort-wide
 * override have one place to read from.
 */

export interface CardRow {
  id: string;
  userId: string;
  cohortId: string;
  semesterId: string;
  /** The card's scheduling state before this review — recorded as
   *  `state_before` so the history explains itself without trusting the device
   *  to describe where the card was. */
  state: string;
  /** The newest review already applied to this card, or null for a new card. */
  lastReviewedAt: number | null;
}

export interface ReviewInput {
  cardId: string;
  rating: number;
  reviewedAt: number;
  /** The device's id for this review: the idempotency key. Optional because a
   *  caller that has no outbox (a live review) does not need one. */
  clientReviewId?: string | null;
}

export type ReviewRefusal = "card_unknown" | "card_not_yours" | "card_in_other_batch" | "invalid_rating";

export type ReviewPlan =
  | {
      ok: true;
      /** `duplicate` means it is already stored: the outbox should clear it. */
      action: "insert" | "duplicate";
      cardId: string;
      cohortId: string;
      semesterId: string;
      /** False when the review is older than the card's current state: it is
       *  recorded in the history, but the card is not rewound to it. */
      appliesToCard: boolean;
    }
  | { ok: false; code: ReviewRefusal };

/**
 * Decide one review.
 *
 * `duplicate` is passed in rather than looked up here so this stays a pure
 * function; the caller knows it from the `(user_id, client_review_id)` unique
 * index, or from a pre-read of the batch.
 */
export function planReview(input: {
  review: ReviewInput;
  card: CardRow | null;
  reader: { userId: string; readableCohorts: readonly string[] };
  duplicate: boolean;
}): ReviewPlan {
  const { review, card, reader } = input;
  if (!Number.isInteger(review.rating) || review.rating < 1 || review.rating > 4) {
    return { ok: false, code: "invalid_rating" };
  }
  if (!card) return { ok: false, code: "card_unknown" };
  if (card.userId !== reader.userId) return { ok: false, code: "card_not_yours" };
  if (!reader.readableCohorts.includes(card.cohortId)) return { ok: false, code: "card_in_other_batch" };
  if (input.duplicate) {
    return { ok: true, action: "duplicate", cardId: card.id, cohortId: card.cohortId, semesterId: card.semesterId, appliesToCard: false };
  }
  const appliesToCard = card.lastReviewedAt === null || review.reviewedAt >= card.lastReviewedAt;
  return { ok: true, action: "insert", cardId: card.id, cohortId: card.cohortId, semesterId: card.semesterId, appliesToCard };
}

/* ─────────────────────────── FSRS parameters ─────────────────────────── */

export interface FsrsParamRow {
  weights: string;
  desiredRetention: number;
  userId: string | null;
  cohortId: string | null;
}

export type ResolvedFsrsParams =
  | { source: "user" | "cohort" | "instance"; weights: number[]; desiredRetention: number }
  /** No row anywhere: the client's own engine default applies. The server does
   *  not invent a weight set — the device has to schedule offline, so it is the
   *  one that owns the default, and a copy here would be a second default that
   *  could drift from it. */
  | { source: "none" };

/**
 * Whose FSRS parameters apply: narrowest first.
 *
 * user → cohort → instance → none. The order is the whole point: a student's
 * own optimised weights beat their cohort's, which beat the instance default,
 * and a malformed row is skipped rather than trusted — a weight set that will
 * not parse must not silently become the instance default for everyone in the
 * cohort.
 */
export function resolveFsrsParams(input: {
  user: FsrsParamRow | null;
  cohort: FsrsParamRow | null;
  instance: FsrsParamRow | null;
}): ResolvedFsrsParams {
  for (const [source, row] of [["user", input.user], ["cohort", input.cohort], ["instance", input.instance]] as const) {
    if (!row) continue;
    const parsed = parseWeights(row.weights);
    if (!parsed) continue;
    return { source, weights: parsed, desiredRetention: normalizeRetention(row.desiredRetention) };
  }
  return { source: "none" };
}

/** A weight set is usable only if it is a non-empty list of finite numbers.
 *  FSRS weight sets have grown from 17 to 19 to 21 entries across versions, so
 *  the length is NOT checked — the scheduler that reads them knows its own
 *  version, and refusing a set it could use would be worse than passing it on. */
export function parseWeights(raw: unknown): number[] | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const weights = parsed.map((w) => Number(w));
  if (weights.some((w) => !Number.isFinite(w))) return null;
  return weights;
}

/** Retention outside (0, 1) is not a target, it is a typo. Clamp to the range
 *  the scheduler can act on rather than passing it through to a division. */
export function normalizeRetention(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return 0.9;
  return n;
}

/* ─────────────────────────── applying a batch ─────────────────────────── */

/** How many reviews one request may carry. A week offline is a few hundred at
 *  most, and this is a D1 write budget as much as a payload limit. */
export const REVIEW_BATCH_MAX = 100;
/** D1 caps a statement at 100 bound parameters, so the lookups are chunked. */
const LOOKUP_CHUNK = 90;

export interface ReviewState {
  state: "new" | "learning" | "review" | "relearning";
  dueAt: number;
  stability: number | null;
  difficulty: number | null;
  elapsedDays: number;
  scheduledDays: number;
  learningStep: number;
  reps: number;
  lapses: number;
}

const STATES = new Set(["new", "learning", "review", "relearning"]);

/** The post-review card state a device computed offline. Validated rather than
 *  trusted: these numbers go straight into the scheduling columns, and a NaN
 *  due date makes a card never due again. */
export function parseReviewState(raw: unknown): ReviewState | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.state !== "string" || !STATES.has(r.state)) return null;
  const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);
  const real = (v: unknown) => (v === null || v === undefined ? null : typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const dueAt = int(r.dueAt);
  const elapsedDays = int(r.elapsedDays);
  const scheduledDays = int(r.scheduledDays);
  const learningStep = int(r.learningStep);
  const reps = int(r.reps);
  const lapses = int(r.lapses);
  const stability = real(r.stability);
  const difficulty = real(r.difficulty);
  if (dueAt === null || elapsedDays === null || scheduledDays === null || learningStep === null || reps === null || lapses === null) return null;
  // Counters cannot be negative and intervals cannot be absurd: these go
  // straight into the scheduling columns, where a negative rep count or a
  // due date in the year 50000 is a card that never behaves again. FSRS
  // intervals top out far below a century, so the caps refuse only nonsense.
  if (elapsedDays < 0 || scheduledDays < 0 || learningStep < 0 || reps < 0 || lapses < 0) return null;
  if (elapsedDays > 36_500 || scheduledDays > 36_500 || reps > 1_000_000 || lapses > 1_000_000) return null;
  if (dueAt <= 0 || dueAt > Date.now() + 100 * 365 * 86400_000) return null;
  if (stability === undefined || difficulty === undefined) return null;
  // The FSRS fields have ranges of their own: stability is a positive
  // interval in days (capped like scheduledDays), difficulty is the
  // scheduler's 1-10 scale, and a learning step index is a handful of
  // steps, not a counter. Outside them the stored state is one no
  // scheduler produced and none can schedule from.
  if (stability !== null && (stability <= 0 || stability > 36_500)) return null;
  if (difficulty !== null && (difficulty < 1 || difficulty > 10)) return null;
  if (learningStep > 1_000) return null;
  return { state: r.state as ReviewState["state"], dueAt, stability, difficulty, elapsedDays, scheduledDays, learningStep, reps, lapses };
}

export interface ReviewRequestItem {
  cardId: string;
  rating: number;
  reviewedAt: number;
  clientReviewId?: string | null;
  durationMs?: number | null;
  state: ReviewState;
}

/** Parse one item off the wire, or say why not. */
export function parseReviewItem(raw: unknown): { ok: true; item: ReviewRequestItem } | { ok: false; code: string } {
  if (!raw || typeof raw !== "object") return { ok: false, code: "invalid_body" };
  const r = raw as Record<string, unknown>;
  if (typeof r.cardId !== "string" || !r.cardId || r.cardId.length > 64) return { ok: false, code: "invalid_card" };
  // The range is checked HERE, not left to the planner: a parser that returns
  // ok:true for input it knows is invalid pushes the second check onto every
  // caller, and every caller that forgets it is a hole that looks like working
  // code. The planner keeps its own check as defence in depth, and both return
  // the same code for the same input so a caller cannot tell them apart.
  if (!Number.isInteger(r.rating) || (r.rating as number) < 1 || (r.rating as number) > 4) return { ok: false, code: "invalid_rating" };
  if (typeof r.reviewedAt !== "number" || !Number.isFinite(r.reviewedAt) || r.reviewedAt <= 0) return { ok: false, code: "invalid_reviewed_at" };
  // A review dated far in the future wins the last_review_at comparison
  // forever, so every honest review after it reads as stale and the card
  // stops updating. A week of device clock skew is generous; beyond it the
  // timestamp is refused rather than stored.
  if (r.reviewedAt > Date.now() + 7 * 86400_000) return { ok: false, code: "invalid_reviewed_at" };
  const state = parseReviewState(r.state);
  if (!state) return { ok: false, code: "invalid_state" };
  // The dedupe identity, never clipped: slice(0, 64) made two reviews
  // sharing a 64-char prefix read as one duplicate (the second dropped,
  // answering success-shaped), and a non-string id dropped dedupe so a
  // replay double-counted. Absent/null is the one "no id" spelling.
  if (
    r.clientReviewId !== undefined && r.clientReviewId !== null &&
    (typeof r.clientReviewId !== "string" || !r.clientReviewId ||
      r.clientReviewId.length > 64 || /[\u0000-\u001f\u007f]/.test(r.clientReviewId))
  ) {
    return { ok: false, code: "invalid_client_review_id" };
  }
  const clientReviewId = typeof r.clientReviewId === "string" ? r.clientReviewId : null;
  const durationMs = typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs >= 0 && r.durationMs <= 7 * 24 * 3600_000 ? Math.round(r.durationMs) : null;
  return { ok: true, item: { cardId: r.cardId, rating: r.rating as number, reviewedAt: Math.round(r.reviewedAt as number), clientReviewId, durationMs, state } };
}

export interface ReviewBatchResult {
  accepted: number;
  duplicates: number;
  /** Reviews recorded in the history but older than the card's current state. */
  stale: number;
  refused: { cardId: string; code: string }[];
}

/**
 * Store a batch of reviews.
 *
 * One read for the cards, one for the client ids already stored, then one write
 * batch. A refusal is per review and never fails the request: an outbox has to
 * be able to clear the entries it can and keep the rest, and a single bad entry
 * failing the whole batch would make a device retry it for ever.
 */
export async function applyReviewBatch(input: {
  db: D1Database;
  userId: string;
  readableCohorts: readonly string[];
  reviews: ReviewRequestItem[];
  nowMs: number;
}): Promise<ReviewBatchResult> {
  try {
    return await applyReviewBatchOnce(input);
  } catch (error) {
    // Two flushes of the same outbox (a retry racing the original, two
    // devices) both read "this client id is not stored yet"; the loser's
    // write batch then dies on the (user_id, client_review_id) unique
    // index and EVERY review in it rolls back, so the device retries a
    // batch that can only fail the same way until the winner's row is
    // read. One re-run is the whole fix: the second read sees the stored
    // id, plans it as the duplicate it is, and the rest of the batch
    // lands. Only that constraint retries — anything else is a real
    // failure the caller must see.
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (!/UNIQUE constraint failed: card_reviews\.user_id, card_reviews\.client_review_id/i.test(message)) throw error;
    return applyReviewBatchOnce(input);
  }
}

async function applyReviewBatchOnce(input: {
  db: D1Database;
  userId: string;
  readableCohorts: readonly string[];
  reviews: ReviewRequestItem[];
  nowMs: number;
}): Promise<ReviewBatchResult> {
  const { db, userId, readableCohorts, reviews, nowMs } = input;
  const result: ReviewBatchResult = { accepted: 0, duplicates: 0, stale: 0, refused: [] };
  if (!reviews.length) return result;

  const cardIds = [...new Set(reviews.map((r) => r.cardId))];
  const clientIds = [...new Set(reviews.map((r) => r.clientReviewId).filter((id): id is string => !!id))];
  // Both lookups in one batch: they are independent, and as two sequential
  // chunk loops a full outbox batch paid 2x the round-trips for the same
  // rows. One batch is one trip however many chunks either side needs.
  const readStatements: D1PreparedStatement[] = [];
  for (let i = 0; i < cardIds.length; i += LOOKUP_CHUNK) {
    const chunk = cardIds.slice(i, i + LOOKUP_CHUNK);
    readStatements.push(db.prepare(
      `SELECT id, user_id, cohort_id, semester_id, state, last_review_at FROM cards WHERE id IN (${chunk.map(() => "?").join(", ")})`,
    ).bind(...chunk));
  }
  const cardChunks = readStatements.length;
  for (let i = 0; i < clientIds.length; i += LOOKUP_CHUNK) {
    const chunk = clientIds.slice(i, i + LOOKUP_CHUNK);
    readStatements.push(db.prepare(
      `SELECT client_review_id FROM card_reviews WHERE user_id = ? AND client_review_id IN (${chunk.map(() => "?").join(", ")})`,
    ).bind(userId, ...chunk));
  }
  const readResults = readStatements.length ? await db.batch<Record<string, unknown>>(readStatements) : [];
  const cards = new Map<string, CardRow>();
  for (const rows of readResults.slice(0, cardChunks)) {
    for (const row of rows.results ?? []) {
      cards.set(String(row.id), {
        id: String(row.id),
        userId: String(row.user_id),
        cohortId: String(row.cohort_id),
        semesterId: String(row.semester_id),
        state: String(row.state ?? "new"),
        lastReviewedAt: row.last_review_at === null || row.last_review_at === undefined ? null : Number(row.last_review_at),
      });
    }
  }

  const seen = new Set<string>();
  for (const rows of readResults.slice(cardChunks)) {
    for (const row of rows.results ?? []) {
      const clientReviewId = row.client_review_id as string | null;
      if (clientReviewId) seen.add(clientReviewId);
    }
  }

  const statements: D1PreparedStatement[] = [];
  // Card updates coalesce to the last applied review per card: applied
  // reviews are non-decreasing in reviewedAt (each must be >= the
  // card's current last_review_at), so earlier updates in the batch
  // are overwritten by the last one before anything reads them - each
  // was a billed row plus its due-index entries for nothing.
  const cardUpdates = new Map<string, unknown[]>();
  const reviewRows: unknown[][] = [];
  for (const review of reviews) {
    const plan = planReview({
      review,
      card: cards.get(review.cardId) ?? null,
      reader: { userId, readableCohorts },
      duplicate: !!review.clientReviewId && seen.has(review.clientReviewId),
    });
    if (!plan.ok) {
      result.refused.push({ cardId: review.cardId, code: plan.code });
      continue;
    }
    if (plan.action === "duplicate") {
      result.duplicates += 1;
      continue;
    }
    result.accepted += 1;
    // A repeated client id inside the SAME batch is a duplicate too:
    // without this the second insert hit the unique index and aborted
    // the whole batch transaction, so the outbox retried it forever.
    if (review.clientReviewId) seen.add(review.clientReviewId);
    if (!plan.appliesToCard) result.stale += 1;
    const card = cards.get(review.cardId)!;
    // Collected, then inserted multi-row below: one statement per
    // review sent 100 INSERTs for a 100-review outbox flush. The rows
    // and their indexes are unchanged; only statement count drops.
    reviewRows.push([
      crypto.randomUUID(), card.id, userId, card.cohortId, card.semesterId, review.rating,
      // The card's state BEFORE this review is the row we just read — the device
      // never has to send it, and sending it would let a client rewrite history.
      card.state, review.state.state, review.state.dueAt, review.state.stability, review.state.difficulty,
      review.state.elapsedDays, review.state.scheduledDays, review.durationMs, review.reviewedAt, review.clientReviewId ?? null,
    ]);
    if (!plan.appliesToCard) continue;
    cardUpdates.set(card.id, [
      card.id, review.state.state, review.state.dueAt, review.state.stability, review.state.difficulty,
      review.state.elapsedDays, review.state.scheduledDays, review.state.learningStep,
      review.state.reps, review.state.lapses, review.reviewedAt,
    ]);
    // The in-memory copy moves with the write, so a second review of the same
    // card in this batch is ordered against the first rather than against the
    // state the batch started with — in state as well as in time, or the
    // second review's history row claims it started from the batch's first
    // state instead of the state the first review left the card in.
    card.lastReviewedAt = review.reviewedAt;
    card.state = review.state.state;
  }
  // 16 binds a row, six rows a statement stays under D1's 100-bind
  // ceiling. A unique violation aborts the whole batch exactly as the
  // per-row inserts did, so the retry-once wrapper above still sees
  // the same failure and re-plans the duplicate.
  for (let i = 0; i < reviewRows.length; i += 6) {
    const chunk = reviewRows.slice(i, i + 6);
    statements.push(db.prepare(
      `INSERT INTO card_reviews (id, card_id, user_id, cohort_id, semester_id, rating, state_before, state_after,
         due_at, stability, difficulty, elapsed_days, scheduled_days, duration_ms, params_id, reviewed_at, client_review_id)
       VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)").join(", ")}`,
    ).bind(...chunk.flat()));
  }
  // Card updates fold the same way: one UPDATE ... FROM (VALUES ...)
  // per 8 cards (11 binds a row, plus the shared user/now binds, under
  // the 100-bind ceiling) instead of one UPDATE per card — a 100-review
  // flush sent 100 card UPDATEs in its batch. The per-row guard rides
  // the join: a card a concurrent flush already moved past this review
  // is skipped, exactly as the single-row WHERE skipped it. Same rows
  // written; only statement count drops.
  const updateRows = [...cardUpdates.values()];
  for (let i = 0; i < updateRows.length; i += 8) {
    const chunk = updateRows.slice(i, i + 8);
    statements.push(db.prepare(
      `WITH v(id, state, due_at, stability, difficulty, elapsed_days, scheduled_days, learning_step, reps, lapses, reviewed_at) AS (
         VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}
       )
       UPDATE cards SET state = v.state, due_at = v.due_at, stability = v.stability,
         difficulty = v.difficulty, elapsed_days = v.elapsed_days, scheduled_days = v.scheduled_days,
         learning_step = v.learning_step, reps = v.reps, lapses = v.lapses,
         last_review_at = v.reviewed_at, updated_at = ?
       FROM v
       WHERE cards.id = v.id AND cards.user_id = ?
         AND (cards.last_review_at IS NULL OR cards.last_review_at <= v.reviewed_at)`,
    ).bind(...chunk.flat(), nowMs, userId));
  }
  if (statements.length) await db.batch(statements);
  return result;
}
