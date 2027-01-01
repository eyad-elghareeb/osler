import type { ReviewState, SchedulerConfig } from "./types";

/** The persisted record fields the scheduler needs, as stored today. */
export interface RawReviewRecord {
  ease: number;
  interval: number;
  reviewCount?: number;
  correctCount?: number;
  /** Added with the relearning scheduler; absent on records written before it. */
  reps?: number;
  lapses?: number;
  relearnStep?: number;
  /**
   * When this card next comes up, in epoch ms. NOT part of ReviewState — the
   * scheduler computes it rather than reading it — but the session builder needs
   * it to decide which cards are due. Declared here (rather than in pool.ts)
   * because it is a field of the persisted record, not of a scheduler input.
   */
  dueDate?: number;
  /** Epoch ms of the last review. Used only to rank cram sessions. */
  lastReviewed?: number;
}

/** A never-reviewed card. */
export function newState(config: SchedulerConfig): ReviewState {
  return {
    ease: config.startingEase,
    interval: 0,
    reviewCount: 0,
    correctCount: 0,
    reps: 0,
    lapses: 0,
    relearnStep: 0,
  };
}

/**
 * Lift a persisted record into scheduler state.
 *
 * Records written by the pre-relearning scheduler carry no `reps`/`lapses`, so
 * both are INFERRED from the counters the old code did keep. Inferring `reps`
 * from `reviewCount` is the point: without it every existing card would be
 * treated as brand new on its next review and re-graduate to a 1-day interval,
 * dumping the whole library back into the due queue at once. Lifetime
 * `reviewCount` / `correctCount` are never rewritten here — that would silently
 * reset the user's real statistics.
 *
 * The `lapses` inference counts every non-good/easy rating (the old
 * `correctCount` only advanced on good/easy), so it over-counts "hard" as a
 * lapse. It is used only for leech display, never for scheduling, so a rough
 * value is the right trade here.
 */
export function normalizeState(
  record: RawReviewRecord | null | undefined,
  config: SchedulerConfig,
): ReviewState {
  if (!record) return newState(config);

  // Every numeric field is read through a finite guard, not just ease:
  // Math.max(0, NaN) is NaN, so a corrupt or imported record (negative or
  // non-finite counters) used to schedule a NaN due date — a card that is
  // due in the session builder and never due on the deck tile. Counters
  // floor to whole numbers; the interval caps at the configured ceiling
  // the scheduler would apply to its outcome anyway.
  const count = (value: number | undefined, fallback: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.floor(value as number)) : fallback;
  const reviewCount = count(record.reviewCount, 0);
  const correctCount = count(record.correctCount, 0);
  const ease = Number.isFinite(record.ease) && record.ease > 0 ? record.ease : config.startingEase;
  const interval = Number.isFinite(record.interval)
    ? Math.min(config.maxIntervalDays, Math.max(0, record.interval))
    : 0;

  return {
    ease: Math.min(config.maxEase, Math.max(config.minEase, ease)),
    interval,
    reviewCount,
    correctCount,
    reps: count(record.reps, reviewCount),
    lapses: count(record.lapses, Math.max(0, reviewCount - correctCount)),
    relearnStep: Number.isFinite(record.relearnStep) ? Math.max(0, record.relearnStep as number) : 0,
  };
}
