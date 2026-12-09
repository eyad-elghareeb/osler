/** Time unit an interval label is rendered in. */
export type IntervalUnit = "min" | "hour" | "day" | "month" | "year";

export interface FormattedInterval {
  /** Number to render — already rounded for display. */
  value: string;
  unit: IntervalUnit;
}

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 1440;
const DAYS_PER_MONTH = 30.44;
const DAYS_PER_YEAR = 365.25;

/** Round up to the next step, so a label never reads "0 min" or "0 d". */
function ceilTo(value: number, step: number): number {
  return Math.max(step, Math.ceil(value / step) * step);
}

/**
 * Human-readable "time until this card comes back".
 *
 * Deliberately returns a UNIT rather than a finished string: the caller resolves
 * it through `t()` so Arabic gets its own phrasing and its own numerals, and no
 * English string is ever baked into scheduling code.
 */
export function formatDueIn(minutes: number): FormattedInterval {
  const total = Number.isFinite(minutes) && minutes > 0 ? minutes : 1;

  if (total < MINUTES_PER_HOUR) {
    return { value: String(ceilTo(total, 5)), unit: "min" };
  }
  if (total < MINUTES_PER_DAY) {
    return { value: String(Math.max(1, Math.round(total / MINUTES_PER_HOUR))), unit: "hour" };
  }

  const days = total / MINUTES_PER_DAY;
  if (days < 30) {
    return { value: String(Math.max(1, Math.round(days))), unit: "day" };
  }
  if (days < DAYS_PER_YEAR) {
    return { value: String(Math.max(1, Math.round(days / DAYS_PER_MONTH))), unit: "month" };
  }
  return { value: (days / DAYS_PER_YEAR).toFixed(1), unit: "year" };
}
