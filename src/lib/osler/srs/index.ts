/**
 * Osler spaced-repetition scheduler.
 *
 * Public surface only — internals are private to the module and may move.
 * `storage.ts` owns persistence and calls in; components never import the
 * internal files.
 */

export type { ReviewRating, ReviewState, SchedulerConfig, ScheduleOutcome } from "./types";
export { RATINGS, DEFAULT_SCHEDULER_CONFIG, MINUTES_PER_DAY, MS_PER_MINUTE } from "./types";
export { schedule } from "./sm2";
export { normalizeState, newState } from "./state";
export type { RawReviewRecord } from "./state";
export { previewIntervals } from "./preview";
export { formatDueIn } from "./format";
export type { IntervalUnit, FormattedInterval } from "./format";
export {
  LEECH_LAPSE_THRESHOLD,
  DECK_CAP_CHOICES,
  isLeech,
  classifyCards,
  filterByScope,
  scopeCardCounts,
  buildSession,
  buildCramSession,
  collapseToCards,
  pickOneUnitPerCard,
  shuffleCardGroups,
  siblingReviewIds,
} from "./pool";
export type { DeckScope, CardOrder, PoolCard, RecordLookup } from "./pool";
