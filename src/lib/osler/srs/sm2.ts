import type { ReviewRating, ScheduleOutcome, SchedulerConfig, ReviewState } from "./types";

/** Clamp ease into the config's bounds, and keep it finite. */
function clampEase(ease: number, config: SchedulerConfig): number {
  if (!Number.isFinite(ease)) return config.startingEase;
  return Math.min(config.maxEase, Math.max(config.minEase, ease));
}

/**
 * SM-2 with a relearning step, lapse tracking and interval fuzz.
 *
 * Deviations from plain SM-2, and why:
 *  - "again" enters a RELEARNING step measured in MINUTES and resets the stored
 *    interval to 0. The old implementation hardcoded `interval = 1` DAY, which
 *    meant a card you got wrong came back a full day later — the single most
 *    common complaint about the old scheduler.
 *  - "hard" adds a floor of +1 day (`max(interval + 1, interval * 1.2)`) so a
 *    mature card rated hard still moves forward instead of stalling.
 *  - "good" on the second successful pass uses Anki's `max(interval + 1, …)`
 *    guard instead of a raw multiply.
 *  - Fuzz is symmetric and only applies past `fuzzAfterReps`.
 */
export function schedule(
  state: ReviewState,
  rating: ReviewRating,
  config: SchedulerConfig,
): ScheduleOutcome {
  let { ease, interval, reps, lapses } = state;
  let relearnStep = 0;

  switch (rating) {
    case "again":
      ease = clampEase(ease - config.lapseEasePenalty, config);
      lapses += 1;
      interval = 0;
      reps = 0;
      relearnStep = config.relearnMinutes;
      break;

    case "hard": {
      ease = clampEase(ease - config.hardEasePenalty, config);
      interval = reps === 0
        ? config.hardDays
        : Math.max(interval + 1, interval * config.hardMultiplier);
      reps += 1;
      break;
    }

    case "good":
      if (reps === 0) interval = config.graduatingDays;
      else if (reps === 1) interval = Math.max(interval + 1, interval * ease);
      else interval = interval * ease;
      reps += 1;
      break;

    case "easy":
      ease = clampEase(ease + config.easyEaseBonus, config);
      interval = reps === 0
        ? config.easyDays
        : interval * ease * config.easyBonus;
      reps += 1;
      break;
  }

  if (rating !== "again" && interval > 0) {
    // Fuzz only where a small relative jitter is meaningful. Applied BEFORE the
    // ceiling clamp: clamping first lets a +5% jitter push a 365-day interval
    // past `maxIntervalDays`, which is a bound the user configured.
    if (reps >= config.fuzzAfterReps && config.fuzzPercent > 0) {
      const jitter = (Math.random() * 2 - 1) * config.fuzzPercent;
      interval = Math.max(1, interval * (1 + jitter));
    }
    interval = Math.min(interval, config.maxIntervalDays);
  }

  const dueInMinutes = relearnStep > 0
    ? relearnStep
    : Math.max(1, Math.round(interval * 24 * 60));

  return {
    ease: Math.round(ease * 100) / 100,
    interval: Math.round(interval * 100) / 100,
    dueInMinutes,
    reps,
    lapses,
    relearnStep,
  };
}
