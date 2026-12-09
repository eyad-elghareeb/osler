import { schedule } from "./sm2";
import { normalizeState, type RawReviewRecord } from "./state";
import { RATINGS, type ReviewRating, type ReviewState, type SchedulerConfig, type ScheduleOutcome } from "./types";

/**
 * The four outcomes for one card, keyed by rating. The UI renders these as the
 * rate buttons' interval labels, which is why they MUST come from the same
 * `schedule()` the write path calls — a hand-written label is how a deck ends
 * up promising "10 min" and then not showing the card for two days.
 */
export function previewIntervals(
  record: RawReviewRecord | null | undefined,
  config: SchedulerConfig,
): Record<ReviewRating, ScheduleOutcome> {
  const state: ReviewState = normalizeState(record, config);
  const out = {} as Record<ReviewRating, ScheduleOutcome>;
  for (const rating of RATINGS) out[rating] = schedule(state, rating, config);
  return out;
}
