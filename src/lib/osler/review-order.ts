/**
 * Review order — which question a student should look at next.
 *
 * The list is the feature. A review surface that gathers every question on the
 * device is only useful if the top of it is the material that matters, and
 * "matters" is a rule, not a feeling:
 *
 *   1. what the student got wrong or marked themselves (their own signal, and
 *      the only tier that is never weighted — a student's mistake outranks any
 *      admin's priority);
 *   2. questions from a weighted file, heaviest file first;
 *   3. questions never seen;
 *   4. everything else, in pack order.
 *
 * Everything here is pure: no storage, no clock, no imports. The caller owns
 * the predicates (`recordIsWrong` / `recordIsFlagged` from `qbank-pool`), the
 * clock, and the weak-topic set, so this module can be pinned by a test and so
 * a review list can never disagree with the Tracker about what "wrong" means.
 *
 * The second tier is `weightedFile`, and the name is the whole point: a
 * question in it is here because the FILE carries a weight, not because that
 * question appeared on a past exam. Nothing in this app knows per-question
 * provenance - the weight is one number an admin set on a file, usually from a
 * subject-level statistic such as how often that subject's final recycles
 * earlier questions, and a question inherits it by sitting in the file. The
 * tier used to be called "past exam", which claimed a per-question fact that
 * does not exist: do not reintroduce that name, and do not add a field here
 * that pretends to know where a question was asked before.
 *
 * Scores are integers in bands. A tier's base is high enough that no bonus can
 * lift an item past the tier above it — the invariant is asserted as a property
 * over the tables in `scripts/test-review-order.mjs`, so changing a weight
 * without thinking about the ordering fails the build instead of silently
 * interleaving the tiers.
 */

export type ReviewTier = "wrong" | "weightedFile" | "unseen" | "rest";

/** Tier bases, highest first. Order of this list is the reading order. */
export const REVIEW_TIER_ORDER: readonly ReviewTier[] = ["wrong", "weightedFile", "unseen", "rest"] as const;

export const REVIEW_TIER_BASE: Readonly<Record<ReviewTier, number>> = {
  wrong: 1000,
  weightedFile: 600,
  unseen: 300,
  rest: 100,
};

/* ── Weights ─────────────────────────────────────────────────────────────
 * One number per file, 0–100, set by an admin. "Newest" and "oldest" are
 * expressed by that number rather than by a second knob: two knobs fight, and
 * a sort nobody can explain is worse than a coarse one. */

export const REVIEW_WEIGHT_MAX = 100;
/** Score points per weight unit. 100 → 200, which stays under the 400 gap to
 *  the tier above even with every other bonus. */
export const REVIEW_WEIGHT_POINTS_PER_UNIT = 2;

/** Repeat mistakes: 40 points per extra wrong answer, capped at five. */
export const WRONG_REPEAT_POINTS = 40;
export const WRONG_REPEAT_CAP = 5;

/** A question the student marked themselves is worth more than one they did
 *  not, but never enough to jump the tier. */
export const FLAG_POINTS = 30;

/** A topic they are weak in, from `summarizeMetrics().topicStats`. One bonus
 *  however many weak tags a question carries. */
export const WEAK_TOPIC_POINTS = 15;

/** Recency bands, widest last. Discrete bands, not a decay: "yesterday" and
 *  "two days ago" have to be explainable to the person reading the list. */
export const RECENCY_BANDS: ReadonlyArray<{ withinDays: number; points: number }> = [
  { withinDays: 1, points: 120 },
  { withinDays: 3, points: 90 },
  { withinDays: 7, points: 60 },
  { withinDays: 30, points: 30 },
];

/** The declared maximum bonus per tier. Asserted against the constants above
 *  and against the tier gaps by the test — never trusted on its own.
 *
 *  `wrong` is 320, not 350: the repeat bonus and the recency bonus stack (200 +
 *  120), but the flag bonus is for a question that is here for the flag ALONE,
 *  so it can never be added to a repeat bonus. The two paths are exclusive and
 *  the maximum is the better of them. */
export const REVIEW_TIER_BONUS_MAX: Readonly<Record<ReviewTier, number>> = {
  wrong: 320,
  weightedFile: 215,
  unseen: 15,
  rest: 0,
};

/* ── Candidates ──────────────────────────────────────────────────────── */

/** One question, as the ordering sees it. `wrong` and `flagged` are the
 *  caller's answers from the shared predicates, so this module holds no
 *  opinion about what they mean. */
export interface ReviewCandidate {
  /** Question id inside its pack. */
  id: string;
  /** Pack uid the question belongs to (its progress records are keyed by it). */
  uid: string;
  /** Position of the pack in the manifest; ties break on it, so the list is
   *  stable across renders and matches the Content tab's order. */
  packIndex: number;
  /** Position of the question inside its pack. */
  questionIndex: number;
  /** Topic tags, used only for the weak-topic bonus. */
  tags?: string[];
  /** Admin weight on the file this question came from. Absent or 0 means the
   *  file contributes nothing to the weighted tier. */
  fileWeight?: number;
  wrong: boolean;
  flagged: boolean;
  attempts: number;
  correctCount: number;
  /** Epoch ms of the last answer, or null when never answered. */
  lastTouched: number | null;
  dismissed?: boolean;
}

export interface ReviewContext {
  /** The caller's clock, so a test can pin it. */
  now: number;
  /** Tags whose topic accuracy is under the weak threshold. */
  weakTopics?: ReadonlySet<string>;
}

export interface RankedReview {
  candidate: ReviewCandidate;
  tier: ReviewTier;
  score: number;
  reason: ReviewReason;
}

export type ReviewReasonKey = "wrong" | "flagged" | "weightedFile" | "unseen" | "rest" | "dismissed";

export interface ReviewReason {
  key: ReviewReasonKey;
  params: { n?: number; days?: number };
}

/* ── Predicates and components ───────────────────────────────────────── */

/** Clamp an authored weight into the scale the ordering was designed for. */
export function normalizeWeight(weight: number | null | undefined): number {
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) return 0;
  return Math.min(REVIEW_WEIGHT_MAX, weight);
}

/** Never answered, or answered zero times. */
export function isUnseen(candidate: ReviewCandidate): boolean {
  return candidate.lastTouched == null || candidate.attempts <= 0;
}

/** How many of the recorded attempts were wrong. */
export function wrongCount(candidate: ReviewCandidate): number {
  return Math.max(0, (candidate.attempts ?? 0) - (candidate.correctCount ?? 0));
}

/** Whole days between the last answer and now; null when never answered. */
export function daysSinceTouched(candidate: ReviewCandidate, now: number): number | null {
  if (candidate.lastTouched == null) return null;
  const days = Math.floor((now - candidate.lastTouched) / 86_400_000);
  return Number.isFinite(days) ? Math.max(0, days) : 0;
}

/** Points for how recently the question was touched. */
export function recencyPoints(days: number | null): number {
  if (days == null) return 0;
  for (const band of RECENCY_BANDS) {
    if (days <= band.withinDays) return band.points;
  }
  return 0;
}

/** True when any of the question's tags is a weak topic. Tags are unordered,
 *  so this is "any", not "the first one". */
export function hasWeakTopic(candidate: ReviewCandidate, weakTopics?: ReadonlySet<string>): boolean {
  if (!weakTopics || weakTopics.size === 0) return false;
  return (candidate.tags ?? []).some((tag) => weakTopics.has(tag));
}

/**
 * The tier a question belongs to, first match wins.
 *
 * Wrong OR flagged is the first tier: a question the student marked is their
 * own statement that it matters, so it sits with their mistakes and ahead of
 * anything an admin weighted.
 */
export function tierOf(candidate: ReviewCandidate): ReviewTier {
  if (candidate.wrong || candidate.flagged) return "wrong";
  if (normalizeWeight(candidate.fileWeight) > 0) return "weightedFile";
  if (isUnseen(candidate)) return "unseen";
  return "rest";
}

/** The bonus points a candidate earns inside its tier. */
export function bonusPoints(candidate: ReviewCandidate, context: ReviewContext): number {
  const tier = tierOf(candidate);
  if (tier === "rest") return 0;
  let points = 0;
  if (tier === "wrong") {
    points += WRONG_REPEAT_POINTS * Math.min(wrongCount(candidate), WRONG_REPEAT_CAP);
    points += recencyPoints(daysSinceTouched(candidate, context.now));
    // The flag bonus marks a question that is here for the flag alone; a wrong
    // question already carries its own weight.
    if (candidate.flagged && !candidate.wrong) points += FLAG_POINTS;
    return points;
  }
  if (tier === "weightedFile") {
    points += normalizeWeight(candidate.fileWeight) * REVIEW_WEIGHT_POINTS_PER_UNIT;
  }
  if (hasWeakTopic(candidate, context.weakTopics)) points += WEAK_TOPIC_POINTS;
  return points;
}

export function scoreCandidate(candidate: ReviewCandidate, context: ReviewContext): number {
  return REVIEW_TIER_BASE[tierOf(candidate)] + bonusPoints(candidate, context);
}

/** Why this question is in the list, in the vocabulary the app already has
 *  for it. The caller renders it; nothing here invents a second language. */
export function reasonFor(candidate: ReviewCandidate, context: ReviewContext): ReviewReason {
  const tier = tierOf(candidate);
  if (tier === "wrong") {
    if (candidate.dismissed) return { key: "dismissed", params: {} };
    if (candidate.wrong) return { key: "wrong", params: { n: Math.max(1, wrongCount(candidate)) } };
    return { key: "flagged", params: {} };
  }
  if (tier === "weightedFile") return { key: "weightedFile", params: {} };
  if (tier === "unseen") return { key: "unseen", params: {} };
  return { key: "rest", params: {} };
}

/* ── Ranking ─────────────────────────────────────────────────────────── */

/**
 * Order the list.
 *
 * Score first, then the tie-breakers that make the order total and stable:
 * most recently touched, pack order, question order, id. Every comparison is a
 * number or a string compare on a short id — no `localeCompare`, no allocation,
 * because this runs over every question on the device.
 */
export function rankReview(candidates: readonly ReviewCandidate[], context: ReviewContext): RankedReview[] {
  const ranked: RankedReview[] = candidates.map((candidate) => ({
    candidate,
    tier: tierOf(candidate),
    score: scoreCandidate(candidate, context),
    reason: reasonFor(candidate, context),
  }));
  ranked.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const at = a.candidate.lastTouched ?? -1;
    const bt = b.candidate.lastTouched ?? -1;
    if (at !== bt) return bt - at;
    if (a.candidate.packIndex !== b.candidate.packIndex) return a.candidate.packIndex - b.candidate.packIndex;
    if (a.candidate.questionIndex !== b.candidate.questionIndex) return a.candidate.questionIndex - b.candidate.questionIndex;
    if (a.candidate.id === b.candidate.id) return 0;
    return a.candidate.id < b.candidate.id ? -1 : 1;
  });
  return ranked;
}

/** Count per tier, for the section headers. */
export function reviewTierCounts(ranked: readonly RankedReview[]): Record<ReviewTier, number> {
  const counts: Record<ReviewTier, number> = { wrong: 0, weightedFile: 0, unseen: 0, rest: 0 };
  for (const item of ranked) counts[item.tier] += 1;
  return counts;
}

/** Whether the gated tab may exist at all: at least one file carries a weight.
 *  No weights anywhere means the feature is unconfigured, and an unconfigured
 *  feature must not appear — a half-configured Review is worse than none. */
export function hasAnyWeightedFile(weights: Iterable<number | null | undefined>): boolean {
  for (const weight of weights) {
    if (normalizeWeight(weight) > 0) return true;
  }
  return false;
}
