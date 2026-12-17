/**
 * Number formatting for anything the user reads.
 *
 * `formatNumber(Number.prototype)` with no argument follows the DEVICE's
 * locale, and an Arabic device (ar-EG) formats `1234567` as the Eastern-Arabic
 * form `١٬٢٣٤٬٥٦٧` - digits in the middle of a screen whose counters, timers,
 * scores and dates all print Western ones. `docs/numerals.md` records the
 * decision: Western digits in every language, Arabic included.
 *
 * So numbers go through here, which pins the numbering system instead of
 * inheriting it. Counters built with `String(n)` already agree with it.
 */

/** Latin digits and comma grouping, whatever the device is set to. */
const NUMBER_LOCALE = "en-US";

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  if (!Number.isFinite(value)) return String(value);
  return value.toLocaleString(NUMBER_LOCALE, options);
}
