/**
 * Spaced-repetition scheduling — types and tokens.
 *
 * Pure logic only: nothing here touches storage, IndexedDB, the DOM or i18n.
 * The persisted record shape lives in `storage.ts`; `ReviewState` below is the
 * structural subset the scheduler reads, so the two can never drift into a
 * type error being the only thing standing between them.
 */

export type ReviewRating = "again" | "hard" | "good" | "easy";

/** Rating order, weakest to strongest — used for leech scans and stat bars. */
export const RATINGS: readonly ReviewRating[] = ["again", "hard", "good", "easy"] as const;

/** The scheduler's view of a card. Mirrors the persisted record's fields. */
export interface ReviewState {
  /** SM-2 ease factor. Higher = intervals grow faster. */
  ease: number;
  /** Current interval in DAYS. 0 while a card is in its relearning step. */
  interval: number;
  reviewCount: number;
  correctCount: number;
  /** Consecutive successful reviews. 0 = never passed / just lapsed. */
  reps: number;
  /** Lifetime count of "again" ratings. */
  lapses: number;
  /** Minutes left in the current relearning step. 0 when not relearning. */
  relearnStep: number;
}

export interface SchedulerConfig {
  /** Ease a brand-new card starts at. */
  startingEase: number;
  /** Ease floor — below this a card is unlearnable. */
  minEase: number;
  /** Ease ceiling, so "easy" can never run away. */
  maxEase: number;
  /** Ease penalty for "again". */
  lapseEasePenalty: number;
  /** Ease penalty for "hard". */
  hardEasePenalty: number;
  /** Ease bonus for "easy". */
  easyEaseBonus: number;
  /** Interval multiplier for "hard" on a card that already has an interval. */
  hardMultiplier: number;
  /** Interval multiplier applied on top of ease for "easy". */
  easyBonus: number;
  /** Minutes before a lapsed card comes back. */
  relearnMinutes: number;
  /** Days until a NEW card rated "hard" returns. */
  hardDays: number;
  /** Days until a NEW card rated "good" returns (graduation). */
  graduatingDays: number;
  /** Days until a NEW card rated "easy" returns. */
  easyDays: number;
  /** Upper bound on any interval, in days. */
  maxIntervalDays: number;
  /**
   * Symmetric jitter applied to the interval, 0–1 (0.05 = ±5%). Applied only
   * once a card is past `fuzzAfterReps`, because ±5% of one day is noise, and
   * it is what stops a whole deck studied in one sitting from coming back in
   * lockstep forever.
   */
  fuzzPercent: number;
  /** Minimum `reps` before fuzz applies. */
  fuzzAfterReps: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  startingEase: 2.5,
  minEase: 1.3,
  maxEase: 3.2,
  lapseEasePenalty: 0.2,
  hardEasePenalty: 0.15,
  easyEaseBonus: 0.15,
  hardMultiplier: 1.2,
  easyBonus: 1.3,
  relearnMinutes: 10,
  hardDays: 1,
  graduatingDays: 1,
  easyDays: 4,
  maxIntervalDays: 365,
  fuzzPercent: 0.05,
  fuzzAfterReps: 3,
};

/** What one review does to a card. `interval` and `dueInMinutes` differ on
 *  purpose: a lapsed card stores interval 0 but is still due in `relearnMinutes`. */
export interface ScheduleOutcome {
  ease: number;
  interval: number;
  dueInMinutes: number;
  reps: number;
  lapses: number;
  relearnStep: number;
}

export const MS_PER_MINUTE = 60_000;
export const MINUTES_PER_DAY = 1440;
