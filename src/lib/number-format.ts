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

/** Unicode bidi isolates (U+2068 / U+2069), as in the i18n runtime. */
const FSI = "\u2068";
const PDI = "\u2069";

export interface FormatPercentOptions extends Intl.NumberFormatOptions {
  /**
   * Wrap the Arabic form in bidi isolates so the sign and digits keep their
   * order inside a surrounding Arabic sentence. On by default for the
   * screen; turn it off for plain-text destinations whose font or renderer
   * has no isolate glyphs (the PDF exporter, share-card canvas).
   */
  isolate?: boolean;
}

/**
 * A percentage the user reads: English `50%`, Arabic `٪50` — the Arabic
 * percent sign (U+066A) BEFORE the number, in logical order. That is the
 * recorded decision (`docs/numerals.md`); `Intl` percent formatting is not
 * used because `ar-EG-u-nu-latn` prints the Latin `%` after the digits.
 *
 * `value` is already in percent units (50 means fifty percent), as every
 * call site computes it. A string value is taken as already formatted — a
 * signed delta (`+5`, `−4`) or a figure the caller rounded itself — and is
 * printed as given. A number prints exactly as `String(value)` unless
 * number-format options are passed, so migrating a `${x}%` site here never
 * silently re-rounds or groups the figure it used to show.
 *
 * The Arabic form is bidi-isolated by default: without the isolate, an
 * Arabic sentence around it can reorder the sign away from its digits (the
 * sign is a European terminator, and the digits are a left-to-right run
 * inside a right-to-left paragraph). Inside the isolate the pair always
 * renders sign-then-digits.
 */
export function formatPercent(
  lang: string,
  value: number | string,
  options?: FormatPercentOptions,
): string {
  const { isolate = true, ...numberOptions } = options ?? {};
  const figure =
    typeof value === "string"
      ? value
      : Object.keys(numberOptions).length > 0
        ? formatNumber(value, numberOptions)
        : String(value);
  if (lang !== "ar") return `${figure}%`;
  const signed = `٪${figure}`;
  return isolate ? `${FSI}${signed}${PDI}` : signed;
}
