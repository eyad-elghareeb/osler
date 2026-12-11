// Guards one date format across the admin window.
//
// Two defects this catches, both seen on screen: the same card showing
// "Dec 10, 2026, 9:20 PM" in one row and "12/11/2026, 5:20:08 AM" in the next,
// and a numeric date that reads as two different days depending on the reader.
// The fix is one formatter with a month name, so the check is that no view
// formats a date itself, and that the formatter keeps the app's numerals rule.

export function checkDateFormat({ migrationsJs, mainJs }) {
  const problems = [];

  if (/toLocaleString\(/.test(migrationsJs)) {
    problems.push("a timestamp in the migrations view is formatted locally instead of with formatWhen");
  }
  if (!/Intl\.DateTimeFormat/.test(mainJs)) {
    problems.push("the shared date formatter is gone");
  }
  if (!/"ar-EG-u-nu-latn"/.test(mainJs)) {
    problems.push("Arabic dates no longer pin Western digits (ar-EG-u-nu-latn)");
  }
  if (!/en-US/.test(mainJs)) {
    problems.push("the English date locale is missing");
  }
  if (!/month:\s*"short"/.test(mainJs)) {
    problems.push("the date format no longer names the month, so a date can be read two ways");
  }
  const used = (migrationsJs.match(/formatWhen\(/g) || []).length;
  if (used < 6) {
    problems.push("the migrations view does not format every timestamp with formatWhen");
  }
  return problems;
}
