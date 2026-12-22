# Numerals: Western digits everywhere

**Decision, recorded:** the app renders numbers as `1, 2, 3` in every language,
Arabic included. Not `١, ٢, ٣`.

## Why

- It is what Egyptian medical students already read. Clinical material mixes
  Western digits with units and lab values (`pH 7.35`, `PaO2 90 mmHg`,
  `Na 138`), and switching a score to Eastern Arabic digits while the unit next
  to it stays Latin is the inconsistent half of the choice, not the consistent
  one.
- Every counter, timer, score, streak and question number in the app is built
  with `String(n)`. Dates were the one place that followed the locale, so the
  same screen could show `3/10` in a badge and `١٠‏/٣` in a date.

## Where it is enforced

- **Counters, timers, scores:** `String(n)` and arithmetic, which are always
  Western. Nothing to do.
- **Dates and times:** the Arabic tag is `ar-EG-u-nu-latn`
  (`AR_DATE_LOCALE` in `src/lib/osler/i18n/index.ts`). The `-u-nu-latn`
  extension pins the Latin numbering system; without it `toLocaleDateString`
  renders `٢٠٢٦` while the rest of the screen renders `2026`. The study
  tracker's `uiLocale()` carries the same tag as a literal because
  `tracker/logic.ts` takes no `@/` dependency.
- **The PDF exporter:** `src/lib/osler/pdf/doc.ts` uses the same tag for dates
  and plain `String(n)` for figures, so a printed exam and the screen agree.

## Percentages: the sign goes before the number in Arabic

**Decision, recorded:** English prints `50%`; Arabic prints `٪50` — the
Arabic percent sign (U+066A) before the (Western) digits, in logical order.
`Intl` percent formatting does not produce this (`ar-EG-u-nu-latn` prints
the Latin `%` after the digits), so percentages go through
`formatPercent(lang, value)` in `src/lib/number-format.ts`, never a
hand-written `` `${x}%` ``. The Arabic form is bidi-isolated by default so
a surrounding Arabic sentence cannot reorder the sign away from its
digits; plain-text destinations (the PDF exporter, share-card canvas)
pass `{ isolate: false }`, and the PDF draws it in Cairo, the only
registered family carrying U+066A. In the Arabic dictionary the sign sits
before the placeholder (`٪{n}`) and `translate()` folds it into the
placeholder's isolate. Count-up stats are the one place the sign is a
prefix/suffix pair instead (`useCountUp`), because the figure animates.

## Changing this decision

Change `AR_DATE_LOCALE`, the literal in `tracker/logic.ts`, and this file
together. Adding a new date format means passing `AR_DATE_LOCALE` rather than a
bare `"ar"`; a bare `"ar"` reintroduces Eastern Arabic digits on that surface
only, which is the failure mode this note exists to prevent.
